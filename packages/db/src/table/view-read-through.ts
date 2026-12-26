import type {
  AtscriptQueryFieldRef,
  AtscriptQueryNode,
  TAtscriptAnnotatedType,
} from "@atscript/typescript/utils";
import type { AggregateFn, BucketUnit, ComparisonOp, FilterExpr, WithRelation } from "@uniqu/core";

import { BaseDbAdapter, type TViewCapability } from "../base-adapter";
import { invalidQuery } from "../db-error";
import { isFieldRef, translateQueryTree, walkQueryRefs } from "../query/query-tree";
import { andFilters } from "../query/relation-filter";
import { UniquSelect } from "../query/uniqu-select";
import { isViewType } from "../rel/relation-helpers";
import { isPlainObject } from "../shared/object";
import { inheritedFields } from "../shared/view-entry";
import type {
  DbQuery,
  TDbDefaultFn,
  TDbDeleteResult,
  TDbFieldMeta,
  TDbForeignKey,
  TDbInsertManyResult,
  TDbInsertResult,
  TDbObjectKind,
  TDbRelation,
  TDbUpdateResult,
  TSearchIndexInfo,
  TTableResolver,
} from "../types";
import type { AtscriptDbView } from "./db-view";
import type { TViewPick } from "./view-source";

type TRows = Array<Record<string, unknown>>;
type TRowsWithCount = { data: TRows; count: number };

/** Whether the dot path `path` is `root` or inside it. */
function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}.`);
}

/**
 * Why a managed view cannot be read through its entry table on a backend
 * without native views (`BaseDbAdapter.supportsNativeViews()` false) — empty
 * for a PROJECTION view, whose rows are its entry table's rows, optionally
 * filtered, with a subset of its columns under their own names:
 *
 * - T1 managed (`@db.view.for`), not `@db.view.materialized`;
 * - T2 the entry is a table;
 * - T3 no `@db.view.joins`, no `@db.agg.*` / `@db.view.having`, no `@db.compute`;
 * - T4 every stored field reads the same-named entry field from the same
 *   physical column (inherited through `extends`, an untyped same-name field,
 *   or `x: Entry.x` without a `@db.column` rename) — no JSON-leaf extraction;
 * - T5 `@db.ignore` (and host-computed) fields hold no column — allowed;
 * - T6 a `@db.view.filter` compares fields with values (no field-to-field
 *   comparison), negates (`not (…)`) no optional field and lists no `null`
 *   in an `in` / `not in` — a NULL there matches the portable filter, unlike
 *   a SQL view's three-valued logic.
 *
 * `AtscriptDbView.readThroughProblems()` memoizes it.
 */
export function readThroughProblems(view: AtscriptDbView): string[] {
  if (view.isExternal) return ["it is an external view — its definition is unknown"];
  const plan = view.viewPlan;
  const problems: string[] = [];
  if (plan.materialized) problems.push("it is @db.view.materialized");
  const entry = plan.entryType();
  if (isViewType(entry)) problems.push(`its entry "${plan.entryTable}" is a view, not a table`);
  const [join] = plan.joins;
  if (join) problems.push(`it joins "${join.scope}"`);
  const columns = view.getViewColumnMappings();
  const agg = columns.find((c) => c.aggFn);
  if (agg) problems.push(`"${agg.viewPath}" is an aggregate (@db.agg.${agg.aggFn})`);
  else if (plan.having) problems.push("it has a @db.view.having");
  const computed = columns.find((c) => c.expr !== undefined);
  if (computed) problems.push(`"${computed.viewPath}" is computed (@db.compute)`);
  if (problems.length > 0) return problems;

  // T4: one mapping per stored field (one per leaf of a flattened object)
  for (const column of columns) {
    const field = column.viewPath.split(".")[0];
    const prop = view.type.type.props.get(field)!;
    const ref = inheritedFields(view.type).has(field) ? undefined : prop.ref?.field;
    if ((ref !== undefined && ref !== field) || column.viewColumn !== column.sourceColumn) {
      problems.push(
        `"${column.viewPath}" is a renamed field — it reads "${plan.entryTable}.${column.sourceColumn}"`,
      );
    } else if (column.json) {
      problems.push(`"${column.viewPath}" extracts a JSON value`);
    }
  }
  // T6: the filter runs on the entry table through the portable filter
  if (plan.filter) problems.push(...filterProblems(view, plan.filter));
  return problems;
}

function filterProblems(view: AtscriptDbView, node: AtscriptQueryNode): string[] {
  const problems: string[] = [];
  const visit = (n: AtscriptQueryNode): void => {
    if ("$and" in n) n.$and.forEach(visit);
    else if ("$or" in n) n.$or.forEach(visit);
    else if ("$not" in n) {
      walkQueryRefs(n.$not, (ref) => {
        if (view.resolveRefSource(ref).source.optional) {
          problems.push(
            `its @db.view.filter negates (not …) the optional field "${ref.field}" — a SQL view drops its NULL rows, the portable filter keeps them`,
          );
        }
      });
      visit(n.$not);
    } else if (isFieldRef(n.right)) {
      problems.push(
        `its @db.view.filter compares "${n.left.field}" with the field "${n.right.field}"`,
      );
    } else if (Array.isArray(n.right) && n.right.includes(null)) {
      problems.push(
        `its @db.view.filter lists null in an in / not in over "${n.left.field}" — SQL never matches it there; use exists / not exists`,
      );
    }
  };
  visit(node);
  return problems;
}

/**
 * A `@db.view.filter` as an entry-table filter (physical names). `a != v`
 * and `a not in (…)` also require `a` to hold a value: a SQL view's
 * three-valued comparison drops the rows where `a` is NULL, the portable
 * `$ne` / `$nin` keep them. (`not (…)` over an optional field is refused —
 * {@link readThroughProblems} T6.)
 */
function readThroughFilter(
  node: AtscriptQueryNode,
  column: (ref: AtscriptQueryFieldRef) => string,
): FilterExpr {
  if ("$and" in node) return { $and: node.$and.map((n) => readThroughFilter(n, column)) };
  if ("$or" in node) return { $or: node.$or.map((n) => readThroughFilter(n, column)) };
  if ("$not" in node) return { $not: readThroughFilter(node.$not, column) } as FilterExpr;
  const leaf = translateQueryTree(node, column);
  if ((node.op === "$ne" || node.op === "$nin") && node.right != null) {
    return { $and: [leaf, { [column(node.left)]: { $ne: null } }] } as FilterExpr;
  }
  return leaf;
}

/**
 * The refusal of a managed view on a backend without native views that
 * cannot be read through its entry table — the one message `DbSpace.getView`
 * throws and schema sync's pre-flight reports. `undefined` when the view is
 * native, external, or a projection view.
 */
export function readThroughRefusal(view: AtscriptDbView): string | undefined {
  if (!readsThrough(view)) return undefined;
  const [problem] = view.readThroughProblems();
  if (problem === undefined) return undefined;
  const adapter = view._store;
  const name = (adapter instanceof ViewReadThroughAdapter ? adapter.entryAdapter : adapter)
    .constructor.name;
  return `View "${view.tableName}": ${name} has no native views, so the view is read through its entry table — that works for projection views only (no joins, aggregates, computed columns or renamed fields): ${problem}`;
}

/**
 * Whether a managed view is read through its entry table — its adapter has
 * no native views — so schema sync creates nothing for it.
 */
export function readsThrough(view: AtscriptDbView): boolean {
  return !view.isExternal && !view.dbAdapter.supportsNativeViews();
}

/** The keys `pick` names of a stored object; anything else (`null`, missing) as it is. */
function pickFields(value: unknown, pick: TViewPick): unknown {
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(pick)) {
    if (!Object.hasOwn(value, key)) continue;
    const inner = pick[key]!;
    out[key] = inner === true ? value[key] : pickFields(value[key], inner);
  }
  return out;
}

/**
 * The adapter of a projection view on a backend without native views
 * (`DbSpace.getView`): it reads the view's rows through its entry table's
 * adapter — the view filter AND-ed into every read, and every row read
 * selecting view columns only (an entry-only column never reaches the view,
 * nor does a field of a stored object the view does not declare).
 * The view's physical columns are the entry's (rule T4), so queries pass
 * through untranslated. Capabilities are the entry adapter's; the view exists
 * as long as its entry does, so there is nothing to create; writes throw.
 */
export class ViewReadThroughAdapter extends BaseDbAdapter {
  private _filter?: FilterExpr | null;
  private _select?: UniquSelect;
  /** The view's stored physical paths that hold no other (its leaves). */
  private _leaves?: string[];
  /** The columns the view declares a part of (`TViewColumnMapping.pick`). */
  private _picks?: Array<{ column: string; pick: TViewPick }>;

  /** @param entryAdapter - the entry table's adapter (bound to the entry table, never rebound). */
  constructor(readonly entryAdapter: BaseDbAdapter) {
    super();
    if (entryAdapter.formatValue) this.formatValue = entryAdapter.formatValue.bind(entryAdapter);
    if (entryAdapter.exactComparand) {
      this.exactComparand = entryAdapter.exactComparand.bind(entryAdapter);
    }
  }

  private get _view(): AtscriptDbView {
    return this._table as AtscriptDbView;
  }

  /**
   * `query` on the entry table: the view filter AND-ed in and, for a row
   * read (`select`), an inclusion `$select` ({@link _rowSelect}).
   */
  private _scoped(query: DbQuery, select = true): DbQuery {
    const view = this._view;
    if (this._filter === undefined) {
      const filter = view.viewPlan.filter;
      this._filter = filter
        ? readThroughFilter(filter, (ref) => view.resolveRefSource(ref).source.column)
        : null;
    }
    const filter = this._filter === null ? query.filter : andFilters(this._filter, query.filter);
    if (!select) return { ...query, filter };
    const $select = this._rowSelect(query.controls?.$select);
    return { ...query, filter, controls: { ...query.controls, $select } };
  }

  /**
   * The `$select` of a row read: the read's own when it is a non-empty
   * inclusion (the core checked it names view fields), else the view's
   * columns minus what it excludes — an exclusion, or an empty `$select`,
   * would otherwise read every entry column. A path excluded inside a view
   * column (`address.zip`) reads that column's other leaves.
   */
  private _rowSelect(own: UniquSelect | undefined): UniquSelect {
    const entries = Object.entries(own?.asProjection ?? {});
    if (entries[0]?.[1] === 1) return own!;
    const excluded = entries.filter(([, v]) => v === 0).map(([path]) => path);
    if (excluded.length === 0) return (this._select ??= new UniquSelect(this._viewColumns()));
    const kept: string[] = [];
    for (const column of this._viewColumns()) {
      if (excluded.some((path) => within(column, path))) continue;
      const inner = excluded.filter((path) => path.startsWith(`${column}.`));
      if (inner.length === 0) kept.push(column);
      else {
        for (const leaf of this._viewLeaves()) {
          if (within(leaf, column) && !inner.some((path) => within(leaf, path))) kept.push(leaf);
        }
      }
    }
    // An empty inclusion would read every column again
    if (kept.length === 0) throw invalidQuery("$select", "it excludes every field of the view");
    return new UniquSelect(kept);
  }

  private _viewColumns(): string[] {
    return this._view.getViewColumnMappings().map((c) => c.viewColumn);
  }

  private _viewLeaves(): string[] {
    if (!this._leaves) {
      const paths = this._view.fieldDescriptors
        .filter((fd) => !fd.ignored)
        .map((fd) => fd.physicalName);
      this._leaves = paths.filter((path) => !paths.some((p) => p.startsWith(`${path}.`)));
    }
    return this._leaves;
  }

  /**
   * `rows`, each without the undeclared fields of the objects the view
   * declares a part of. The entry is asked for the whole object, whatever
   * part of it a `$select` names: only then is a null object told from one
   * without values.
   */
  private _narrow(rows: TRows): TRows {
    this._picks ??= this._view
      .getViewColumnMappings()
      .flatMap(({ viewColumn, pick }) => (pick ? [{ column: viewColumn, pick }] : []));
    for (const { column, pick } of this._picks) {
      for (const row of rows) {
        if (column in row) row[column] = pickFields(row[column], pick);
      }
    }
    return rows;
  }

  private async _rows(read: Promise<TRows>): Promise<TRows> {
    return this._narrow(await read);
  }

  private async _counted(read: Promise<TRowsWithCount>): Promise<TRowsWithCount> {
    const { data, count } = await read;
    return { data: this._narrow(data), count };
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  async findOne(query: DbQuery): Promise<Record<string, unknown> | null> {
    const row = await this.entryAdapter.findOne(this._scoped(query));
    return row && this._narrow([row])[0]!;
  }

  findMany(query: DbQuery): Promise<TRows> {
    return this._rows(this.entryAdapter.findMany(this._scoped(query)));
  }

  count(query: DbQuery): Promise<number> {
    return this.entryAdapter.count(this._scoped(query, false));
  }

  override findManyWithCount(query: DbQuery): Promise<TRowsWithCount> {
    return this._counted(this.entryAdapter.findManyWithCount(this._scoped(query)));
  }

  override findManyPerPartition(query: DbQuery, partitionBy: readonly string[]): Promise<TRows> {
    return this._rows(this.entryAdapter.findManyPerPartition(this._scoped(query), partitionBy));
  }

  override aggregate(query: DbQuery): Promise<TRows> {
    return this.entryAdapter.aggregate(this._scoped(query, false));
  }

  override search(text: string, query: DbQuery, indexName?: string): Promise<TRows> {
    return this._rows(this.entryAdapter.search(text, this._scoped(query), indexName));
  }

  override searchWithCount(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<TRowsWithCount> {
    return this._counted(this.entryAdapter.searchWithCount(text, this._scoped(query), indexName));
  }

  override vectorSearch(vector: number[], query: DbQuery, indexName?: string): Promise<TRows> {
    return this._rows(this.entryAdapter.vectorSearch(vector, this._scoped(query), indexName));
  }

  override vectorSearchWithCount(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<TRowsWithCount> {
    return this._counted(
      this.entryAdapter.vectorSearchWithCount(vector, this._scoped(query), indexName),
    );
  }

  override geoSearch(point: [number, number], query: DbQuery, indexName?: string): Promise<TRows> {
    return this._rows(this.entryAdapter.geoSearch(point, this._scoped(query), indexName));
  }

  override geoSearchWithCount(
    point: [number, number],
    query: DbQuery,
    indexName?: string,
  ): Promise<TRowsWithCount> {
    return this._counted(
      this.entryAdapter.geoSearchWithCount(point, this._scoped(query), indexName),
    );
  }

  // oxlint-disable-next-line max-params
  override loadRelations(
    rows: TRows,
    withRelations: WithRelation[],
    relations: ReadonlyMap<string, TDbRelation>,
    foreignKeys: ReadonlyMap<string, TDbForeignKey>,
    tableResolver?: TTableResolver,
  ): Promise<void> {
    return this.entryAdapter.loadRelations(
      rows,
      withRelations,
      relations,
      foreignKeys,
      tableResolver,
    );
  }

  // ── Capabilities: the entry adapter's ─────────────────────────────────────

  override supportsNativeViews(): boolean {
    return this.entryAdapter.supportsNativeViews();
  }

  override viewCapabilities(): ReadonlySet<TViewCapability> {
    return this.entryAdapter.viewCapabilities();
  }

  override supportsNestedObjects(): boolean {
    return this.entryAdapter.supportsNestedObjects();
  }

  override prepareId(id: unknown, fieldType: TAtscriptAnnotatedType): unknown {
    return this.entryAdapter.prepareId(id, fieldType);
  }

  override canFilterField(fd: TDbFieldMeta): boolean {
    return this.entryAdapter.canFilterField(fd);
  }

  override filterOps(fd: TDbFieldMeta): readonly (ComparisonOp | "$geoWithin")[] | undefined {
    return this.entryAdapter.filterOps(fd);
  }

  override canSortField(fd: TDbFieldMeta): boolean {
    return this.entryAdapter.canSortField(fd);
  }

  override calendarBucketUnits(): ReadonlySet<BucketUnit> {
    return this.entryAdapter.calendarBucketUnits();
  }

  override aggregateFns(): ReadonlySet<AggregateFn> {
    return this.entryAdapter.aggregateFns();
  }

  override supportsAggregateExpressions(): boolean {
    return this.entryAdapter.supportsAggregateExpressions();
  }

  override supportsConditionalAggregates(): boolean {
    return this.entryAdapter.supportsConditionalAggregates();
  }

  override supportsDistinctFieldLists(): boolean {
    return this.entryAdapter.supportsDistinctFieldLists();
  }

  override supportsAggregateSearch(): boolean {
    return this.entryAdapter.supportsAggregateSearch();
  }

  override supportsNestedAggregates(): boolean {
    return this.entryAdapter.supportsNestedAggregates();
  }

  override supportsNullsPlacement(): boolean {
    return this.entryAdapter.supportsNullsPlacement();
  }

  override supportsNativeRelations(): boolean {
    return this.entryAdapter.supportsNativeRelations();
  }

  override supportsWithInRead(): boolean {
    return this.entryAdapter.supportsWithInRead();
  }

  override supportsRelationFilters(mode: "read" | "write"): boolean {
    return this.entryAdapter.supportsRelationFilters(mode);
  }

  // The view's model checks (store defaults, foreign keys) are the entry's.
  override nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
    return this.entryAdapter.nativeDefaultFns();
  }

  override supportsNativeValueDefaults(): boolean {
    return this.entryAdapter.supportsNativeValueDefaults();
  }

  override supportsNativeForeignKeys(): boolean {
    return this.entryAdapter.supportsNativeForeignKeys();
  }

  override enforcesForeignKeyExistence(): boolean {
    return this.entryAdapter.enforcesForeignKeyExistence();
  }

  override sharesStoreWith(other: BaseDbAdapter): boolean {
    return this.entryAdapter.sharesStoreWith(other);
  }

  override supportsVersionTokens(): boolean {
    return this.entryAdapter.supportsVersionTokens();
  }

  override getSearchIndexes(): TSearchIndexInfo[] {
    return this.entryAdapter.getSearchIndexes();
  }

  override isSearchable(): boolean {
    return this.entryAdapter.isSearchable();
  }

  override supportsSearchSnippets(indexName: string): boolean {
    return this.entryAdapter.supportsSearchSnippets(indexName);
  }

  override isVectorSearchable(): boolean {
    return this.entryAdapter.isVectorSearchable();
  }

  override isGeoSearchable(): boolean {
    return this.entryAdapter.isGeoSearchable();
  }

  /** What sits under `name` in the entry's store — sync refuses a table under the view's name. */
  async getObjectKind(name: string, schema?: string): Promise<TDbObjectKind | undefined> {
    return this.entryAdapter.getObjectKind?.(name, schema);
  }

  // ── Schema: nothing to create ─────────────────────────────────────────────

  async ensureTable(): Promise<void> {}

  async tableExists(): Promise<boolean> {
    return true;
  }

  // ── Writes: a view is read-only ───────────────────────────────────────────

  private _readOnly(): Promise<never> {
    return Promise.reject(new Error(`View "${this._view.tableName}" is read-only`));
  }

  insertOne(): Promise<TDbInsertResult> {
    return this._readOnly();
  }

  insertMany(): Promise<TDbInsertManyResult> {
    return this._readOnly();
  }

  replaceOne(): Promise<TDbUpdateResult> {
    return this._readOnly();
  }

  updateOne(): Promise<TDbUpdateResult> {
    return this._readOnly();
  }

  deleteOne(): Promise<TDbDeleteResult> {
    return this._readOnly();
  }

  updateMany(): Promise<TDbUpdateResult> {
    return this._readOnly();
  }

  replaceMany(): Promise<TDbUpdateResult> {
    return this._readOnly();
  }

  deleteMany(): Promise<TDbDeleteResult> {
    return this._readOnly();
  }
}

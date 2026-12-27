import type {
  FlatOf,
  PrimaryKeyOf,
  OwnPropsOf,
  NavPropsOf,
  TAtscriptAnnotatedType,
  TAtscriptDataType,
  AtscriptRef,
  AtscriptQueryNode,
  AtscriptQueryFieldRef,
  AtscriptExprNode,
  AtscriptOrderItem,
} from "@atscript/typescript/utils";

import type { BaseDbAdapter } from "../base-adapter";
import type { OwnerOf } from "../owner-types";
import type { NullableOptional, TDbCollation, TIdentification, TIdResolveOptions } from "../types";
import { AtscriptDbReadable } from "./db-readable";
import {
  computeOf,
  computedOperands,
  viewExprNullable,
  walkViewExpr,
  type TViewPlan,
  type TViewJoin,
} from "../query/query-tree";
import { SOURCE_VALUE_FNS, type TDbAggregateFn } from "../query/aggregate-fns";
import { exactKindOf, type TExactKind } from "../shared/exact";
import {
  resolveViewSource,
  sealNestedFields,
  sealedFieldBelow,
  sourceFieldMetadata,
  sourceFieldSeals,
  undeclaredSeal,
  viewFieldPick,
  viewFieldSource,
  viewSourceOf,
  type TViewPick,
  type TViewSource,
  viewColumnSource,
} from "./view-source";
import type { AtscriptDbTable } from "./db-table";
import {
  rowPreservingProblems,
  ViewReadPlanner,
  type TRowPreservingHost,
  type TViewReadPlan,
} from "./view-read-plan";
import { readThroughProblems } from "./view-read-through";
import { isJsonLeafType } from "../shared/derived-rules";
import { seriesTimeSumMessage } from "../shared/time-series";
import { inheritedFields, viewEntryType } from "../shared/view-entry";
import { isViewType, tableNameOf } from "../rel/relation-helpers";
import type { TViewJsonType } from "../types";

// The primitive JSON-leaf type lives in `types.ts` (derived columns share
// it); re-exported here so the public import path is unchanged.
export type { TViewJsonType } from "../types";

export interface TViewColumnMapping {
  /**
   * The view's own physical column — its `@db.column` / flattened `__` name
   * on relational adapters, its document key on nested-object adapters.
   */
  viewColumn: string;
  /**
   * Logical view field path (`address.city` for a flattened object leaf) —
   * how `@db.view.having` refers to the column.
   */
  viewPath: string;
  sourceTable: string;
  /** Physical source column (or document path). `"*"` for `COUNT(*)`. */
  sourceColumn: string;
  /**
   * Set when the source value may be missing for some row: an optional
   * source field, a leaf inside a JSON-stored value, an undeclared path, or a
   * column of a left-joined table. Document adapters coalesce such a source
   * to `null`; a required source is read as a plain path (index-friendly).
   */
  nullable?: true;
  /**
   * Set when the source is a primitive leaf inside a JSON column
   * ({@link sourceColumn}): the path within it and the leaf's declared type.
   * Also set, with an empty `path` (the JSON root), when the
   * source is itself a primitive `@db.json` column — the view reads its typed
   * value, not the JSON text.
   */
  json?: { path: string[]; type: TViewJsonType };
  /**
   * Aggregate function name (`sum` | `avg` | `count` | `countDistinct` |
   * `min` | `max`) if this is an aggregate column.
   */
  aggFn?: string;
  /** Source field for the aggregate function ('*' for COUNT(*)). */
  aggField?: string;
  /**
   * The exact kind (`decimal` / `long`) of a column whose source field holds
   * one — a plain column, or a `sum` / `avg` / `min` / `max` over one (never
   * a count, a computed column or a JSON leaf).
   */
  exact?: TExactKind;
  /**
   * Set when the source holds the time of a `@db.mongo.timeseries` table: a
   * plain column, or a `min` / `max` over it (`TDbFieldMeta.timeSeriesTime`).
   */
  timeSeriesTime?: true;
  /**
   * Nested-object adapters: the `@db.column.collate` of the source field, for
   * an engine whose groups do not follow it by themselves.
   */
  collate?: TDbCollation;
  /**
   * Row predicate of a conditional aggregate — the `@db.agg.*` 2nd argument:
   * only rows where it holds are aggregated. Refs resolve like
   * `@db.view.filter` (entry table + joins).
   */
  aggFilter?: AtscriptQueryNode;
  /**
   * A computed column (`@db.compute`): the arithmetic expression, its leaves
   * naming the view's own fields by {@link viewPath}. Such a mapping reads no
   * source column — `sourceTable` is the entry table and `sourceColumn` is
   * `""` (unused). Renderers evaluate it in IEEE double with division by zero
   * → NULL; `nullable` is set when the expression may be NULL.
   */
  expr?: AtscriptExprNode;
  /**
   * Nested-object adapters: set when the view field declares only a part of
   * the stored object it reads — the keys to read, at every level. A
   * renderer must never return the object whole: the undeclared fields
   * (a `@db.writeOnly` one among them) are no part of the view. A null or
   * missing object stays null.
   */
  pick?: TViewPick;
}

/**
 * The single `@meta.id` field of a first-row join target (its source type,
 * past `@db.alias`) — the anchor of the join's correlated subquery.
 * @throws when the target declares no or several primary-key fields.
 */
function firstJoinKey(view: string, type: TAtscriptAnnotatedType, scope: string): string {
  const ids =
    type.type.kind === "object"
      ? [...type.type.props.entries()].filter(([, p]) => p.metadata.has("meta.id"))
      : [];
  if (ids.length !== 1) {
    throw new Error(
      `View "${view}": the first-row join on "${scope}" needs a target with exactly one @meta.id field (found ${ids.length})`,
    );
  }
  return ids[0][0];
}

/** The type getter of a `@db.view.for` / join / chain ref (a bare getter or `{ type }`). */
function refType(ref: AtscriptRef): () => TAtscriptAnnotatedType {
  return typeof ref === "function" ? ref : ref.type;
}

/**
 * Field annotations that change how a column compares (`=`): its collation
 * and engine-type overrides. Two columns of a join condition must agree on
 * them (and on {@link COMPARE_TABLE_KEYS}) for the condition to prove a
 * unique-key match (`AtscriptDbView.readPlan`).
 */
const COMPARE_FIELD_KEYS = [
  "db.column.collate",
  "db.mysql.type",
  "db.mysql.collate",
  "db.mysql.charset",
  "db.pg.type",
  "db.pg.collate",
] as const;
/** Table annotations that set its columns' default charset / collation. */
const COMPARE_TABLE_KEYS = ["db.mysql.charset", "db.mysql.collate"] as const;

/** The `@db.column.collate` of `path`; on a view its own, else that of the field whose values it holds. */
function collateOf(type: TAtscriptAnnotatedType, path: string): TDbCollation | undefined {
  const collate =
    sourceFieldMetadata(type, path)?.get("db.column.collate") ??
    viewColumnSource(type, path)?.node.metadata.get("db.column.collate");
  return collate as TDbCollation | undefined;
}

/** View types whose fields already carry their inherited seals. */
const sealedViews = new WeakSet<TAtscriptAnnotatedType>();

/**
 * Carries the read seals of each view column's source field onto the view
 * type's own field metadata, so a view never exposes a value
 * differently from the table it reads:
 *
 * - `@db.writeOnly` — a column reading a write-only field (or a leaf of a
 *   write-only object), or aggregating one, is write-only on the view too, so
 *   HTTP layers seal it exactly as on the table. Fields an object view field
 *   declares again (`profile: { pin: string }`) are sealed one by one, for
 *   both seals; one it leaves out of an array or JSON value, which is read
 *   whole, refuses the view.
 * - `@db.encrypted` — a column reading an encrypted field reads its
 *   ciphertext, so it is encrypted on the view too: rows come back decrypted
 *   and filters / sorts on it are rejected, as on the table. An aggregate over
 *   an encrypted field is rejected (the table refuses it as well).
 *
 * The source is resolved exactly like {@link AtscriptDbView.getViewColumnMappings}
 * does ({@link viewFieldSource}); a source that is itself a view is sealed
 * first. A field inherited from the entry ({@link inheritedFields}) is the
 * source itself — its metadata is the entry's, never written here. Runs once
 * per view type, when a view over it is first built.
 */
function inheritViewFieldSeals(viewType: TAtscriptAnnotatedType): void {
  if (sealedViews.has(viewType) || viewType.type.kind !== "object") return;
  sealedViews.add(viewType);
  try {
    const entry = viewEntryType(viewType);
    // A view entry's own fields carry their seals before this view shares them
    if (entry && isViewType(entry)) inheritViewFieldSeals(entry);
    const props = viewType.type.props;
    const inherited = inheritedFields(viewType);
    for (const [fieldName, fieldType] of props.entries()) {
      if (computeOf(fieldType) !== undefined) continue; // second pass
      if (inherited.has(fieldName)) continue;
      const { agg, sourceType, sourcePath } = viewFieldSource(
        viewType,
        fieldName,
        fieldType,
        entry,
      );
      // COUNT(*) reads no field; an external view's untyped field has no source.
      if (agg?.aggField === "*" || !sourceType) continue;
      const source = viewSourceOf(sourceType).type;
      if (isViewType(source)) inheritViewFieldSeals(source);
      const seals = sourceFieldSeals(source, sourcePath);
      if (seals.writeOnly) fieldType.metadata.set("db.writeOnly", true);
      if (!agg) sealNestedFields(viewType, fieldType, source, sourcePath);
      if (!fieldType.metadata.has("db.writeOnly") && !(agg && seals.encrypted)) {
        const problem = sealProblem(viewType, fieldName, source, sourcePath, agg?.aggFn);
        if (problem) {
          throw new Error(`View "${tableNameOf(viewType)}" field "${fieldName}": ${problem}`);
        }
      }
      if (!seals.encrypted) continue;
      if (agg) {
        throw new Error(
          `View "${tableNameOf(viewType)}" field "${fieldName}": @db.agg.${agg.aggFn} over the ` +
            `@db.encrypted field "${sourcePath}" — ciphertext cannot be aggregated`,
        );
      }
      fieldType.metadata.set("db.encrypted", true);
    }
    // Computed columns: write-only when an operand is (transitively, an
    // intermediate computed field included); an encrypted operand is
    // rejected — ciphertext cannot be computed.
    for (const [fieldName, fieldType] of props.entries()) {
      if (inherited.has(fieldName)) continue;
      const computed = computedOperands(viewType, fieldName);
      if (!computed) continue;
      const { operands, via } = computed;
      const encrypted = operands.find((p) => props.get(p)?.metadata.has("db.encrypted"));
      if (encrypted) {
        throw new Error(
          `View "${tableNameOf(viewType)}": @db.compute over the @db.encrypted field "${encrypted}" — ciphertext cannot be computed`,
        );
      }
      if ([...operands, ...via].some((p) => props.get(p)?.metadata.has("db.writeOnly"))) {
        fieldType.metadata.set("db.writeOnly", true);
      }
    }
  } catch (error) {
    // Not sealed: every later use of the view reports the same error.
    sealedViews.delete(viewType);
    throw error;
  }
}

/**
 * Why a view field that is not sealed itself would answer a sealed field of
 * its source: an array or JSON value is read whole, and a `min` / `max` is
 * one of the values.
 */
function sealProblem(
  viewType: TAtscriptAnnotatedType,
  fieldName: string,
  source: TAtscriptAnnotatedType,
  sourcePath: string,
  aggFn: TDbAggregateFn | undefined,
): string | undefined {
  if (aggFn) {
    if (!SOURCE_VALUE_FNS.has(aggFn)) return undefined;
    const sealed = sealedFieldBelow(source, sourcePath);
    return (
      sealed && `@db.agg.${aggFn} over "${sourcePath}", which holds the sealed field "${sealed}"`
    );
  }
  const found = undeclaredSeal(viewType, fieldName, source, sourcePath);
  if (!found) return undefined;
  const { field, column } = found;
  return (
    `"${column}" is read whole, with the sealed field "${field}" the view does not declare — ` +
    `declare "${field.slice(column.length + 1)}" there too (it stays sealed), or leave "${column}" out of the view`
  );
}

/**
 * Database view abstraction driven by Atscript `@db.view.*` annotations.
 *
 * Extends {@link AtscriptDbReadable} with view plan resolution — entry table,
 * joins, filter, and materialization flag. Read operations are inherited;
 * write operations are not available on views.
 *
 * ```typescript
 * const adapter = new SqliteAdapter(db)
 * const activeUsers = new AtscriptDbView(ActiveUsersType, adapter)
 * const users = await activeUsers.findMany({ filter: {}, controls: {} })
 * ```
 */
export class AtscriptDbView<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
  DataType = TAtscriptDataType<T>,
  // Optional columns read back / filter as `null` too.
  FlatType = NullableOptional<FlatOf<T>>,
  A extends BaseDbAdapter = BaseDbAdapter,
  IdType = PrimaryKeyOf<T>,
  OwnProps = NullableOptional<OwnPropsOf<T>>,
  NavType extends Record<string, unknown> = NavPropsOf<T>,
> extends AtscriptDbReadable<T, DataType, FlatType, A, IdType, OwnProps, NavType> {
  private _viewPlan?: TViewPlan;
  private _columnMappings?: TViewColumnMapping[];
  private _readPlanner?: ViewReadPlanner;
  private _rowPreserving?: readonly string[];
  private _readThroughProblems?: readonly string[];

  override get isView(): boolean {
    return true;
  }

  /** {@link AtscriptDbReadable.of} */
  override of(
    owner: OwnerOf<T>,
  ): AtscriptDbView<T, DataType, FlatType, A, IdType, OwnProps, NavType> {
    return super.of(owner) as this;
  }

  /** {@link AtscriptDbReadable.ofAll} */
  override ofAll(): AtscriptDbView<T, DataType, FlatType, A, IdType, OwnProps, NavType> {
    return super.ofAll() as this;
  }

  /**
   * Builds the view's metadata — first stamping its fields with their
   * sources' read seals (`inheritViewFieldSeals`, once per view type), so
   * every metadata consumer sees the sealed type.
   */
  protected override _ensureBuilt(): void {
    if (!this._meta.isBuilt) inheritViewFieldSeals(this._type);
    super._ensureBuilt();
  }

  /**
   * Whether this is an external view — declared with `@db.view` only,
   * without `@db.view.for`. External views reference pre-existing DB views
   * and are not managed (created/dropped) by schema sync.
   */
  get isExternal(): boolean {
    return !this._type.metadata.has("db.view.for");
  }

  /**
   * Re-runs a `@db.view.materialized` view's query, so its rows reflect its
   * sources again (PostgreSQL: `REFRESH MATERIALIZED VIEW`; until then it
   * returns the rows of its creation or last refresh). A no-op where the view
   * is live: a plain view, or an adapter without native materialized views
   * (`BaseDbAdapter.refreshView`).
   */
  async refresh(): Promise<void> {
    if (!this.isExternal && this.viewPlan.materialized) {
      await this.adapter.refreshView?.();
    }
  }

  /**
   * Lazily resolves the view plan from `@db.view.*` metadata.
   *
   * - `db.view.for` → entry type ref (required)
   * - `db.view.joins` → array of `{ target, condition }` (optional, multiple)
   * - `db.view.filter` → query tree (optional)
   * - `db.view.materialized` → boolean (optional)
   */
  get viewPlan(): TViewPlan {
    if (this._viewPlan) {
      return this._viewPlan;
    }

    if (this.isExternal) {
      throw new Error(
        `Cannot compute view plan for external view "${this.tableName}". ` +
          `External views (declared without @db.view.for) reference pre-existing DB views.`,
      );
    }

    const metadata = this._type.metadata;

    // Resolve entry type from @db.view.for (AtscriptRef)
    const entryType = refType(metadata.get("db.view.for") as AtscriptRef);
    const entry = viewSourceOf(entryType());
    if (entry.alias) {
      throw new Error(
        `View "${this.tableName}": @db.view.for "${entry.name}" is a @db.alias — a join alias cannot be the entry table`,
      );
    }
    const entryTable = entry.table;
    const entrySchema = entry.type.metadata.get("db.schema") as string | undefined;

    // Resolve joins from @db.view.joins (array of { target: AtscriptRef, condition: AtscriptQueryNode })
    const rawJoins = metadata.get("db.view.joins") as
      | Array<{
          target: AtscriptRef;
          condition: AtscriptQueryNode;
          kind?: "inner" | "left";
          order?: AtscriptOrderItem[];
        }>
      | undefined;

    const joins: TViewJoin[] = [];
    if (rawJoins) {
      for (const join of rawJoins) {
        const targetType = refType(join.target);
        const target = viewSourceOf(targetType());
        const viewJoin: TViewJoin = {
          targetType: targetType,
          targetTable: target.table,
          scope: target.name,
          condition: join.condition,
          kind: join.kind === "left" ? "left" : "inner",
        };
        const targetSchema = target.type.metadata.get("db.schema") as string | undefined;
        if (targetSchema) viewJoin.targetSchema = targetSchema;
        if (join.order?.length) {
          // A first-row join: keys are fields of the target (qualified with
          // it), the primary key appended as the final tie-break
          const key = firstJoinKey(this.tableName, target.type, target.name);
          const order = join.order.map((item) => {
            // Runtime twin of VJ6: the chosen row would expose the ordering
            // of a ciphertext / write-only value
            const seals = sourceFieldSeals(target.type, item.ref.field);
            if (seals.encrypted || seals.writeOnly) {
              throw new Error(
                `View "${this.tableName}": the first-row join on "${target.name}" cannot order by the ${seals.encrypted ? "@db.encrypted" : "@db.writeOnly"} field "${item.ref.field}"`,
              );
            }
            return { ref: { type: targetType, field: item.ref.field }, desc: item.desc === true };
          });
          if (!order.some((item) => item.ref.field === key)) {
            order.push({ ref: { type: targetType, field: key }, desc: false });
          }
          viewJoin.first = { order, key };
        }
        joins.push(viewJoin);
      }
    }

    // Resolve filter from @db.view.filter
    const filter = metadata.get("db.view.filter") as AtscriptQueryNode | undefined;

    // Resolve having from @db.view.having
    const having = metadata.get("db.view.having") as AtscriptQueryNode | undefined;

    // Resolve materialized flag
    const materialized = metadata.has("db.view.materialized");

    this._viewPlan = {
      entryType,
      entryTable,
      ...(entrySchema ? { entrySchema } : {}),
      joins,
      filter,
      having,
      materialized,
    };

    return this._viewPlan;
  }

  /** Whether the adapter stores nested objects natively (document paths, no JSON columns). */
  private get _nested(): boolean {
    return this.adapter.supportsNestedObjects();
  }

  /**
   * Resolves a view query field ref (join condition, `@db.view.filter`,
   * conditional-aggregate predicate) to its scope name and PHYSICAL source on
   * this view's adapter — the column (or document path) with `TableMetadata`'s
   * layout rules, the path inside a JSON column, and whether the value may be
   * absent. An unqualified ref resolves against the entry table. `table` is
   * the physical table / view name, or the alias name for a `@db.alias`
   * target; a source that is itself a managed view resolves
   * to that view's own columns.
   * @throws for a ref without storage (`@db.ignore`, navigation relation) or
   *   inside an `@db.encrypted` field (relational adapters).
   */
  resolveRefSource(ref: AtscriptQueryFieldRef): { table: string; source: TViewSource } {
    const src = viewSourceOf(ref.type ? ref.type() : this.viewPlan.entryType());
    return {
      table: src.name,
      source: resolveViewSource(src.type, ref.field, this._nested),
    };
  }

  /**
   * Resolves a query field ref (join condition, `@db.view.filter`) to a
   * quoted `table.column` SQL fragment — the PHYSICAL column (flattened
   * `__` name, `@db.column` rename). An unqualified ref
   * resolves against the entry table.
   *
   * @param ref - The field reference from the query tree.
   * @param qi - Identifier quoting function (e.g. backtick for MySQL, double-quote for SQLite).
   *             Defaults to double-quote wrapping for backwards compatibility.
   * @throws when the ref reads inside a JSON column (not supported in view conditions).
   */
  resolveFieldRef(
    ref: AtscriptQueryFieldRef,
    qi: (name: string) => string = (n) => `"${n}"`,
  ): string {
    const { table, source } = this.resolveRefSource(ref);
    if (source.jsonPath) {
      throw new Error(
        `View "${this.tableName}": "${ref.field}" reads inside a JSON column — JSON paths are not supported in view conditions`,
      );
    }
    return `${qi(table)}.${qi(source.column)}`;
  }

  /**
   * Maps each view column to its source table and PHYSICAL source column.
   *
   * View fields resolve through their chain ref; fields without a ref read
   * the entry table under the same name; aggregates read their `@db.agg.*`
   * field from the entry table (or their ref). Source names are
   * physical (flattened `__` names, `@db.column`, document paths), `viewColumn`
   * is the view's own physical name, an object field whose source is a
   * flattened object expands to one mapping per leaf (on a nested-object
   * adapter it is one mapping, with `pick` when it declares only a part of
   * the stored object), and a primitive leaf
   * inside a JSON column carries `json` (rendered by adapters that support
   * JSON extraction).
   *
   * Computed once per view (the plan and the type are immutable).
   *
   * @throws for an object field over a JSON column without `@db.json` on the
   *   view field, a JSON leaf that is not a string / number / boolean, or an
   *   aggregate other than `count` over `'*'`.
   */
  getViewColumnMappings(): TViewColumnMapping[] {
    this._columnMappings ??= this._buildColumnMappings();
    return this._columnMappings;
  }

  /**
   * The `@db.column.collate` view field `path` compares with: its own, else
   * that of the table field whose values it holds (a plain column, a `min` /
   * `max`), followed through views over views. SQL views carry it by
   * themselves; for an adapter whose engine does not.
   */
  fieldCollate(path: string): TDbCollation | undefined {
    return collateOf(this._type, path);
  }

  /**
   * The read variant of this managed view for a query that reads only the
   * `needed` PHYSICAL view columns (`undefined`: every column) — the view
   * plan with every LEFT join removed that (a) matches at most one row per
   * input row and (b) feeds no needed column, no other kept join's ON clause
   * and no `@db.view.filter`. Dropping such a join leaves every row of the
   * view in place, so a query over the variant returns exactly what it
   * returns over the view. `undefined` when nothing can be dropped.
   *
   * At most one match is proven from the model: a first-row join, or an ON
   * clause whose `=` conjuncts pin every column of one of the target's unique
   * keys (primary key included) — see the views guide. Inner joins, joins to
   * a view, grouped (`@db.agg.*`), materialized and external views are never
   * pruned. A variant's {@link TViewReadPlan.columns} omit the columns of the
   * dropped joins, so a column reference the caller failed to declare fails
   * loudly instead of reading wrong data.
   *
   * Memoised per dropped-join set. Adapters use it to read through an
   * inline, pruned definition instead of the stored view.
   */
  readPlan(needed: Iterable<string> | undefined): TViewReadPlan | undefined {
    if (this.isExternal) return undefined;
    this._readPlanner ??= new ViewReadPlanner(this._planHost());
    return this._readPlanner.plan(needed);
  }

  /** The tables and views this managed view reads, of its DbSpace. */
  sources(): readonly AtscriptDbReadable<any, any, any, any, any, any, any>[] {
    if (this.isExternal) return [];
    const { entryType, joins } = this.viewPlan;
    const types = [entryType(), ...joins.map((join) => join.targetType())];
    // (for the engine that reads them: their adapters, whoever owns the rows)
    return types.flatMap((type) => this._resolve(viewSourceOf(type).type)?._unowned() ?? []);
  }

  /** A readable of this view's DbSpace for `type` (`undefined` without a resolver). */
  private _resolve(
    type: TAtscriptAnnotatedType,
  ): AtscriptDbReadable<any, any, any, any, any, any, any> | undefined {
    return this._tableResolver?.(type) as unknown as
      | AtscriptDbReadable<any, any, any, any, any, any, any>
      | undefined;
  }

  /** What the join pruner and the row-preserving rule read of this managed view. */
  private _planHost(): TRowPreservingHost {
    return {
      viewPlan: this.viewPlan,
      nested: this._nested,
      getViewColumnMappings: () => this.getViewColumnMappings(),
      resolveRefSource: (ref) => this.resolveRefSource(ref),
      uniqueKeySets: (targetType) => {
        const target = this._resolve(viewSourceOf(targetType).type);
        if (!target?.isView) return target?.uniqueKeySets;
        // A grouped managed view: its GROUP BY columns are unique per row
        const view = target as AtscriptDbView;
        const columns = view.isExternal ? [] : view.getViewColumnMappings();
        if (!columns.some((c) => c.aggFn)) return undefined;
        return [columns.filter((c) => !c.aggFn && c.expr === undefined).map((c) => c.viewColumn)];
      },
      fieldTraits: (ref) => {
        const source = viewSourceOf(ref.type ? ref.type() : this.viewPlan.entryType()).type;
        const field = sourceFieldMetadata(source, ref.field);
        const table = source.metadata as unknown as ReadonlyMap<string, unknown>;
        const column = field as unknown as ReadonlyMap<string, unknown> | undefined;
        return {
          compare: JSON.stringify([
            ...COMPARE_FIELD_KEYS.map((key) => column?.get(key) ?? null),
            ...COMPARE_TABLE_KEYS.map((key) => table.get(key) ?? null),
          ]),
          encrypted: field?.has("db.encrypted") === true,
        };
      },
      primaryKeys: () => this.primaryKeys,
      entryPrimaryKeys: () => this._entryReadable()?.primaryKeys,
    };
  }

  /** The `@db.view.for` entry's readable in this view's DbSpace ({@link _resolve}). */
  private _entryReadable(): AtscriptDbReadable<any, any, any, any, any, any, any> | undefined {
    return this._resolve(this.viewPlan.entryType());
  }

  /**
   * Whether the view is marked `@db.view.writable`: its table's read model —
   * a controller reads through the view and writes to {@link entryTable}.
   * The space refuses a marked view whose rows are not 1:1 with the table's
   * ({@link writableRefusal}).
   */
  get isWritable(): boolean {
    return this._type.metadata.has("db.view.writable");
  }

  /**
   * The `@db.view.for` table of this managed view, from the view's DbSpace —
   * where the writes of a `@db.view.writable` view go.
   * @throws for an external view, an entry that is a view, or a view built
   *   outside a DbSpace.
   */
  get entryTable(): AtscriptDbTable {
    const table = this._entryReadable();
    if (!table || table.isView) {
      throw new Error(
        `View "${this.tableName}": its entry "${this.viewPlan.entryTable}" is not a table of its DbSpace`,
      );
    }
    return table as unknown as AtscriptDbTable;
  }

  /**
   * A managed view's relations are the ones it inherits from its entry
   * (`extends`), so other tables' foreign keys name its entry table — the
   * entry's own answer, through views over views. An external view answers
   * its own name.
   */
  override get relationTableName(): string {
    if (this.isExternal) return this.tableName;
    return this._entryReadable()?.relationTableName ?? this.viewPlan.entryTable;
  }

  /**
   * A `@db.view.writable` view's row identity is its table's: its rows are
   * the table's rows, so every key of the table is unique on the view too
   * (the view collects no indexes over the fields it inherits). Its
   * identifications and `preferredId` are the table's — `/one?code=…` and
   * `DELETE ?code=…` address the view's rows like the table's. `undefined`
   * for any other view.
   */
  private _identityTable(): AtscriptDbReadable<any, any, any, any, any, any, any> | undefined {
    const entry = this.isWritable ? this._entryReadable() : undefined;
    return entry?.isView ? undefined : entry;
  }

  /** The table's on a `@db.view.writable` view ({@link _identityTable}). */
  override get identifications(): readonly TIdentification[] {
    return this._identityTable()?.identifications ?? super.identifications;
  }

  /** The table's on a `@db.view.writable` view ({@link _identityTable}). */
  override identificationsVisibleTo(
    isFieldVisible?: TIdResolveOptions["isFieldVisible"],
  ): readonly TIdentification[] {
    return (
      this._identityTable()?.identificationsVisibleTo(isFieldVisible) ??
      super.identificationsVisibleTo(isFieldVisible)
    );
  }

  /** The table's on a `@db.view.writable` view ({@link _identityTable}). */
  override get preferredId(): readonly string[] {
    return this._identityTable()?.preferredId ?? super.preferredId;
  }

  /**
   * Why this view's rows are not 1:1 with its entry table's rows — empty when
   * they are, so a controller may read through the view and write to the
   * table (the rule: {@link rowPreservingProblems} of `view-read-plan`).
   * Computed once.
   */
  rowPreservingProblems(): readonly string[] {
    this._rowPreserving ??= this.isExternal
      ? ["it is an external view — its definition is unknown"]
      : rowPreservingProblems(this._planHost());
    return this._rowPreserving;
  }

  /**
   * The refusal of a `@db.view.writable` view whose rows are not 1:1 with its
   * entry table's (the first of {@link rowPreservingProblems}) — the message
   * `DbSpace.getView` throws and schema sync's pre-flight reports. `undefined`
   * for any other view.
   */
  writableRefusal(): string | undefined {
    if (!this.isWritable) return undefined;
    const [problem] = this.rowPreservingProblems();
    return problem === undefined
      ? undefined
      : `View "${this.tableName}" cannot be its table's read model (@db.view.writable): ${problem}`;
  }

  /**
   * Why the bound adapter cannot render this managed view: one message per
   * computed column / first-row join whose feature its `viewCapabilities()`
   * does not list. Empty for an external view or when every feature is
   * rendered. Schema sync refuses such a view; the adapter's `ensureTable()`
   * throws for it (fail-closed for adapters that predate the features).
   */
  viewCapabilityProblems(): string[] {
    if (this.isExternal) return [];
    const caps = this.dbAdapter.viewCapabilities();
    const problems: string[] = [];
    if (!caps.has("compute")) {
      for (const col of this.getViewColumnMappings()) {
        if (col.expr !== undefined) {
          problems.push(
            `View "${this.tableName}" field "${col.viewPath}": computed columns (@db.compute) are not supported by this adapter (viewCapabilities())`,
          );
        }
      }
    }
    if (!caps.has("firstJoin")) {
      for (const join of this.viewPlan.joins) {
        if (join.first) {
          problems.push(
            `View "${this.tableName}" join "${join.scope}": first-row joins are not supported by this adapter (viewCapabilities())`,
          );
        }
      }
    }
    return problems;
  }

  /**
   * Why this view cannot be read through its entry table — empty for a
   * projection view (rules T1–T6 of `view-read-through`), the only kind a
   * backend without native views serves (`BaseDbAdapter.supportsNativeViews()`).
   * Computed once.
   */
  readThroughProblems(): readonly string[] {
    return (this._readThroughProblems ??= readThroughProblems(this));
  }

  private _buildColumnMappings(): TViewColumnMapping[] {
    const plan = this.viewPlan;
    const mappings: TViewColumnMapping[] = [];

    if (this._type.type.kind !== "object") {
      return mappings;
    }

    // `@db.ignore` fields exist on the type but have no column anywhere —
    // the same source of truth tables use (snapshot, column diff, DDL).
    // Iteration stays over `props`: view fields are top-level chain refs.
    const ignored = this.ignoredFields;
    const meta = this.getMetadata();
    const nested = this._nested;
    const viewName = (path: string): string | undefined =>
      nested ? meta.physicalPath(path) : meta.pathToPhysical.get(path);
    const fail = (field: string, message: string): never => {
      throw new Error(`View "${this.tableName}" field "${field}": ${message}`);
    };
    const leftJoined = new Set(plan.joins.filter((j) => j.kind === "left").map((j) => j.scope));
    const scopes = new Set([plan.entryTable, ...plan.joins.map((j) => j.scope)]);
    const entry = plan.entryType();

    for (const [fieldName, fieldType] of this._type.type.props.entries()) {
      if (ignored.has(fieldName)) {
        continue;
      }
      // A field inherited from the entry reads the entry's column, even one
      // the entry (a view) computes
      const expr = inheritedFields(this._type).has(fieldName) ? undefined : computeOf(fieldType);
      if (expr !== undefined) {
        // A computed column reads no source column (validated below)
        mappings.push({
          viewColumn: viewName(fieldName) ?? fieldName,
          viewPath: fieldName,
          sourceTable: plan.entryTable,
          sourceColumn: "",
          expr,
        });
        continue;
      }
      // Source: an inherited field's own column, else the chain ref, else the
      // aggregate's field, else the same name on the entry table
      const { agg, chained, sourceType, sourcePath } = viewFieldSource(
        this._type,
        fieldName,
        fieldType,
        entry,
      );
      const aggField = agg?.aggField;
      // The one runtime check of the aggregate rules (the compiler reports
      // them too) — renderers rely on it.
      if (aggField === "*" && agg?.aggFn !== "count") {
        fail(fieldName, `aggregate "${agg?.aggFn}" needs a field — only count accepts *`);
      }
      const src = viewSourceOf(sourceType!);
      const sourceTable = src.name;
      // Runtime twin of the compiler's scope rule: a chain ref outside the
      // FROM clause would render a column of a table the view never reads
      if (!scopes.has(sourceTable)) {
        fail(
          fieldName,
          `reads "${sourceType!.id ?? sourceTable}", which is neither the view's entry nor one of its joins — add @db.view.joins`,
        );
      }
      // A conditional sum is `COALESCE(…, 0)`: never NULL, left join or not
      const joinNullable = leftJoined.has(sourceTable) && !(agg?.aggFn === "sum" && agg.aggFilter);

      if (aggField === "*" && !chained) {
        mappings.push({
          viewColumn: viewName(fieldName) ?? fieldName,
          viewPath: fieldName,
          sourceTable,
          sourceColumn: "*",
          ...agg,
        });
        continue;
      }

      const source = resolveViewSource(src.type, sourcePath, nested);
      const ownColumn = viewName(fieldName);

      if (ownColumn === undefined && !nested) {
        // The view flattened this object field into one column per leaf.
        if (!source.flattened) {
          fail(fieldName, "source is a JSON column — add @db.json to the view field");
        }
        const prefix = `${fieldName}.`;
        for (const [viewPath, viewColumn] of meta.pathToPhysical) {
          if (!viewPath.startsWith(prefix) || ignored.has(viewPath)) continue;
          const leafPath = `${sourcePath}.${viewPath.slice(prefix.length)}`;
          const leaf = resolveViewSource(src.type, leafPath, nested);
          mappings.push(this._leafMapping(viewPath, viewColumn, sourceTable, leaf, joinNullable));
        }
        continue;
      }

      if (source.flattened) {
        fail(fieldName, "source is a flattened object — remove @db.json from the view field");
      }
      const mapping = this._leafMapping(
        fieldName,
        ownColumn ?? fieldName,
        sourceTable,
        source,
        joinNullable,
        fieldType.metadata.has("db.json"),
      );
      // A count holds a number, whatever it counts
      if (agg?.aggFn === "count" || agg?.aggFn === "countDistinct") {
        delete mapping.exact;
        delete mapping.timeSeriesTime;
      }
      if (mapping.timeSeriesTime && (agg?.aggFn === "sum" || agg?.aggFn === "avg")) {
        fail(fieldName, seriesTimeSumMessage(agg.aggFn, sourcePath));
      }
      if (nested && !agg) {
        const pick = viewFieldPick(this._type, fieldName, src.type, sourcePath);
        if (pick) mapping.pick = pick;
      }
      const collate = nested ? collateOf(src.type, sourcePath) : undefined;
      if (collate) mapping.collate = collate;
      mappings.push(agg ? { ...mapping, ...agg } : mapping);
    }

    this._checkComputed(mappings, fail);
    return mappings;
  }

  /**
   * The runtime twin of the compile-time `@db.compute` rules the renderers
   * rely on: every leaf names a (non-ignored) view column, computed columns
   * form no cycle; sets each computed mapping's `nullable`.
   */
  private _checkComputed(
    mappings: TViewColumnMapping[],
    fail: (field: string, message: string) => never,
  ): void {
    const computed = mappings.filter((m) => m.expr !== undefined);
    if (computed.length === 0) return;
    const byPath = new Map(mappings.map((m) => [m.viewPath, m]));
    const props = this._type.type.kind === "object" ? this._type.type.props : undefined;
    const state = new Map<string, "visiting" | "done">();
    const visit = (m: TViewColumnMapping, chain: string[]): void => {
      if (state.get(m.viewPath) === "done") return;
      if (state.get(m.viewPath) === "visiting") {
        fail(m.viewPath, `@db.compute depends on itself: ${[...chain, m.viewPath].join(" → ")}`);
      }
      state.set(m.viewPath, "visiting");
      walkViewExpr(m.expr!, (path) => {
        const leaf = byPath.get(path);
        if (!leaf) {
          fail(m.viewPath, `@db.compute references "${path}", which is not a column of the view`);
        }
        if (leaf.expr !== undefined) visit(leaf, [...chain, m.viewPath]);
      });
      state.set(m.viewPath, "done");
      // VC6: a computed leaf by its own expression, any other by the field's optionality
      const nullable = viewExprNullable(m.expr!, (path) => {
        const leaf = byPath.get(path)!;
        return leaf.expr === undefined
          ? props?.get(path)?.optional === true
          : leaf.nullable === true;
      });
      if (nullable) m.nullable = true;
    };
    for (const m of computed) visit(m, []);
  }

  /** One view column over one physical source (a column or a JSON leaf). */
  private _leafMapping(
    viewPath: string,
    viewColumn: string,
    sourceTable: string,
    source: TViewSource,
    joinNullable: boolean,
    viewJson = false,
  ): TViewColumnMapping {
    const mapping: TViewColumnMapping = {
      viewColumn,
      viewPath,
      sourceTable,
      sourceColumn: source.column,
    };
    if (joinNullable || source.optional || source.designType === "unknown") {
      mapping.nullable = true;
    }
    const exact = source.inJsonValue ? undefined : exactKindOf(source.designType);
    if (exact) mapping.exact = exact;
    if (source.timeSeriesTime) mapping.timeSeriesTime = true;
    if (source.jsonPath) {
      if (!isJsonLeafType(source.designType)) {
        throw new Error(
          `View "${this.tableName}" field "${viewPath}": JSON extraction supports string, number and boolean leaves only`,
        );
      }
      mapping.json = { path: source.jsonPath, type: source.designType };
    } else if (source.jsonColumn && !viewJson && isJsonLeafType(source.designType)) {
      // A primitive `@db.json` source column holds JSON text (`9`, `"abc"`):
      // the view reads its typed root value, so it returns, sorts and filters
      // by that value (a view field marked `@db.json` keeps the JSON text)
      mapping.json = { path: [], type: source.designType };
    }
    return mapping;
  }
}

/**
 * Structural type guard for views: `true` when the readable reports
 * `isView`, whether or not it is an `AtscriptDbView` instance of THIS copy
 * of `@atscript/db`. Adapters must use this (or `readable.isView`) instead of
 * `instanceof AtscriptDbView` — in a bundle that carries two copies of the
 * core (app bundle + external adapter), `instanceof` is false and the adapter
 * would create an empty physical table under the view's name.
 */
export function isAtscriptDbView(
  readable: AtscriptDbReadable<any, any, any, any, any, any, any>,
): readable is AtscriptDbView<any, any, any, any, any, any, any> {
  return readable.isView;
}

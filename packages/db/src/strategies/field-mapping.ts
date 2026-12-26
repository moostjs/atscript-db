import type {
  AggregateControls,
  AggregateQuery,
  FilterExpr,
  NullsPlacement,
  ResolvedBucket,
  ResolvedRowOrderKey,
  ResolvedSelectExpr,
  Uniquery,
  UniqueryControls,
} from "@uniqu/core";
import { isAggregateExpr, isAggregateOfExpr, isBucketExpr } from "@uniqu/core";

import { resolveAlias } from "../agg";
import type { BaseDbAdapter } from "../base-adapter";
import type { TFieldOps } from "../ops";
import type { TResolvedBucket } from "../query/buckets";
import { rewritePatterns } from "../query/integer-regex";
import { rewriteObjectNullTests } from "../query/object-null";
import { normalizeFilterEquality } from "../query/normalize-filter";
import { arithToExprNode, computedAliases } from "../query/aggregate-expr";
import {
  aliasKinds,
  fieldKind,
  resultColumns,
  SOURCE_VALUE_FNS,
  type TAliasKind,
  type TColumnSource,
} from "../query/aggregate-fns";
import {
  booleanComparand,
  COMPARE_OPS,
  comparandOf,
  mapComparands,
  numericComparand,
  textComparand,
  type TComparandStep,
} from "../query/filter-values";
import {
  EXACT_STEPS,
  exactKindOf,
  numericToNumber,
  readLong,
  toDecimalString,
  type TExactKind,
} from "../shared/exact";
import {
  isExclusionProjection,
  isObjectForm,
  UniquSelect,
  type TExprAggregate,
  type TRowOrderKey,
  type TSelectExpr,
  type TUniquComputed,
} from "../query/uniqu-select";
import {
  containsRelationFilter,
  noteRelationFilter,
  resolveRelationFilterTree,
} from "../query/relation-filter";
import {
  deletePath,
  findAncestorInSet,
  getPath,
  isPlainObject,
  selfOrAncestor,
} from "../shared/object";
import type { DbControls, DbQuery, TDbFieldMeta } from "../types";
import type { TableMetadata } from "../table/table-metadata";

/**
 * The raw (logical, pre-translation) read controls a row was fetched with —
 * what {@link FieldMappingStrategy.reconstructFromRead} needs to fill
 * `@db.column.derived` fields on document adapters and to prune the source
 * paths the caller did not ask for. `$select` is the uniqu shape (array,
 * inclusion or exclusion object); `$groupBy` the grouped query's dimensions;
 * with `$count` the answer is a number, no rows.
 */
export interface TReadControls {
  $select?: unknown;
  $groupBy?: unknown;
  $count?: unknown;
}

/**
 * How a document-adapter read handles the table's derived fields — a pure
 * function of the logical read controls, computed once per read (the
 * translation computes it again for an exclusion projection; no state
 * travels through the adapter).
 */
/**
 * How one grouped level names its operands physically (see
 * `physicalComputed`): the column of a name, its descriptor, a condition
 * translated like that level's filter, the level's computed aliases, and the
 * physical columns that identify a row (the `$rowOrder` tie-break).
 */
interface TComputedNames {
  column(name: string): string;
  fdOf(name: string): TDbFieldMeta | undefined;
  condition(where: FilterExpr): FilterExpr;
  aliases: ReadonlySet<string>;
  tieBreak: readonly string[];
}

interface TDerivedReadPlan {
  /** Derived fields to fill from their source after the read: name → source path segments. */
  fill: Array<[name: string, source: readonly string[]]>;
  /** Fetched logical paths the caller did NOT ask for — deleted after filling. */
  prune: TPrunePath[];
  /** Exclusion keys the translation must drop (the source of a wanted derived field lives under them). */
  unexclude: ReadonlySet<string>;
}

/**
 * A path to delete from a row after the read, with the number of leading
 * segments to keep: an ancestor left empty by the deletion goes too — unless
 * it is one of the first `keep` (something under it was requested, so the
 * row keeps it, as the adapter's own projection would).
 */
interface TPrunePath {
  segments: readonly string[];
  keep: number;
}

const NO_PLAN: TDerivedReadPlan = { fill: [], prune: [], unexclude: new Set() };

/** The no-projection plan of a table (every derived field, nothing pruned) — built once per table. */
const fullPlans = new WeakMap<TableMetadata, TDerivedReadPlan>();

/**
 * The logical keys the rows of a read carry: the `$select` inclusions
 * (array-form strings, object-form keys flagged `1` / `true`); those of a
 * grouped read without a `$select`, its `$groupBy` dimensions (array or
 * single string). Empty without a projection.
 */
function requestedKeys(controls: TReadControls | undefined): string[] {
  const out: string[] = [];
  const select = controls?.$select;
  const groupBy = controls?.$groupBy;
  if (!(Array.isArray(select) && select.length > 0)) {
    if (typeof groupBy === "string") {
      out.push(groupBy);
    } else if (Array.isArray(groupBy)) {
      for (const key of groupBy) if (typeof key === "string") out.push(key);
    }
  }
  if (Array.isArray(select)) {
    for (const item of select) if (typeof item === "string") out.push(item);
  } else if (isObjectForm(select)) {
    for (const [key, flag] of Object.entries(select)) {
      if (flag === 1 || flag === true) out.push(key);
    }
  }
  return out;
}

/** {@link TPrunePath} of `path`, keeping the ancestors something in `requested` lives under. */
function prunePath(path: string, requested: ReadonlySet<string>): TPrunePath {
  const segments = path.split(".");
  for (let depth = segments.length - 1; depth >= 1; depth--) {
    const prefix = `${segments.slice(0, depth).join(".")}.`;
    for (const r of requested) {
      if (r.startsWith(prefix)) return { segments, keep: depth };
    }
  }
  return { segments, keep: 0 };
}

/** Deletes a pruned path from a row, then every ancestor it left empty (down to `keep`). */
function pruneNestedPath(row: Record<string, unknown>, { segments, keep }: TPrunePath): void {
  deletePath(row, segments);
  for (let depth = segments.length - 1; depth > keep; depth--) {
    const ancestor = segments.slice(0, depth);
    const value = getPath(row, ancestor);
    if (!isObjectForm(value) || Object.keys(value).length > 0) return;
    deletePath(row, ancestor);
  }
}

/**
 * Fills the `@db.column.derived` fields a read asked for from their source
 * leaf (as stored — no type guard; `null` for a missing leaf) and removes
 * the source paths the caller did not select, so an inclusion `$select` of
 * a derived field never leaks its source and an exclusion of the source
 * still yields the derived value.
 */
function fillDerived(row: Record<string, unknown>, plan: TDerivedReadPlan): void {
  for (const [name, source] of plan.fill) {
    row[name] = getPath(row, source) ?? null;
  }
  for (const path of plan.prune) {
    pruneNestedPath(row, path);
  }
}

// ── Coercion helpers ────────────────────────────────────────────────────────

/** Coerces a storage value (0/1/null) back to a JS boolean. */
export function toBool(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  return !!value;
}

/**
 * Coerces the computed aliases of aggregate rows by what each holds
 * ({@link TAliasKind}, `aliasKinds`): a `number` alias read as engine text
 * or a bigint becomes a JS number, a `decimal` its text (`toDecimalString`),
 * a `long` its integer text, a `boolean` a JS boolean — the row reverse
 * path cannot, as an alias is no column.
 */
export function coerceAliasValues(
  rows: Array<Record<string, unknown>>,
  kinds: ReadonlyMap<string, TAliasKind>,
): void {
  for (const row of rows) {
    for (const [alias, kind] of kinds) {
      if (!(alias in row)) continue;
      const value = row[alias];
      if (value === null || value === undefined) continue;
      row[alias] = ALIAS_READS[kind](value);
    }
  }
}

/** {@link coerceAliasValues}' read step per alias kind. */
const ALIAS_READS: Record<TAliasKind, (value: unknown) => unknown> = {
  number: numericToNumber,
  decimal: toDecimalString,
  long: readLong,
  boolean: toBool,
};

/**
 * The comparand step of an exact-kind alias: the kind's text (a number
 * written out, a long canonical), then the adapter's `exactComparand` hook —
 * never a JS number, which would round it.
 */
function exactComparand(
  kind: TExactKind,
  hook: ((kind: TExactKind, text: string) => unknown) | undefined,
): TComparandStep {
  const write = EXACT_STEPS[kind].write;
  const one = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(one);
    const text = write(v);
    return hook && typeof text === "string" ? hook(kind, text) : text;
  };
  return one;
}

/**
 * The step each computed alias's `$having` comparands take ({@link comparandOf}'s
 * rule by what the alias holds): engines compare a computed value by type, not
 * by value, so `{ total: { $gt: "5" } }` would match nothing. `kinds` are the
 * aliases' ({@link aliasKinds}); `fdOf` names a picked source field.
 */
function aliasComparands(
  select: unknown,
  kinds: ReadonlyMap<string, TAliasKind>,
  meta: TableMetadata,
  fdOf: (name: string) => TDbFieldMeta | undefined,
): Map<string, TComparandStep> {
  const steps = new Map<string, TComparandStep>();
  for (const item of Array.isArray(select) ? (select as unknown[]) : []) {
    if (isBucketExpr(item)) steps.set(resolveAlias(item), textComparand);
    if (!isAggregateExpr(item) || !SOURCE_VALUE_FNS.has(item.$fn)) continue;
    const fd = typeof item.$field === "string" ? fdOf(item.$field) : undefined;
    const step = fd && comparandOf(meta, fd);
    if (step) steps.set(resolveAlias(item), step);
  }
  for (const [alias, kind] of kinds) {
    const exact = exactKindOf(kind);
    steps.set(
      alias,
      exact
        ? exactComparand(exact, meta.exactComparand)
        : kind === "boolean"
          ? booleanComparand
          : numericComparand,
    );
  }
  return steps;
}

/**
 * The renames of `columnMap` (logical → physical, or `reverse`) on `row`, in
 * place, when a new name may be another field's old one
 * ({@link TableMetadata.renamesOverlap}): every value is taken out before the
 * first one is put back.
 */
function renameOverlapping(
  row: Record<string, unknown>,
  columnMap: ReadonlyMap<string, string>,
  reverse: boolean,
): void {
  const moved: Array<[string, unknown]> = [];
  for (const [logical, physical] of columnMap) {
    const from = reverse ? physical : logical;
    if (!(from in row)) continue;
    moved.push([reverse ? logical : physical, row[from]]);
    delete row[from];
  }
  for (const [to, value] of moved) row[to] = value;
}

/**
 * `value` (the object at `segments[0..depth)`) with the leaf at
 * `segments[depth..]` formatted by `fmt`: walks plain objects only, and
 * copies each object on the way to a changed leaf (a missing, `null` or
 * non-plain step leaves `value` as it is).
 */
function withNestedLeaf(
  value: unknown,
  segments: readonly string[],
  depth: number,
  fmt: (value: unknown) => unknown,
): unknown {
  if (!isPlainObject(value)) return value;
  const key = segments[depth]!;
  if (!Object.hasOwn(value, key)) return value;
  const child = value[key];
  const next =
    depth === segments.length - 1
      ? child === null || child === undefined
        ? child
        : fmt(child)
      : withNestedLeaf(child, segments, depth + 1, fmt);
  return next === child ? value : { ...value, [key]: next };
}

/** Formats the leaf at `segments` of a read row in place (plain objects only). */
function readNestedLeaf(
  row: Record<string, unknown>,
  segments: readonly string[],
  fmt: (value: unknown) => unknown,
): void {
  let current: unknown = row;
  const last = segments.length - 1;
  for (let i = 0; i < last; i++) {
    if (!isPlainObject(current)) return;
    current = current[segments[i]!];
  }
  if (!isPlainObject(current)) return;
  const leaf = current[segments[last]!];
  if (leaf !== null && leaf !== undefined) current[segments[last]!] = fmt(leaf);
}

// ── Abstract base ───────────────────────────────────────────────────────────

/**
 * Strategy for mapping data between logical field shapes and physical storage.
 * Two implementations: {@link DocumentFieldMapper} (nested objects, NoSQL)
 * and `RelationalFieldMapper` (flattened columns, SQL).
 */
export abstract class FieldMappingStrategy {
  // ── Read path ───────────────────────────────────────────────────────────

  /**
   * Physical row → logical row. `controls` are the raw read
   * controls the row was fetched with — document adapters fill
   * `@db.column.derived` fields from their source paths and prune sources
   * the caller did not select; relational adapters ignore them (the derived
   * column is a real column).
   */
  abstract reconstructFromRead(
    row: Record<string, unknown>,
    meta: TableMetadata,
    controls?: TReadControls,
  ): Record<string, unknown>;

  /**
   * {@link reconstructFromRead} over every row of one read — the per-read
   * work (the derived read plan on document adapters) is done once for all
   * of them. The default maps the rows one by one.
   */
  reconstructRows(
    rows: Record<string, unknown>[],
    meta: TableMetadata,
    controls?: TReadControls,
  ): Record<string, unknown>[] {
    return rows.map((row) => this.reconstructFromRead(row, meta, controls));
  }

  abstract translateQuery(query: Uniquery, meta: TableMetadata): DbQuery;

  /**
   * The physical path of a logical field path — a `__`-joined column
   * (relational) or a document path with `@db.column` renames applied.
   */
  protected abstract physicalPath(logical: string, meta: TableMetadata): string;

  /**
   * Whether {@link physicalPath} can differ from the logical path for this
   * table; `false` lets the path translations hand their input back as-is.
   */
  protected renamesPaths(_meta: TableMetadata): boolean {
    return true;
  }

  /**
   * Translates a grouped query to physical names: the filter and `$having`
   * through {@link translateFilter}, and every field path in `$groupBy`,
   * `$select` (plain and computed `$field`s) and `$sort` through
   * {@link physicalPath}. Computed aliases pass through (a bucket alias never
   * equals a field name).
   *
   * `buckets` are the query's calendar buckets as the core's normalizer
   * resolved them (`normalizeComputedSelect` — `AtscriptDbReadable.aggregate`
   * runs it before the guards); they reach adapters with `field` made
   * physical and the source descriptor as `fd`. `exprs` / `rowOrder` are the
   * arithmetic entries and `$rowOrder` keys of the same normalizer
   * (`resolveComputedSelect`): they reach adapters as `$select.exprAggregates`
   * / `.exprs` / `.rowOrder` with physical names (the primary key appended to
   * the order); `$rowOrder` itself is not forwarded.
   */
  translateAggregateQuery(
    query: AggregateQuery,
    meta: TableMetadata,
    buckets: readonly ResolvedBucket[],
    exprs: readonly ResolvedSelectExpr[] = [],
    rowOrder?: readonly ResolvedRowOrderKey[],
  ): DbQuery {
    const controls = query.controls;
    const aliases = computedAliases(controls.$select);
    const results = resultColumns(controls.$select, (name) => ({
      fd: meta.descriptorByPath.get(name),
    }));
    const physicalBuckets: TResolvedBucket[] = buckets.map((b) => ({
      ...b,
      field: this.physicalPath(b.field, meta),
      fd: meta.descriptorByPath.get(b.field)!,
    }));
    const select = controls.$select && this.physicalSelect(controls.$select, meta);
    const computed = this.physicalComputed(
      {
        column: (name) => this.physicalPath(name, meta),
        fdOf: (name) => meta.descriptorByPath.get(name),
        condition: (where) => this.translateCondition(where, meta),
        aliases,
        tieBreak: meta.primaryKeys.map((pk) => this.physicalPath(pk, meta)),
      },
      exprs,
      rowOrder,
      controls.$select,
    );
    return {
      filter: this.translateFilter((query.filter ?? {}) as FilterExpr, meta),
      controls: {
        ...controls,
        $with: undefined,
        $rowOrder: undefined,
        $groupBy: this.renamesPaths(meta)
          ? controls.$groupBy.map((key) => (aliases.has(key) ? key : this.physicalPath(key, meta)))
          : controls.$groupBy,
        $select: select
          ? new UniquSelect(select, meta.allPhysicalFields, physicalBuckets, computed)
          : undefined,
        $sort: controls.$sort && this.physicalSort(controls.$sort, meta, aliases),
        $nulls: controls.$nulls && this.physicalNulls(controls.$nulls, meta, aliases),
        $having: controls.$having
          ? this.translateHaving(
              rewritePatterns(controls.$having, meta, (name) => results(name)?.fd),
              meta,
              aliases,
              aliasComparands(
                controls.$select,
                aliasKinds(controls.$select, (name) => fieldKind(meta.descriptorByPath.get(name))),
                meta,
                (name) => meta.descriptorByPath.get(name),
              ),
            )
          : undefined,
      },
      insights: query.insights,
    };
  }

  /**
   * A two-level aggregate: `inner` is the translated inner
   * level (its `$select` lists every inner column); the root controls read
   * inner columns — an inner `$groupBy` field by the name the inner rows
   * carry it under (its physical path, as the inner level groups it), an
   * inner alias as is. `columns` are the inner columns by logical name,
   * `resolution` uniqu's `resolveNested` answer. Conditions (`$where`,
   * `$having`) keep alias keys and translate field keys like a filter.
   * `first` / `last` rows are ordered by `$rowOrder`, then by every inner
   * `$groupBy` entry (which identify an inner row).
   */
  translateNestedAggregate(
    query: AggregateQuery,
    meta: TableMetadata,
    inner: DbQuery,
    columns: ReadonlyMap<
      string,
      { kind: "key" | "computed"; fd?: TDbFieldMeta; holds?: TAliasKind }
    >,
    resolution: {
      outer: {
        buckets: readonly ResolvedBucket[];
        exprs: readonly ResolvedSelectExpr[];
        rowOrder?: readonly ResolvedRowOrderKey[];
      };
    },
  ): DbQuery {
    const controls = query.controls;
    const renames = this.renamesPaths(meta);
    const col = (name: string) =>
      renames && columns.get(name)?.kind === "key" ? this.physicalPath(name, meta) : name;
    const outerAliases = computedAliases(controls.$select);
    // Names of conditions that are no table field: inner computed columns and outer aliases.
    const notFields = new Set(outerAliases);
    for (const [name, source] of columns) if (source.kind === "computed") notFields.add(name);
    // What they hold: the inner computed columns' kinds, and the outer aliases over them.
    const holds = (name: string) => columns.get(name)?.holds;
    const kinds = aliasKinds(controls.$select, holds);
    for (const name of notFields) {
      const kind = holds(name);
      if (kind !== undefined && !kinds.has(name)) kinds.set(name, kind);
    }
    const steps = aliasComparands(controls.$select, kinds, meta, (name) => columns.get(name)?.fd);
    for (const name of notFields) {
      const fd = steps.has(name) ? undefined : columns.get(name)?.fd;
      const step = fd && comparandOf(meta, fd);
      if (step) steps.set(name, step);
    }
    // A `$where` reads the inner columns, the `$having` the outer result columns.
    const column = (name: string): TColumnSource | undefined => columns.get(name);
    const condition = (filter: unknown, columnOf = column) =>
      this.translateHaving(
        rewritePatterns(filter as FilterExpr, meta, (name) => columnOf(name)?.fd),
        meta,
        notFields,
        steps,
      );
    const { buckets, exprs, rowOrder } = resolution.outer;

    const select = (controls.$select as unknown[] | undefined)?.map((item: unknown) => {
      if (typeof item === "string") return col(item);
      if (isAggregateExpr(item)) {
        const field =
          typeof item.$field === "string"
            ? item.$field === "*"
              ? "*"
              : col(item.$field)
            : item.$field.map(col);
        return {
          ...item,
          $as: resolveAlias(item),
          $field: field,
          ...(item.$where !== undefined && { $where: condition(item.$where) }),
        };
      }
      if (isBucketExpr(item)) return { ...item, $as: resolveAlias(item), $field: col(item.$field) };
      return item;
    });

    const computed = this.physicalComputed(
      {
        column: col,
        fdOf: (name) => columns.get(name)?.fd,
        condition,
        aliases: outerAliases,
        // An inner row is identified by its inner `$groupBy` entries: the final tie-break.
        tieBreak: (inner.controls.$groupBy as string[] | undefined) ?? [],
      },
      exprs,
      rowOrder,
      controls.$select as AggregateControls["$select"],
    );
    const physicalBuckets: TResolvedBucket[] = buckets.map((b) => ({
      ...b,
      field: col(b.field),
      fd: columns.get(b.field)!.fd!,
    }));
    const result = (name: string) => (outerAliases.has(name) ? name : col(name));
    const renameKeys = <V>(record: Record<string, V> | undefined) =>
      record &&
      Object.fromEntries(Object.entries(record).map(([key, value]) => [result(key), value]));

    return {
      filter: inner.filter,
      controls: {
        ...controls,
        $with: undefined,
        $rowOrder: undefined,
        $from: inner.controls,
        $groupBy: ((controls.$groupBy ?? []) as string[]).map(result),
        $select: select
          ? new UniquSelect(
              select as UniqueryControls["$select"],
              undefined,
              physicalBuckets,
              computed,
            )
          : undefined,
        $sort: renameKeys(controls.$sort as Record<string, 1 | -1> | undefined),
        $nulls: renameKeys(controls.$nulls as Record<string, NullsPlacement> | undefined),
        $having: controls.$having
          ? condition(controls.$having, resultColumns(controls.$select, column))
          : undefined,
      } as DbControls,
      insights: query.insights,
    };
  }

  /**
   * `$having` with physical keys — except the computed output `aliases`,
   * which stay as written (an alias equal to a renamed field's name,
   * `first(raisedAt):raisedAt`, is the alias, exactly as in `$sort`). The
   * comparands of an alias reach the adapter by what it holds
   * ({@link aliasComparands}).
   */
  private translateHaving(
    having: FilterExpr,
    meta: TableMetadata,
    aliases: ReadonlySet<string>,
    steps: ReadonlyMap<string, TComparandStep>,
  ): FilterExpr {
    if (aliases.size === 0 || !having || typeof having !== "object") {
      return this.translateCondition(having, meta);
    }
    const out: Record<string, unknown> = {};
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(having as Record<string, unknown>)) {
      if (key === "$and" || key === "$or") {
        out[key] = (value as FilterExpr[]).map((f) =>
          this.translateHaving(f, meta, aliases, steps),
        );
      } else if (key === "$not") {
        out[key] = this.translateHaving(value as FilterExpr, meta, aliases, steps);
      } else if (aliases.has(key)) {
        const step = steps.get(key);
        out[key] = step ? mapComparands(value, step) : value;
      } else {
        fields[key] = value;
      }
    }
    return Object.keys(fields).length > 0
      ? { ...out, ...(this.translateCondition(fields as FilterExpr, meta) as object) }
      : (out as FilterExpr);
  }

  /**
   * The arithmetic and `$rowOrder` parts of a grouped level with PHYSICAL
   * names (`names` maps them — the table, or the inner columns of a
   * two-level aggregate): a row-level operand is a column; a group-level
   * operand stays an alias, or becomes the physical name of a `$groupBy`
   * field. `names.tieBreak` is appended to the order as the final ascending
   * tie-break.
   */
  private physicalComputed(
    names: TComputedNames,
    exprs: readonly ResolvedSelectExpr[],
    rowOrder: readonly ResolvedRowOrderKey[] | undefined,
    select: AggregateControls["$select"],
  ): TUniquComputed {
    // The columns a single-field aggregate or a calendar bucket reads, with their
    // descriptors (an adapter whose engine cannot aggregate a type directly
    // needs the type).
    const sources = new Map<string, TDbFieldMeta>();
    // The conditions of row-level expression aggregates, by alias (translated like the filter).
    const exprWheres = new Map<string, FilterExpr>();
    for (const item of select ?? []) {
      if (isAggregateOfExpr(item) && item.$where !== undefined) {
        exprWheres.set(item.$as, names.condition(item.$where as FilterExpr));
      }
      // (a field list is `countDistinct`'s only)
      if (!isAggregateExpr(item) && !isBucketExpr(item)) continue;
      if (typeof item.$field !== "string") continue;
      const fd = names.fdOf(item.$field);
      if (fd) sources.set(names.column(item.$field), fd);
    }
    const exprAggregates: TExprAggregate[] = [];
    const groupExprs: TSelectExpr[] = [];
    for (const e of exprs) {
      const operands = new Set<string>();
      const node = arithToExprNode(e.expr, (name) => {
        const resolved = e.level === "group" && names.aliases.has(name) ? name : names.column(name);
        operands.add(resolved);
        return resolved;
      });
      if (e.level === "row") {
        const where = exprWheres.get(e.alias);
        exprAggregates.push({
          fn: e.fn!,
          alias: e.alias,
          expr: node,
          names: [...operands],
          ...(where !== undefined && { where }),
        });
      } else {
        groupExprs.push({ alias: e.alias, expr: node, names: [...operands] });
      }
    }
    let order: TRowOrderKey[] | undefined;
    if (rowOrder?.length) {
      order = rowOrder.map((k) => ({
        column: names.column(k.field),
        desc: k.desc,
        ...(k.nulls && { nulls: k.nulls }),
      }));
      for (const column of names.tieBreak) {
        if (!order.some((k) => k.column === column)) order.push({ column, desc: false });
      }
    }
    return { exprAggregates, exprs: groupExprs, rowOrder: order, sources };
  }

  /**
   * `$select` with its field paths made physical: array-form names and
   * computed `$field`s (`'*'` kept), or the keys of the object
   * (inclusion / exclusion) form. An aggregate's output alias is fixed
   * (`$as`) from its LOGICAL field first, so a default alias never leaks a
   * physical name (`sum(amount)` over `@db.column 'amount_cents'` stays
   * `sum_amount`); a bucket's alias is already resolved.
   */
  protected physicalSelect(
    select: NonNullable<UniqueryControls["$select"]>,
    meta: TableMetadata,
  ): NonNullable<UniqueryControls["$select"]> {
    const renames = this.renamesPaths(meta);
    if (Array.isArray(select)) {
      return select.map((item: unknown) => {
        if (typeof item === "string") return renames ? this.physicalPath(item, meta) : item;
        if (isAggregateExpr(item)) {
          let next = item;
          if (renames && item.$field !== "*") {
            // a `countDistinct` field list: each name is a path of its own
            const field =
              typeof item.$field === "string"
                ? this.physicalPath(item.$field, meta)
                : item.$field.map((f) => this.physicalPath(f, meta));
            if (String(field) !== String(item.$field)) {
              next = { ...item, $as: resolveAlias(item), $field: field } as typeof item;
            }
          }
          // A condition reads the row like the filter does: the same translation
          // (physical names, storage values), whatever the adapter's paths.
          if (item.$where !== undefined) {
            next = {
              ...next,
              $where: this.translateCondition(item.$where as FilterExpr, meta),
            } as typeof item;
          }
          return next;
        }
        if (isBucketExpr(item) && renames) {
          const physical = this.physicalPath(item.$field, meta);
          return physical === item.$field ? item : { ...item, $field: physical };
        }
        return item;
      }) as NonNullable<UniqueryControls["$select"]>;
    }
    if (!renames) return select;
    const translated: Record<string, 0 | 1> = {};
    for (const [key, flag] of Object.entries(select as Record<string, 0 | 1>)) {
      translated[this.physicalPath(key, meta)] = flag;
    }
    return translated as NonNullable<UniqueryControls["$select"]>;
  }

  /** `$sort` with physical keys; computed `aliases` (grouped queries) pass through. */
  protected physicalSort(
    sort: NonNullable<DbControls["$sort"]>,
    meta: TableMetadata,
    aliases?: ReadonlySet<string>,
  ): DbControls["$sort"] {
    return this.physicalKeys(sort as Record<string, 1 | -1>, meta, aliases);
  }

  /**
   * `$nulls` with physical keys, like {@link physicalSort}. The core hands
   * over only the resolved entries.
   */
  protected physicalNulls(
    nulls: NonNullable<DbControls["$nulls"]>,
    meta: TableMetadata,
    aliases?: ReadonlySet<string>,
  ): DbControls["$nulls"] {
    return this.physicalKeys(nulls as Record<string, NullsPlacement>, meta, aliases);
  }

  /** `map` with its field-path keys made physical; computed `aliases` pass through. */
  private physicalKeys<V>(
    map: Record<string, V>,
    meta: TableMetadata,
    aliases?: ReadonlySet<string>,
  ): Record<string, V> {
    if (!this.renamesPaths(meta)) return map;
    const translated: Record<string, V> = {};
    for (const [key, value] of Object.entries(map)) {
      translated[aliases?.has(key) ? key : this.physicalPath(key, meta)] = value;
    }
    return translated;
  }

  /**
   * Translates a logical filter for the adapter: relational predicates are
   * resolved first (`resolveRelationFilterTree`), then every key and value
   * goes through {@link translateResolvedFilter}. `depth` is the predicate
   * level of `filter` itself (0 for a query's own filter; the related tables
   * translate predicate operands at deeper levels).
   */
  translateFilter(filter: FilterExpr, meta: TableMetadata, depth = 0): FilterExpr {
    return this.translateLogical(this.logicalFilter(filter, meta), meta, depth);
  }

  /**
   * {@link translateFilter} without the equality normalization: `$having`
   * and aggregate conditions compare their operands as given.
   */
  protected translateCondition(filter: FilterExpr, meta: TableMetadata): FilterExpr {
    return this.translateLogical(this.logicalFilter(filter, meta, false), meta, 0);
  }

  /**
   * A filter's logical rewrites, before relational predicates are resolved:
   * equality lookups on `@normalize.*` fields normalized (`lookups`, see
   * `normalizeFilterEquality`), patterns ({@link rewritePatterns}), object null tests.
   */
  protected logicalFilter(filter: FilterExpr, meta: TableMetadata, lookups = true): FilterExpr {
    if (lookups) filter = normalizeFilterEquality(filter, meta);
    return rewriteObjectNullTests(rewritePatterns(filter, meta), meta);
  }

  /** A {@link logicalFilter} with its relational predicates resolved, translated. */
  private translateLogical(filter: FilterExpr, meta: TableMetadata, depth: number): FilterExpr {
    const has = containsRelationFilter(filter);
    const resolved = has ? resolveRelationFilterTree(filter, meta, depth) : filter;
    return this.noteTranslated(filter, this.translateResolvedFilter(resolved, meta), has);
  }

  /**
   * `out` — the translation of the caller's `filter` — with its pre-scan
   * result (`has`) cached for the adapter's repeated `containsRelationFilter`
   * checks; only when the core built it (never the caller's own object).
   */
  protected noteTranslated(filter: unknown, out: FilterExpr, has: boolean): FilterExpr {
    if (out !== filter) noteRelationFilter(out, has);
    return out;
  }

  /**
   * Recursively walks a filter expression (predicates already resolved),
   * applying `@db.column` key renames (document paths —
   * {@link TableMetadata.documentPath}) and adapter-specific value formatting
   * via `formatFilterValue`. A resolved predicate passes through under its
   * navigation-field key.
   *
   * The relational mapper overrides this to use `leafByLogical` for deeper
   * key resolution (flattened nested paths).
   */
  protected translateResolvedFilter(filter: FilterExpr, meta: TableMetadata): FilterExpr {
    if (!filter || typeof filter !== "object") {
      return filter;
    }
    if (!meta.filterFormatters && meta.columnMap.size === 0 && meta.derivedFields.size === 0) {
      return filter;
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
      if (key === "$and" || key === "$or") {
        result[key] = (value as FilterExpr[]).map((f) => this.translateResolvedFilter(f, meta));
      } else if (key === "$not") {
        result[key] = this.translateResolvedFilter(value as FilterExpr, meta);
      } else if (meta.navFields.has(key)) {
        // A relational predicate on a navigation field — already resolved.
        result[key] = value;
      } else if (key.startsWith("$")) {
        result[key] = value;
      } else {
        // Formatters are keyed by the field descriptor's physical name.
        const physical = this.physicalPath(key, meta);
        result[physical] = this.formatFilterValue(physical, value, meta);
      }
    }
    return result as FilterExpr;
  }

  // ── Write path ──────────────────────────────────────────────────────────

  abstract prepareForWrite(
    payload: Record<string, unknown>,
    meta: TableMetadata,
    adapter: BaseDbAdapter,
  ): Record<string, unknown>;

  abstract translatePatchKeys(
    update: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown>;

  /** `$inc` / `$mul` field-op keys to physical names ({@link physicalPath}). */
  translateOpsKeys(ops: TFieldOps, meta: TableMetadata): TFieldOps {
    if (!this.renamesPaths(meta)) return ops;
    const physical = (rec: Record<string, number>) => {
      const out: Record<string, number> = {};
      for (const key in rec) out[this.physicalPath(key, meta)] = rec[key]!;
      return out;
    };
    return { inc: ops.inc && physical(ops.inc), mul: ops.mul && physical(ops.mul) };
  }

  // ── Shared implementations ──────────────────────────────────────────────

  /**
   * Reverse-maps `@db.column` renames on a row read from storage.
   * Renames physical keys back to logical names in-place.
   */
  protected reverseColumnRenames(row: Record<string, unknown>, meta: TableMetadata): void {
    if (meta.renamesOverlap) return renameOverlapping(row, meta.columnMap, true);
    for (const [logical, physical] of meta.columnMap.entries()) {
      if (physical in row) {
        row[logical] = row[physical];
        delete row[physical];
      }
    }
  }

  /** Applies `@db.column` renames to prepared (logical-named) data, in-place. */
  protected applyColumnRenames(data: Record<string, unknown>, meta: TableMetadata): void {
    if (meta.renamesOverlap) return renameOverlapping(data, meta.columnMap, false);
    for (const [logical, physical] of meta.columnMap.entries()) {
      if (logical in data) {
        data[physical] = data[logical];
        delete data[logical];
      }
    }
  }

  /**
   * Coerces field values from storage representation to JS types (booleans
   * from 0/1). Decimal and long columns are read by their `fromStorage`
   * formatter, where the core's step follows the adapter's.
   */
  protected coerceFieldValues(
    row: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown> {
    if (meta.booleanFields.size === 0) {
      return row;
    }
    for (const field of meta.booleanFields) {
      if (field in row) {
        row[field] = toBool(row[field]);
      }
    }
    return row;
  }

  /**
   * Applies adapter-specific fromStorage formatting to a row read from the database.
   * Converts storage representations back to JS values (e.g. Date → epoch ms).
   */
  protected applyFromStorageFormatters(
    row: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown> {
    if (!meta.fromStorageFormatters) {
      return row;
    }
    for (const [col, fmt] of meta.fromStorageFormatters) {
      const val = row[col];
      if (val !== null && val !== undefined) {
        row[col] = fmt(val);
      }
    }
    return row;
  }

  /**
   * Sets a value at a dot-notation path, creating intermediate objects as needed.
   */
  protected setNestedValue(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
    const parts = dotPath.split(".");
    let current: Record<string, unknown> = obj;

    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (current[part] === undefined || current[part] === null) {
        current[part] = {};
      }
      current = current[part] as Record<string, unknown>;
    }

    current[parts[parts.length - 1]] = value;
  }

  /**
   * If all children of a flattened parent are null, collapse the parent to null.
   */
  protected reconstructNullParent(
    obj: Record<string, unknown>,
    parentPath: string,
    meta: TableMetadata,
  ): void {
    const parts = parentPath.split(".");
    let current: Record<string, unknown> = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (current[parts[i]] === undefined || current[parts[i]] === null) {
        return;
      }
      current = current[parts[i]] as Record<string, unknown>;
    }

    const lastPart = parts[parts.length - 1];
    const parentObj = current[lastPart];
    if (typeof parentObj !== "object" || parentObj === null) {
      return;
    }

    let allNull = true;
    const parentKeys = Object.keys(parentObj as Record<string, unknown>);
    for (const k of parentKeys) {
      const v = (parentObj as Record<string, unknown>)[k];
      if (v !== null && v !== undefined) {
        allNull = false;
        break;
      }
    }

    if (allNull) {
      const parentType = meta.flatMap?.get(parentPath);
      current[lastPart] = parentType?.optional ? null : {};
    }
  }

  /**
   * Applies adapter-specific value formatting to a single filter value.
   * Handles direct values, operator objects ({$gt: v}), and $in/$nin arrays —
   * the operands that are compared with stored values only: a pattern, a
   * length, a circle or an `$exists` flag is no stored value.
   */
  protected formatFilterValue(physicalName: string, value: unknown, meta: TableMetadata): unknown {
    const fmt = meta.filterFormatters?.get(physicalName);
    if (!fmt) {
      return value;
    }

    if (value === null || value === undefined) {
      return value;
    }

    // Direct value: { field: 123 } — arrays are direct values too
    // (e.g. a geoPoint tuple equality filter), not operator objects.
    if (typeof value !== "object" || Array.isArray(value)) {
      return fmt(value);
    }

    // Class instances (ObjectId, Date, ...) are direct values too — only plain
    // objects can carry operators; rebuilding an instance from its entries
    // would destroy it.
    if (!isPlainObject(value)) {
      return fmt(value);
    }

    // Operator object: { $gt: 123, $lt: 456 }
    const ops = value as Record<string, unknown>;
    const formatted: Record<string, unknown> = {};
    for (const [op, opVal] of Object.entries(ops)) {
      if (!COMPARE_OPS.has(op) || opVal === null || opVal === undefined) {
        formatted[op] = opVal;
      } else if ((op === "$in" || op === "$nin") && Array.isArray(opVal)) {
        formatted[op] = opVal.map((v) => (v === null || v === undefined ? v : fmt(v)));
      } else {
        formatted[op] = fmt(opVal);
      }
    }
    return formatted;
  }

  /**
   * Applies adapter-specific value formatting to prepared (physical-named) data.
   */
  protected formatWriteValues(
    data: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown> {
    if (!meta.toStorageFormatters) {
      return data;
    }
    for (const [col, fmt] of meta.toStorageFormatters) {
      const val = data[col];
      if (val !== null && val !== undefined) {
        data[col] = fmt(val);
      }
    }
    return data;
  }

  /**
   * Prepares primary key values and strips ignored fields.
   * Shared pre-processing for both document and relational write paths.
   */
  protected prepareCommon(
    data: Record<string, unknown>,
    meta: TableMetadata,
    adapter: BaseDbAdapter,
  ): void {
    // Prepare primary key values
    for (const pk of meta.primaryKeys) {
      if (data[pk] !== undefined) {
        const fieldType = meta.flatMap?.get(pk);
        if (fieldType) {
          data[pk] = adapter.prepareId(data[pk], fieldType);
        }
      }
    }

    // Strip top-level ignored fields
    for (const field of meta.ignoredFields) {
      if (!field.includes(".")) {
        delete data[field];
      }
    }

    // Strip @db.column.derived fields — computed from the row, never written
    meta.stripDerived(data);
  }
}

// ── Document field mapper (NoSQL — passthrough) ─────────────────────────────

/**
 * Field mapper for document-oriented adapters (e.g. MongoDB).
 * Nested objects are preserved as-is. Only applies column renames and
 * value coercion.
 */
export class DocumentFieldMapper extends FieldMappingStrategy {
  reconstructFromRead(
    row: Record<string, unknown>,
    meta: TableMetadata,
    controls?: TReadControls,
  ): Record<string, unknown> {
    return this._reconstruct(row, meta, this._derivedPlanFor(meta, controls));
  }

  override reconstructRows(
    rows: Record<string, unknown>[],
    meta: TableMetadata,
    controls?: TReadControls,
  ): Record<string, unknown>[] {
    const plan = this._derivedPlanFor(meta, controls);
    return rows.map((row) => this._reconstruct(row, meta, plan));
  }

  private _derivedPlanFor(
    meta: TableMetadata,
    controls: TReadControls | undefined,
  ): TDerivedReadPlan | undefined {
    return meta.derivedFields.size > 0 ? this.derivedReadPlan(controls, meta) : undefined;
  }

  private _reconstruct(
    row: Record<string, unknown>,
    meta: TableMetadata,
    plan: TDerivedReadPlan | undefined,
  ): Record<string, unknown> {
    // Coerce/format while row still has physical keys, then rename
    this.coerceFieldValues(row, meta);
    this.applyFromStorageFormatters(row, meta);
    if (meta.columnMap.size > 0) {
      this.reverseColumnRenames(row, meta);
    }
    if (plan) {
      fillDerived(row, plan);
    }
    return row;
  }

  /** See {@link TDerivedReadPlan}. */
  private derivedReadPlan(
    controls: TReadControls | undefined,
    meta: TableMetadata,
  ): TDerivedReadPlan {
    if (meta.derivedFields.size === 0) return NO_PLAN;
    const select = controls?.$select;
    const groupBy = controls?.$groupBy;
    const grouped = Array.isArray(groupBy) ? groupBy.length > 0 : typeof groupBy === "string";

    // No projection (or an empty one): every derived field, nothing pruned
    if (
      !grouped &&
      (select === undefined ||
        select === null ||
        (isObjectForm(select) && Object.keys(select).length === 0))
    ) {
      let plan = fullPlans.get(meta.shared);
      if (!plan) {
        plan = {
          fill: [...meta.derivedFields].map(([name, d]) => [name, d.sourcePath.split(".")]),
          prune: [],
          unexclude: new Set(),
        };
        fullPlans.set(meta.shared, plan);
      }
      return plan;
    }

    // The stored paths the read asks for (a derived field is never one of its own)
    const keys = requestedKeys(controls);
    const requested = new Set(keys.filter((key) => !meta.derivedFields.has(key)));
    const fill: TDerivedReadPlan["fill"] = [];
    const prune = new Set<string>();

    if (isExclusionProjection(select)) {
      const excluded = new Set(
        Object.entries(select)
          .filter(([, flag]) => flag === 0 || flag === false)
          .map(([key]) => key),
      );
      const unexclude = new Set<string>();
      for (const [name, derived] of meta.derivedFields) {
        if (excluded.has(name)) continue;
        fill.push([name, derived.sourcePath.split(".")]);
        // The source was excluded (itself or through an ancestor): fetch that
        // subtree for the derived value, drop it again afterwards
        for (
          let key = selfOrAncestor(derived.sourcePath, excluded);
          key !== undefined;
          key = findAncestorInSet(key, excluded)
        ) {
          unexclude.add(key);
          prune.add(key);
        }
      }
      return { fill, prune: [...prune].map((p) => prunePath(p, requested)), unexclude };
    }

    // Inclusion (array / object form) or a grouped query: the derived fields
    // named are filled; a source nobody asked for is pruned
    const names = new Set(keys);
    for (const [name, derived] of meta.derivedFields) {
      if (!names.has(name)) continue;
      fill.push([name, derived.sourcePath.split(".")]);
      if (selfOrAncestor(derived.sourcePath, requested) === undefined)
        prune.add(derived.sourcePath);
    }
    return { fill, prune: [...prune].map((p) => prunePath(p, requested)), unexclude: new Set() };
  }

  /**
   * {@link FieldMappingStrategy.physicalSelect} plus the derived-field rules
   * of an exclusion projection: a derived key is not a stored path (dropping
   * it just leaves the field unfilled), and the source subtree of a wanted
   * derived field is fetched even when excluded (pruned after the read).
   */
  protected override physicalSelect(
    select: NonNullable<UniqueryControls["$select"]>,
    meta: TableMetadata,
  ): NonNullable<UniqueryControls["$select"]> {
    if (meta.derivedFields.size === 0 || !isExclusionProjection(select)) {
      return super.physicalSelect(select, meta);
    }
    const { unexclude } = this.derivedReadPlan({ $select: select }, meta);
    const stored: Record<string, unknown> = {};
    for (const [key, flag] of Object.entries(select)) {
      if (!meta.derivedFields.has(key) && !unexclude.has(key)) stored[key] = flag;
    }
    return super.physicalSelect(stored as NonNullable<UniqueryControls["$select"]>, meta);
  }

  /**
   * Every field-path position goes through `@db.column` renames
   * ({@link TableMetadata.documentPath}): filter keys, `$select` fields
   * (array, inclusion and exclusion forms) and `$sort` keys.
   */
  translateQuery(query: Uniquery, meta: TableMetadata): DbQuery {
    const controls = query.controls;
    const select = controls?.$select && this.physicalSelect(controls.$select, meta);
    return {
      filter: this.translateFilter(query.filter as FilterExpr, meta),
      controls: {
        ...controls,
        $with: undefined,
        $select: select ? new UniquSelect(select, meta.allPhysicalFields) : undefined,
        $sort: controls?.$sort && this.physicalSort(controls.$sort, meta),
        $nulls: controls?.$nulls && this.physicalNulls(controls.$nulls, meta),
      },
      insights: query.insights,
    };
  }

  /** A document path with `@db.column` renames ({@link TableMetadata.documentPath}). */
  protected physicalPath(logical: string, meta: TableMetadata): string {
    return meta.documentPath(logical);
  }

  protected override renamesPaths(meta: TableMetadata): boolean {
    return meta.columnMap.size > 0 || meta.derivedFields.size > 0;
  }

  prepareForWrite(
    payload: Record<string, unknown>,
    meta: TableMetadata,
    adapter: BaseDbAdapter,
  ): Record<string, unknown> {
    const data = { ...payload };
    this.prepareCommon(data, meta, adapter);

    // Column renames only (no flattening)
    this.applyColumnRenames(data, meta);
    return this.formatWriteValues(data, meta);
  }

  /**
   * {@link FieldMappingStrategy.formatWriteValues} plus the formatters of
   * nested document paths: a key naming the path itself
   * (`"a.b"`, a decomposed patch) is formatted like a top-level one; a key
   * naming an ancestor (`a`, or `"a.b"` for `a.b.c`) has its plain nested
   * objects walked — never an array or a JSON value — and every object on the
   * way to a changed leaf is copied, so the caller's payload is not touched.
   */
  protected override formatWriteValues(
    data: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown> {
    super.formatWriteValues(data, meta);
    for (const { segments, toStorage } of meta.nestedFormatters) {
      if (!toStorage) continue;
      for (let depth = segments.length - 1; depth >= 1; depth--) {
        const key = depth === 1 ? segments[0]! : segments.slice(0, depth).join(".");
        if (!Object.hasOwn(data, key)) continue;
        data[key] = withNestedLeaf(data[key], segments, depth, toStorage);
        break;
      }
    }
    return data;
  }

  /**
   * {@link FieldMappingStrategy.applyFromStorageFormatters} plus the
   * formatters of nested document paths, applied in place by walking plain
   * nested objects (never an array or a JSON value).
   */
  protected override applyFromStorageFormatters(
    row: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown> {
    super.applyFromStorageFormatters(row, meta);
    for (const { segments, fromStorage } of meta.nestedFormatters) {
      if (fromStorage) readNestedLeaf(row, segments, fromStorage);
    }
    return row;
  }

  /** Patch keys (top-level or decomposed dotted) to document paths. */
  translatePatchKeys(
    update: Record<string, unknown>,
    meta: TableMetadata,
  ): Record<string, unknown> {
    if (this.renamesPaths(meta)) {
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(update)) {
        result[this.physicalPath(key, meta)] = update[key];
      }
      return this.formatWriteValues(result, meta);
    }
    return this.formatWriteValues(update, meta);
  }
}

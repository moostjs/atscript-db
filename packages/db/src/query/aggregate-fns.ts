import {
  ROW_ORDER_FNS,
  isAggregateExpr,
  isAggregateOfExpr,
  isSelectArithExpr,
  resolveAlias,
  type AggregateExpr,
  type AggregateFn,
} from "@uniqu/core";

import { DbError } from "../db-error";
import { exactKindOf } from "../shared/exact";
import type { TDbFieldMeta } from "../types";

/**
 * The aggregate functions atscript-db knows — uniqu's full `AggregateFn` set.
 * Which of them an adapter renders is its `aggregateFns()` capability.
 */
export type TDbAggregateFn = AggregateFn;

/**
 * The only `$fn` names a `$select` aggregate may use. Any other name is rejected with
 * `INVALID_QUERY` (HTTP 400 through moost-db) before a query reaches an
 * adapter, so no adapter ever renders an unchecked function name into SQL or
 * a pipeline. A known name missing from the adapter's `aggregateFns()` is
 * `AGG_FN_NOT_SUPPORTED`.
 */
export const SUPPORTED_AGGREGATE_FNS: readonly TDbAggregateFn[] = [
  "sum",
  "count",
  "avg",
  "min",
  "max",
  "countDistinct",
  "first",
  "last",
];

/** Whether a `$select` entry is a `first` / `last` aggregate (uniqu's `ROW_ORDER_FNS`). */
export function isFirstLast(item: unknown): item is AggregateExpr & { $fn: "first" | "last" } {
  return isAggregateExpr(item) && (ROW_ORDER_FNS as readonly string[]).includes(item.$fn);
}

/**
 * The functions that return a value OF their source field (`min` / `max` /
 * `first` / `last`), rather than a count or a number — their result takes the
 * field's type.
 */
export const SOURCE_VALUE_FNS: ReadonlySet<string> = new Set(["min", "max", "first", "last"]);

/**
 * What a computed alias — or an inner column of a two-level aggregate —
 * holds: JS numbers, the exact kinds' text (`decimal`,
 * `long`), or booleans. Reads coerce an alias to its kind
 * (`coerceAliasValues`); a `$having` comparand of a `number` alias is a
 * number, one of an exact-kind alias the kind's text (then the adapter's
 * `exactComparand`).
 */
export type TAliasKind = "number" | "decimal" | "long" | "boolean";

/**
 * The {@link TAliasKind} of `fd`'s values: a `number` (timestamps included),
 * a `decimal`, a `long` or a `boolean` field; `undefined` for any other
 * (text, JSON, an encrypted field — its column holds ciphertext).
 */
export function fieldKind(fd: TDbFieldMeta | undefined): TAliasKind | undefined {
  switch (fd?.designType) {
    case "number":
    case "integer": {
      return "number";
    }
    case "decimal":
    case "long":
    case "boolean": {
      return fd.designType;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * The {@link TAliasKind} of one `$select` entry, `kindOf` naming what a
 * source field (or inner column) holds — the one rule for reads and
 * `$having`:
 * - `count`, `countDistinct`, an aggregate over an expression and a
 *   group-level expression → `number`;
 * - `min` / `max` / `first` / `last` → the source's kind;
 * - `sum` → the source's kind when it is exact (`decimal`, `long`), else `number`;
 * - `avg` → `decimal` over a decimal or a long (an average of integers is
 *   fractional), else `number`.
 *
 * `undefined` for an entry that is no computed alias, or a pick of a source
 * of no kind (text).
 */
export function aliasKind(
  item: unknown,
  kindOf: (field: string) => TAliasKind | undefined,
): TAliasKind | undefined {
  if (isAggregateOfExpr(item) || isSelectArithExpr(item)) return "number";
  if (!isAggregateExpr(item)) return undefined;
  if (item.$fn === "count" || item.$fn === "countDistinct") return "number";
  if (typeof item.$field !== "string") return undefined;
  const kind = kindOf(item.$field);
  const exact = exactKindOf(kind);
  switch (item.$fn) {
    case "sum": {
      return exact ?? "number";
    }
    case "avg": {
      return exact ? "decimal" : "number";
    }
    default: {
      return kind;
    }
  }
}

/**
 * The computed `$select` aliases by {@link aliasKind} (entries of no kind are
 * left out) — reads coerce them, `$having` converts their comparands.
 */
export function aliasKinds(
  select: unknown,
  kindOf: (field: string) => TAliasKind | undefined,
): Map<string, TAliasKind> {
  const out = new Map<string, TAliasKind>();
  if (!Array.isArray(select)) return out;
  for (const item of select as unknown[]) {
    const kind = aliasKind(item, kindOf);
    if (kind === undefined) continue;
    out.set(isAggregateExpr(item) ? resolveAlias(item) : (item as { $as: string }).$as, kind);
  }
  return out;
}

/**
 * The field whose values a single-field aggregate's column holds — the
 * source of a {@link SOURCE_VALUE_FNS} entry, or of a `sum` / `avg` over an
 * exact kind (its value is that kind's text) — by `fdOf`; `undefined` for a
 * count, a number's sum or average, a field list or an expression.
 */
export function aliasSourceField(
  item: unknown,
  fdOf: (field: string) => TDbFieldMeta | undefined,
): TDbFieldMeta | undefined {
  if (!isAggregateExpr(item) || typeof item.$field !== "string") return undefined;
  const fd = fdOf(item.$field);
  if (SOURCE_VALUE_FNS.has(item.$fn)) return fd;
  return exactKindOf(fd?.designType) && (item.$fn === "sum" || item.$fn === "avg") ? fd : undefined;
}

/** What a result column holds: `fd` — the field whose values it holds, when it holds one's; `holds` — their kind. */
export interface TColumnSource {
  fd?: TDbFieldMeta;
  holds?: TAliasKind;
}

/**
 * What the columns of a grouped level hold, by name: a computed alias of its
 * `select` by its entry ({@link aliasSourceField}, {@link aliasKind}), any
 * other name what `columnOf` answers for the level's input. An alias shadows
 * an input column of its name.
 */
export function resultColumns(
  select: unknown,
  columnOf: (name: string) => TColumnSource | undefined,
): (name: string) => TColumnSource | undefined {
  const computed = new Map<string, TColumnSource>();
  for (const item of Array.isArray(select) ? (select as unknown[]) : []) {
    if (item === null || typeof item !== "object") continue;
    computed.set(resolveAlias(item as never), {
      fd: aliasSourceField(item, (name) => columnOf(name)?.fd),
      holds: aliasKind(item, (name) => columnOf(name)?.holds),
    });
  }
  return (name) => computed.get(name) ?? columnOf(name);
}

/**
 * The aggregates that are NULL over no (non-null) value — every function but
 * the counts, which are 0. So a view field reading a left-joined table must be
 * optional unless it counts, and a CONDITIONAL one must be optional when no
 * row may match — except `sum`, whose conditional form is rendered as
 * `COALESCE(…, 0)`.
 */
export const NULL_WHEN_EMPTY_AGGREGATE_FNS: ReadonlySet<TDbAggregateFn> = new Set<TDbAggregateFn>([
  "sum",
  "avg",
  "min",
  "max",
  "first",
  "last",
]);

/**
 * The `@db.agg.*` annotation names, one per aggregate function a managed view
 * declares — every query-time function but `first` / `last` (a representative
 * row needs a query's `$rowOrder`).
 */
export const AGG_ANNOTATIONS = SUPPORTED_AGGREGATE_FNS.filter(
  (fn) => !ROW_ORDER_FNS.includes(fn),
).map((fn) => `db.agg.${fn}` as const);

/**
 * `BaseDbAdapter.aggregateFns()` by default: every function except
 * `countDistinct`, `first` and `last`.
 */
export const BASE_AGGREGATE_FNS: ReadonlySet<TDbAggregateFn> = new Set<TDbAggregateFn>([
  "sum",
  "count",
  "avg",
  "min",
  "max",
]);

/**
 * Every aggregate function — what an adapter that renders them all returns
 * from `aggregateFns()`.
 */
export const ALL_AGGREGATE_FNS: ReadonlySet<TDbAggregateFn> = new Set(SUPPORTED_AGGREGATE_FNS);

const SUPPORTED_LIST = `${SUPPORTED_AGGREGATE_FNS.slice(0, -1).join(", ")} or ${SUPPORTED_AGGREGATE_FNS.at(-1)}`;

/**
 * Throws `DbError` `INVALID_QUERY` (uniqu's wording) unless `fn` is in
 * `SUPPORTED_AGGREGATE_FNS` — for adapters to re-assert before rendering.
 */
export function assertAggregateFn(fn: unknown, path = "$select"): asserts fn is TDbAggregateFn {
  if (!(SUPPORTED_AGGREGATE_FNS as readonly unknown[]).includes(fn)) {
    const message = `Unknown aggregate function "${String(fn)}" — use ${SUPPORTED_LIST}`;
    throw new DbError("INVALID_QUERY", [{ path, message }]);
  }
}

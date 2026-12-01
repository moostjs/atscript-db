import { assertAggregateFn } from "@atscript/db/agg";
import type { Document } from "mongodb";

import { notNullExpr } from "./mongo-view-expr";

/**
 * The `$group` accumulator of one aggregate — shared by grouped queries
 * (`agg.ts`) and managed views (`mongo-view-pipeline.ts`), so both count and
 * sum alike.
 *
 * - `count(*)` → `{ $sum: 1 }`; `count(f)` counts values that are neither
 *   null nor missing (SQL `COUNT(f)`);
 * - `sum` / `avg` / `min` / `max` → `$sum` / `$avg` / `$min` / `$max` (all
 *   skip null / missing values);
 * - `countDistinct(f)` → `{ $addToSet: { $ifNull: [f, "$$REMOVE"] } }`, a
 *   SET of the non-null values (`$$REMOVE` adds nothing) the caller turns
 *   into its size with {@link distinctCountExpr}; over a field list
 *   (`countDistinct` only — the caller rejects any other `fn`), the SET of
 *   the rows' value arrays, a row with any null / missing field (or failing
 *   `where`) adding nothing.
 *
 * `where` (a conditional aggregate's row predicate, an aggregation
 * expression) swaps the source for `{ $cond: [where, src, null] }` — the
 * rejected rows contribute a null, which every accumulator skips — and makes
 * the counts `{ $sum: { $cond: [where (and not null), 1, 0] } }`.
 *
 * @param fn - The aggregate function (re-asserted: `INVALID_QUERY` when unknown).
 * @param src - The source operand (`"$path"` or an expression), `"*"` for
 *   `count(*)`, or a list of `"$path"` operands for `countDistinct`.
 * @param where - Row predicate of a conditional aggregate.
 * @param path - Error path of the re-assertion.
 */
export function buildAccumulator(
  fn: unknown,
  src: unknown,
  where?: Document,
  path?: string,
): Document {
  assertAggregateFn(fn, path);
  if (Array.isArray(src)) {
    const counted = [
      ...src.map((field) => notNullExpr(field)),
      ...(where !== undefined ? [where] : []),
    ];
    return { $addToSet: { $cond: [{ $and: counted }, src, "$$REMOVE"] } };
  }
  if (fn === "count") {
    if (src === "*") {
      return { $sum: where !== undefined ? { $cond: [where, 1, 0] } : 1 };
    }
    const counted = where !== undefined ? { $and: [where, notNullExpr(src)] } : notNullExpr(src);
    return { $sum: { $cond: [counted, 1, 0] } };
  }
  const value = where !== undefined ? { $cond: [where, src, null] } : src;
  return fn === "countDistinct"
    ? { $addToSet: { $ifNull: [value, "$$REMOVE"] } }
    : { [`$${fn}`]: value };
}

/**
 * The operand of a `sum` / `avg` of a `decimal` or `long` field, read as a
 * `Decimal128` (since 0.1.207; longs since 0.1.209): exact, where `$sum`
 * over Int64 values overflows to a double and `$avg` of them is a double. A
 * stored `Decimal128` is unchanged, a decimal stored as text by an earlier
 * version is read by its value; a value that is no number (`""`) reads as
 * null, like a missing one, instead of failing the pipeline.
 */
export function asDecimal(src: unknown): Document {
  return { $convert: { input: src, to: "decimal", onError: null, onNull: null } };
}

/**
 * `src` as a double — a `Decimal128` / `Long` (a `number` view column over a
 * decimal / long source, since 0.1.209); null when it is no number.
 */
export function asDoubleOrNull(src: unknown): Document {
  return { $convert: { input: src, to: "double", onError: null, onNull: null } };
}

/** Prefix of the hidden `$group` field counting a sum's non-null values. */
const NON_NULL_PREFIX = "__as_n_";

/**
 * `$sum` of no (non-null) value is 0 in MongoDB, NULL in SQL and the memory
 * adapter: adds a hidden count of `operand`'s values (of the rows `where`
 * matches) to `group` and returns the sum `alias` read as null over none —
 * for a stage after `$group`.
 */
export function nullWhenEmpty(
  group: Document,
  alias: string,
  operand: unknown,
  where?: Document,
): Document {
  const count = `${NON_NULL_PREFIX}${alias}`;
  group[count] = buildAccumulator("count", operand, where);
  return { $cond: [{ $eq: [`$${count}`, 0] }, null, `$${alias}`] };
}

/**
 * The size of a `countDistinct` set (`"$alias"`) — the value the accumulator
 * stands for, projected right after `$group` so later stages (`$having`,
 * `$sort`) see a number.
 */
export function distinctCountExpr(set: string): Document {
  return { $size: set };
}

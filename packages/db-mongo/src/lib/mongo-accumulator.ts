import { isPrimitive, type FilterExpr } from "@atscript/db";
import { assertAggregateFn } from "@atscript/db/agg";
import { Decimal128, type Document } from "mongodb";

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
 * A decimal stored as its text, read as a `Decimal128` — exact, ordered by
 * value — for a `sum` / `avg` / `min` / `max` of it (since 0.1.207: `$sum` /
 * `$avg` skip text, `$min` / `$max` compare it as text). A value that is no
 * decimal text (`""`) reads as null, like a missing one, instead of failing
 * the pipeline.
 */
export function asDecimal(src: unknown): Document {
  return { $convert: { input: src, to: "decimal", onError: null, onNull: null } };
}

/** Operators whose operand is compared with the column's values. */
const COMPARE_OPS = new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin"]);

/** A number or numeric text as a `Decimal128` (an array element-wise); any other value as it is. */
function toDecimal128(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toDecimal128);
  if (typeof value === "number" ? !Number.isFinite(value) : typeof value !== "string") return value;
  try {
    return Decimal128.fromString(String(value).trim());
  } catch {
    return value;
  }
}

/**
 * `filter` (a `$having` or a `$where` over aggregate rows) with the
 * comparands of the `columns` holding `Decimal128`s ({@link asDecimal}'s
 * results) as `Decimal128`s (since 0.1.207): MongoDB compares a
 * `Decimal128` with a double exactly, so `19.99` — the double just below —
 * would never equal the decimal 19.99.
 */
export function decimalComparands(filter: FilterExpr, columns: ReadonlySet<string>): FilterExpr {
  if (columns.size === 0 || !filter || typeof filter !== "object") return filter;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" || key === "$or") {
      out[key] = (value as FilterExpr[]).map((f) => decimalComparands(f, columns));
    } else if (key === "$not") {
      out[key] = decimalComparands(value as FilterExpr, columns);
    } else if (!columns.has(key)) {
      out[key] = value;
    } else if (isPrimitive(value) || Array.isArray(value)) {
      out[key] = toDecimal128(value);
    } else {
      const ops: Record<string, unknown> = {};
      for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
        ops[op] = COMPARE_OPS.has(op) ? toDecimal128(operand) : operand;
      }
      out[key] = ops;
    }
  }
  return out as FilterExpr;
}

/**
 * The size of a `countDistinct` set (`"$alias"`) — the value the accumulator
 * stands for, projected right after `$group` so later stages (`$having`,
 * `$sort`) see a number.
 */
export function distinctCountExpr(set: string): Document {
  return { $size: set };
}

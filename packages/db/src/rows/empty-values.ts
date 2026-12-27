import type { FilterExpr } from "@uniqu/core";

type TNode = Record<string, unknown>;

/** Matches no row. */
const NOTHING: TNode = { $or: [] };

/**
 * `filter` as SQL reads it, for a predicate that knows only yes and no: a
 * comparison with an empty value is neither true nor false, and so is its
 * negation. A row stays out unless the whole filter is true for it.
 */
export function withUnknown(filter: FilterExpr): FilterExpr {
  return when(filter as TNode, true) as FilterExpr;
}

/** A filter for the rows where `node` is true, or where it is false (`is`). */
function when(node: TNode, is: boolean): TNode {
  const parts = Object.entries(node).map(([key, value]): TNode => {
    if (key === "$not") return when(value as TNode, !is);
    if (key === "$and" || key === "$or") {
      const all = (value as TNode[]).map((part) => when(part, is));
      return { [(key === "$and") === is ? "$and" : "$or"]: all };
    }
    const ops = isOps(value)
      ? Object.entries(value).map(([op, operand]) => compare(key, op, operand, is))
      : [compare(key, undefined, value, is)];
    return ops.length === 1 ? ops[0]! : { [is ? "$and" : "$or"]: ops };
  });
  return parts.length === 1 ? parts[0]! : { [is ? "$and" : "$or"]: parts };
}

/** One comparison; without `op` the value itself, as in `{ status: "new" }`. */
function compare(field: string, op: string | undefined, value: unknown, is: boolean): TNode {
  const leaf: TNode = { [field]: op === undefined ? value : { [op]: value } };
  // A test for the empty value itself always has an answer
  if (op === "$exists" || value === null || value === undefined) return is ? leaf : { $not: leaf };
  if ((op === "$in" || op === "$nin") && (value as unknown[]).includes(null)) {
    // `x IN (1, NULL)` is true for 1 and unknown for the rest
    const known = { [field]: { $in: (value as unknown[]).filter((v) => v !== null) } };
    return (op === "$in") === is ? known : NOTHING;
  }
  return { $and: [{ [field]: { $exists: true } }, is ? leaf : { $not: leaf }] };
}

function isOps(value: unknown): value is TNode {
  const proto = value !== null && typeof value === "object" && Object.getPrototypeOf(value);
  return proto === Object.prototype && Object.keys(value as TNode)[0]?.startsWith("$") === true;
}

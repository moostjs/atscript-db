import { DbError, INTEGER_REGEX_OP, type TDbCollation } from "@atscript/db";
import { BSONRegExp } from "mongodb";

/**
 * A table's or view's per-field collation (`@db.column.collate`), keyed by
 * PHYSICAL field path — `undefined` / `'binary'` compare byte-wise. See
 * `TMongoFilterOptions.collation`.
 */
export type TMongoFieldCollation = (field: string) => TDbCollation | undefined;

/** Regex metacharacters (PCRE) escaped in an exact-match pattern. */
const REGEX_SPECIAL = /[\\^$.|?*+()[\]{}]/g;

/** A case-insensitive regex matching exactly `value` (`\z`: `$` would also match before a final newline). */
function exactNocase(value: string): BSONRegExp {
  const escaped = value.replace(REGEX_SPECIAL, "\\$&").replaceAll("\0", "\\x00");
  return new BSONRegExp(`^${escaped}\\z`, "i");
}

/** Operators whose result never depends on a string collation. */
const COLLATION_FREE_OPS = new Set(["$regex", INTEGER_REGEX_OP, "$exists", "$geoWithin", "$size"]);

/** Operators a string on a `'nocase'` field can be compared with, as exact patterns. */
const PATTERN_OPS = new Set(["$eq", "$ne", "$in", "$nin"]);

const isStringOrHasString = (value: unknown): boolean =>
  typeof value === "string" || (Array.isArray(value) && value.some((v) => typeof v === "string"));

/** A comparison `field <op> value`, as a filter visitor receives it. */
export interface TFieldComparison {
  field: string;
  op: string;
  value: unknown;
}

/**
 * The value a comparison is rendered with where no operation-wide collation
 * applies: on a `'nocase'` field each string becomes an exact, case-insensitive
 * pattern; a value no collation matters for stays as it is.
 *
 * A string range on a `'nocase'` field, and any string comparison on a
 * `'unicode'` one, has no such rendering and is refused (HTTP 400):
 * `REL_FILTER_NOT_SUPPORTED` in a filter with `relational` predicates, else
 * `NOT_SUPPORTED`.
 */
export function collatedValue(
  { field, op, value }: TFieldComparison,
  collation: TMongoFieldCollation,
  relational = false,
): unknown {
  const collate = collation(field);
  if (!collate || collate === "binary") return value;
  if (COLLATION_FREE_OPS.has(op) || !isStringOrHasString(value)) return value;
  if (collate === "nocase" && PATTERN_OPS.has(op)) {
    if (typeof value === "string") return exactNocase(value);
    return (value as unknown[]).map((v) => (typeof v === "string" ? exactNocase(v) : v));
  }
  const where = relational
    ? "cannot be combined with relational predicates on MongoDB (a pipeline with $lookup stages cannot apply a per-field collation)"
    : "cannot be compared with a string in a grouped query or on a view on MongoDB (neither can apply a per-field collation)";
  throw new DbError(relational ? "REL_FILTER_NOT_SUPPORTED" : "NOT_SUPPORTED", [
    {
      path: field,
      message: `"${op}" on the ${collate} field "${field}" ${where} — only $eq / $ne / $in / $nin / $regex / $exists on a 'nocase' field and $regex / $exists on a 'unicode' one are supported there`,
    },
  ]);
}

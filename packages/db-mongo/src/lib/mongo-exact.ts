import { DbError, canonicalLong, exactKey, type TExactKind } from "@atscript/db";
import { Decimal128, Long } from "mongodb";

/**
 * MongoDB storage of the exact kinds (since 0.1.209): a `decimal` is a
 * `Decimal128`, a `long` an Int64 (`Long`) — so the server compares, sorts,
 * groups, indexes and aggregates them by value. Reads need no decoding of
 * their own: the core turns either object into its text
 * (`Decimal128.toString()`, an exponent written out).
 */

/** A decimal as `decimal` validates it — stored as written, so its scale survives (`"12.50"`). */
const DECIMAL_TEXT_RE = /^[+-]?\d+(\.\d+)?$/;

/** Whether `value` is a BSON number object — a `Decimal128` or a `Long` (a stored decimal / long). */
export function isBsonNumber(value: unknown): value is Decimal128 | Long {
  if (value === null || typeof value !== "object") return false;
  const type = (value as { _bsontype?: unknown })._bsontype;
  return type === "Decimal128" || type === "Long";
}

function refuse(path: string, message: string): never {
  throw new DbError("INVALID_QUERY", [{ path, message }]);
}

/**
 * `text` as a `Decimal128`: decimal text as written (its scale kept), a
 * lenient numeric form a filter may carry (`" 5 "`, `".5"`, `"1e3"`) by its
 * value. `INVALID_QUERY` (400) for text that is no number, and for a value
 * `Decimal128` cannot hold exactly — more than 34 significant digits, or an
 * exponent beyond its range — instead of the driver's rounding error.
 */
export function toDecimal128(text: string, path: string): Decimal128 {
  const exact = DECIMAL_TEXT_RE.test(text) ? text : exactKey(text);
  if (exact === undefined) {
    refuse(path, `Expected a decimal, got ${JSON.stringify(text)}`);
  }
  try {
    return Decimal128.fromString(exact);
  } catch {
    // (the coefficient keeps its trailing zeros: "12.50" has 4 digits)
    const digits = exact.replace(/^[+-]/, "").replace(".", "").replace(/^0+/, "").length;
    return refuse(
      path,
      `${JSON.stringify(text)} ${digits > 34 ? "has more than 34 significant digits" : "is beyond the exponent range of a Decimal128"} — MongoDB stores a decimal as a Decimal128`,
    );
  }
}

/**
 * `value` as an Int64: a long's text, a safe-integer number or a bigint
 * (`canonicalLong` — never `Long.fromString`, which wraps 2^63 to -2^63 and
 * reads `"1.5"` as 1). `INVALID_QUERY` (400) for one outside the signed
 * 64-bit range.
 */
export function toLong(value: string | number | bigint, path: string): Long {
  const text = canonicalLong(value);
  if (text === undefined) {
    refuse(path, `Expected a 64-bit integer, got ${JSON.stringify(String(value))}`);
  }
  return Long.fromBigInt(BigInt(text));
}

/**
 * The write / filter formatter (`toStorage`) of a scalar `decimal` or `long`
 * field at `path`: text (the core has already written a number out as text,
 * and canonicalized a long) becomes a `Decimal128` / `Long`; any other value
 * — `null`, an operator payload such as `$exists: true`, an already-encoded
 * object — passes through.
 */
export function exactToStorage(kind: TExactKind, path: string): (value: unknown) => unknown {
  return kind === "decimal"
    ? (value) => (typeof value === "string" ? toDecimal128(value, path) : value)
    : (value) =>
        typeof value === "string" || typeof value === "number" || typeof value === "bigint"
          ? toLong(value, path)
          : value;
}

/**
 * A literal compared with an exact-kind value (a `$having` comparand, a view
 * predicate's literal): a number, a bigint or numeric text as a `Decimal128`
 * — MongoDB compares it with a stored `Decimal128` or `Long` (or an
 * aggregate's `Decimal128`) by value, exactly; a double would not equal the
 * decimal `19.99`. Any other value passes through.
 */
export function exactLiteral(value: unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((item) => exactLiteral(item, path));
  if (typeof value === "number") {
    return Number.isFinite(value) ? toDecimal128(String(value), path) : value;
  }
  if (typeof value === "bigint" || typeof value === "string") {
    return toDecimal128(String(value), path);
  }
  return value;
}

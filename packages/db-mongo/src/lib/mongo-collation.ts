import { DbError, isPlainObject, type TDbCollation } from "@atscript/db";
import { BSONRegExp, type Document } from "mongodb";

/**
 * A table's or view's per-field collation (`@db.column.collate`), keyed by
 * PHYSICAL field path — `undefined` / `'binary'` compare byte-wise. See
 * `TMongoFilterOptions.collation`.
 */
export interface TMongoFieldCollation {
  (field: string): TDbCollation | undefined;
  /** The model's path of a physical field, for the errors that name it. */
  logicalPath?(field: string): string;
}

/** How the strings of a filter compare. */
export interface TMongoComparison {
  /** Each field's own collation. */
  collation: TMongoFieldCollation;
  /** The collation the whole operation runs with; `undefined`: none. */
  operation?: TDbCollation;
  /** Compares a range by the exact text where it would be refused (see {@link collatedValue}). */
  exactRanges?: boolean;
}

/** Prefix of the hidden `$group` field with one spelling of a `'nocase'` key (see {@link smallLetters}). */
export const SPELLING_PREFIX = "__as_v_";

interface TLetters {
  upper: string;
  lower: string;
}
let letters: TLetters[] | undefined;

/**
 * The capital letters beyond ASCII and, at the same places, their small letters (the
 * final `ς` of Greek counts as `σ`): Latin, Greek and Cyrillic first, which most
 * texts need, as a short text is searched faster; then all of them.
 */
function capitalLetters(): TLetters[] {
  if (letters) return letters;
  const upTo = (end: number): TLetters => {
    let upper = "ς";
    let lower = "σ";
    for (let code = 0x80; code < end; code++) {
      const letter = String.fromCodePoint(code);
      const small = letter.toLowerCase();
      if (small === letter || !/^\p{Lu}$/u.test(letter) || !/^.$/u.test(small)) continue;
      upper += letter;
      lower += small;
    }
    return { upper, lower };
  };
  return (letters = [upTo(0x530), upTo(0x20000)]);
}

/**
 * The text at `path` in small letters: what a `'nocase'` field groups by, and what
 * `countDistinct` counts. Any other value is as it is, a missing one null.
 * An operation-wide collation would merge the exact keys beside it too, and
 * `$toLower` knows only the letters of ASCII: every other capital that a text
 * holds is replaced on its own, once.
 */
export function smallLetters(path: string): Document {
  const [common, all] = capitalLetters() as [TLetters, TLetters];
  const replaced = ({ upper, lower }: TLetters, otherwise: unknown) => ({
    $let: {
      vars: { at: { $indexOfCP: [upper, "$$this"] } },
      in: {
        $cond: [
          { $gte: ["$$at", 0] },
          {
            $replaceAll: {
              input: "$$value",
              find: "$$this",
              replacement: { $substrCP: [lower, "$$at", 1] },
            },
          },
          otherwise,
        ],
      },
    },
  });
  const found = { $regexFindAll: { input: path, regex: "(?=[\\p{Lu}ς])[^\\x00-\\x7F]" } };
  const text = {
    $reduce: {
      input: { $setUnion: [{ $map: { input: found, in: "$$this.match" } }] },
      initialValue: { $toLower: path },
      in: replaced(common, replaced(all, "$$value")),
    },
  };
  const asciiOnly = { $eq: [{ $strLenBytes: path }, { $strLenCP: path }] };
  return {
    $cond: [
      { $eq: [{ $type: path }, "string"] },
      { $cond: [asciiOnly, { $toLower: path }, text] },
      { $ifNull: [path, null] },
    ],
  };
}

/** Regex metacharacters (PCRE) escaped in an exact-match pattern. */
const REGEX_SPECIAL = /[\\^$.|?*+()[\]{}]/g;

/** Bytes of alternatives joined into one pattern; the server refuses one above about 16 KB. */
const PATTERN_BYTES = 8000;

/**
 * Patterns matching exactly one of `values` (`\z`: `$` would also match before
 * a final newline), whatever the operation's collation — a regex ignores it.
 * Many values share a pattern: the server tries one alternation far faster
 * than as many patterns.
 */
function exactPatterns(values: readonly string[], ignoreCase: boolean): BSONRegExp[] {
  const patterns: BSONRegExp[] = [];
  let joined: string[] = [];
  let bytes = 0;
  const flush = () => {
    if (joined.length === 0) return;
    const body = joined.length === 1 ? joined[0]! : `(?:${joined.join("|")})`;
    patterns.push(new BSONRegExp(`^${body}\\z`, ignoreCase ? "i" : ""));
    joined = [];
    bytes = 0;
  };
  for (const value of new Set(values)) {
    const escaped = value.replace(REGEX_SPECIAL, "\\$&").replaceAll("\0", "\\x00");
    const size = Buffer.byteLength(escaped) + 1;
    if (bytes + size > PATTERN_BYTES) flush();
    joined.push(escaped);
    bytes += size;
  }
  flush();
  return patterns;
}

/** A comparand of an equality, its texts as patterns that match them in any letter case, and nothing else. */
export function anyCase(value: unknown): unknown {
  if (typeof value === "string") return exactPatterns([value], true)[0];
  if (!Array.isArray(value)) return value;
  const texts = value.filter((v) => typeof v === "string");
  return [...exactPatterns(texts, true), ...value.filter((v) => typeof v !== "string")];
}

/** Operators comparing for equality — the ones a pattern can stand for. */
export const EQUALITY_OPS: ReadonlySet<string> = new Set(["$eq", "$ne", "$in", "$nin"]);

/** Operators ordering a string. */
const RANGE_OPS = new Set(["$gt", "$gte", "$lt", "$lte"]);

/** How much a collation ignores: nothing, case, case and accents. */
const LOOSENESS = { binary: 0, nocase: 1, unicode: 2 } as const;

function holdsString(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (Array.isArray(value)) return value.some(holdsString);
  return isPlainObject(value) && Object.values(value).some(holdsString);
}

/** A comparison `field <op> value`, as a filter visitor receives it. */
export interface TFieldComparison {
  field: string;
  op: string;
  value: unknown;
}

/** Whether a comparand of {@link collatedValue} is, or holds, a pattern. */
export function holdsPattern(value: unknown): boolean {
  if (value instanceof BSONRegExp) return true;
  if (Array.isArray(value)) return value.some(holdsPattern);
  return isPlainObject(value) && Object.values(value).some(holdsPattern);
}

/** What a comparison compares with where the field's collation is not the operation's. */
export interface TCollatedValue {
  /** The comparand, its strings as {@link exactPatterns}. */
  value: unknown;
  /**
   * The operation's collation ignores more than the field's: the plain
   * comparison matches too much, and the patterns narrow it.
   */
  narrows: boolean;
}

/**
 * The comparand of a string comparison on a field whose collation differs from
 * the operation's, or `undefined` to compare as usual. A `'nocase'` field
 * compares with case-insensitive patterns, a byte-wise one beside another
 * field's collation with case-sensitive ones.
 *
 * Without the operation's collation a string range on a `'nocase'` field, and
 * any string comparison on a `'unicode'` one, has no such rendering and is
 * refused (HTTP 400): `REL_FILTER_NOT_SUPPORTED` in a filter with `relational`
 * predicates, else `NOT_SUPPORTED`. A range on a field that ignores less than
 * the operation orders by the operation's collation, and one with `exactRanges`
 * by the text itself.
 */
export function collatedValue(
  { field, op, value }: TFieldComparison,
  { collation, operation = "binary", exactRanges = false }: TMongoComparison,
  relational = false,
): TCollatedValue | undefined {
  const isEquality = EQUALITY_OPS.has(op);
  if (!(isEquality || RANGE_OPS.has(op)) || !holdsString(value)) return undefined;
  const collate = collation(field) ?? "binary";
  if (collate === operation) return undefined;
  const narrows = LOOSENESS[collate] < LOOSENESS[operation];
  if ((narrows || exactRanges) && !isEquality) return undefined;
  if (!isEquality || collate === "unicode") {
    throw refusal(collation.logicalPath?.(field) ?? field, op, collate, relational);
  }
  const ignoreCase = collate === "nocase";
  const one = (v: unknown): unknown => {
    if (typeof v === "string") return exactPatterns([v], ignoreCase)[0];
    if (Array.isArray(v)) return v.map(one);
    if (!isPlainObject(v)) return v;
    return Object.fromEntries(Object.entries(v).map(([key, inner]) => [key, one(inner)]));
  };
  if (op === "$eq" || op === "$ne" || !Array.isArray(value)) return { value: one(value), narrows };
  const strings = value.filter((v) => typeof v === "string");
  const others = value.filter((v) => typeof v !== "string").map(one);
  return { value: [...exactPatterns(strings, ignoreCase), ...others], narrows };
}

/** The refusal of a comparison only the operation's collation could make. */
// oxlint-disable-next-line max-params -- internal helper of collatedValue
function refusal(path: string, op: string, collate: TDbCollation, relational: boolean): DbError {
  const where = relational
    ? "cannot be combined with relational predicates on MongoDB (a pipeline with $lookup stages cannot apply a per-field collation)"
    : "cannot be compared with a string in a grouped query or on a view on MongoDB (neither can apply a per-field collation)";
  return new DbError(relational ? "REL_FILTER_NOT_SUPPORTED" : "NOT_SUPPORTED", [
    {
      path,
      message: `"${op}" on the ${collate} field "${path}" ${where} — only $eq / $ne / $in / $nin / $regex / $exists on a 'nocase' field and $regex / $exists on a 'unicode' one are supported there`,
    },
  ]);
}

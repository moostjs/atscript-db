import { isLongText } from "@atscript/typescript/utils";

/**
 * The exact kinds (since 0.1.209): `decimal` and `long` are text in JS — the
 * engine's exact value, never a JS number — and engines compare, sort and
 * aggregate them by value. Browser-safe: no Node built-ins.
 */
export type TExactKind = "decimal" | "long";

/** `designType`'s {@link TExactKind}, or `undefined` for any other type. */
export function exactKindOf(designType: string | undefined): TExactKind | undefined {
  return designType === "decimal" || designType === "long" ? designType : undefined;
}

// ── decimal ─────────────────────────────────────────────────────────────────

/** A number's text in exponent notation: `5e-8`, `1.5e+21`, a `Decimal128`'s `0E-8`. */
const EXPONENT_RE = /^([+-]?)(\d+)(?:\.(\d*))?e([+-]?\d+)$/i;

/**
 * A decimal as read from storage → its decimal string, never in exponent
 * notation (since 0.1.207): a string as it is, a number by `String()` (the
 * shortest text of that double), any other value — a bigint, an engine's
 * decimal object such as MongoDB's `Decimal128` (since 0.1.207) — by its
 * `toString()`; then exponent notation is written out: `5e-8` →
 * `"0.00000005"`, `Decimal128`'s `"0E-8"` → `"0.00000000"` (its scale
 * kept), `"1E+2"` → `"100"`. The digits are never otherwise changed: no
 * trailing zeros are stripped (`"12.50"` stays `"12.50"`).
 */
export function toDecimalString(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "bigint"
        ? String(value)
        : (value as { toString(): string }).toString();
  const match = EXPONENT_RE.exec(text);
  if (!match) {
    return text;
  }
  const [, sign, int, fraction = "", exponent] = match;
  const [whole, part] = splitAtPoint(int!, fraction, Number(exponent));
  const unsigned = (whole.replace(/^0+(?=\d)/, "") || "0") + (part ? `.${part}` : "");
  return sign === "-" ? `-${unsigned}` : unsigned;
}

/**
 * The digits `int` + `fraction` with the decimal point moved by `exponent`,
 * split at it: `[whole, part]` (`"1", "5", 2` → `["150", ""]`; `"5", "", -3`
 * → `["", "005"]`). Zeros are neither added in front nor stripped.
 */
function splitAtPoint(int: string, fraction: string, exponent: number): [string, string] {
  const digits = int + fraction;
  // where the decimal point falls in `digits`
  const point = int.length + exponent;
  if (point <= 0) return ["", "0".repeat(-point) + digits];
  if (point >= digits.length) return [digits + "0".repeat(point - digits.length), ""];
  return [digits.slice(0, point), digits.slice(point)];
}

/** A value's text — an engine object (`Decimal128`, `Long`) by its own `toString()`. */
function textOf(value: unknown): string {
  return typeof value === "object" && value !== null
    ? (value as { toString(): string }).toString()
    : String(value as string | number | bigint | boolean | undefined);
}

// ── long ────────────────────────────────────────────────────────────────────

/**
 * An integer literal with blanks, a `+` and leading zeros tolerated (a
 * filter comparand). No `0*` before the digits: two overlapping runs would
 * backtrack quadratically on a long run of zeros (the zeros are stripped
 * after the match).
 */
const LENIENT_INTEGER_RE = /^\s*([+-]?)(\d+)\s*$/;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * `value` as the canonical text of a signed 64-bit integer — `0` or
 * `-?[1-9]\d*` within [-2^63, 2^63-1] (atscript's `isLongText`) — or
 * `undefined` when it is no such integer: integer text (blanks, a `+` and
 * leading zeros tolerated: `" +007 "` → `"7"`, `"-0"` → `"0"`), a safe-integer
 * number, a bigint, or an engine object whose `toString()` is one (MongoDB's
 * `Long`). A number beyond 2^53 is refused — it is no exact integer anymore.
 * @since 0.1.209
 */
export function canonicalLong(value: unknown): string | undefined {
  switch (typeof value) {
    case "string": {
      if (isLongText(value)) return value;
      const match = LENIENT_INTEGER_RE.exec(value);
      if (!match) return undefined;
      const digits = match[2]!.replace(/^0+(?=\d)/, "");
      const text = match[1] === "-" && digits !== "0" ? `-${digits}` : digits;
      return isLongText(text) ? text : undefined;
    }
    case "number": {
      // `String(-0)` is "0"
      return Number.isSafeInteger(value) ? String(value) : undefined;
    }
    case "bigint": {
      return value >= INT64_MIN && value <= INT64_MAX ? String(value) : undefined;
    }
    case "object": {
      if (value === null) return undefined;
      const text = textOf(value);
      return isLongText(text) ? text : undefined;
    }
    default: {
      return undefined;
    }
  }
}

// ── value identity and order ────────────────────────────────────────────────

/** A canonical exact text (see {@link exactKey}); `-0` is excluded separately. */
const CANONICAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

/** Numeric text: sign, digits with an optional fraction (or a bare `.5` / `5.`), an exponent. */
const NUMERIC_TEXT_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/** The largest exponent {@link exactKey} writes out (MongoDB's `Decimal128` reaches ±6176). */
const MAX_EXPONENT = 6200;

/**
 * The value identity of a decimal or long (since 0.1.209): its text with no
 * `+`, no leading zeros, no trailing fraction zeros, no trailing `.` and no
 * exponent, and `-0` as `"0"` — so two values are equal exactly when their
 * keys are (`"1.0"`, `"1.00"`, `1` and `1n` all key `"1"`). `undefined` for a
 * value that is no number: numeric text (blanks allowed), a finite number, a
 * bigint, or an engine object whose `toString()` is numeric text
 * (`Decimal128`, `Long`). A key is for comparing — what a read returns is the
 * engine's own text.
 */
export function exactKey(value: unknown): string | undefined {
  let text: string;
  switch (typeof value) {
    case "string": {
      text = value.trim();
      break;
    }
    case "number": {
      if (!Number.isFinite(value)) return undefined;
      text = String(value);
      break;
    }
    case "bigint": {
      return String(value);
    }
    case "object": {
      if (value === null) return undefined;
      text = textOf(value).trim();
      break;
    }
    default: {
      return undefined;
    }
  }
  if (CANONICAL_RE.test(text) && text !== "-0") return text;
  const match = NUMERIC_TEXT_RE.exec(text);
  if (!match || (!match[2] && !match[3])) return undefined;
  const [, sign, int = "", fraction = "", exponent] = match;
  const shift = exponent === undefined ? 0 : Number(exponent);
  if (Math.abs(shift) > MAX_EXPONENT) return undefined;
  const split = splitAtPoint(int, fraction, shift);
  const whole = split[0].replace(/^0+/, "") || "0";
  // (trailing zeros by a scan: an unanchored `0+$` backtracks quadratically
  // on a long run of zeros followed by another digit)
  let end = split[1].length;
  while (end > 0 && split[1].charCodeAt(end - 1) === 48 /* 0 */) end--;
  const part = split[1].slice(0, end);
  if (whole === "0" && part === "") return "0";
  const unsigned = part ? `${whole}.${part}` : whole;
  return sign === "-" ? `-${unsigned}` : unsigned;
}

/** Orders two non-negative {@link exactKey}s by value. */
function compareMagnitude(a: string, b: string): number {
  const ap = a.indexOf(".");
  const bp = b.indexOf(".");
  const aWhole = ap < 0 ? a : a.slice(0, ap);
  const bWhole = bp < 0 ? b : b.slice(0, bp);
  if (aWhole.length !== bWhole.length) return aWhole.length < bWhole.length ? -1 : 1;
  if (aWhole !== bWhole) return aWhole < bWhole ? -1 : 1;
  // canonical fractions have no trailing zeros, so their text orders by value
  const aPart = ap < 0 ? "" : a.slice(ap + 1);
  const bPart = bp < 0 ? "" : b.slice(bp + 1);
  return aPart === bPart ? 0 : aPart < bPart ? -1 : 1;
}

/**
 * Orders two decimals or longs by value (since 0.1.209): negative when `a <
 * b`, `0` when equal (`"1.0"` and `"1.00"`), positive when `a > b`; `NaN` when
 * either is no number ({@link exactKey}). Exact at any length — no JS number
 * is involved.
 */
export function compareExact(a: unknown, b: unknown): number {
  const ka = exactKey(a);
  const kb = exactKey(b);
  if (ka === undefined || kb === undefined) return Number.NaN;
  if (ka === kb) return 0;
  const aNegative = ka.charCodeAt(0) === 45; /* - */
  const bNegative = kb.charCodeAt(0) === 45;
  if (aNegative !== bNegative) return aNegative ? -1 : 1;
  return aNegative ? compareMagnitude(kb.slice(1), ka.slice(1)) : compareMagnitude(ka, kb);
}

// ── core read / write steps ─────────────────────────────────────────────────

/**
 * The core's read step of a decimal column (since 0.1.209): a string — the
 * engine's exact text — passes through untouched; an engine number, bigint
 * or decimal object becomes its text ({@link toDecimalString}).
 */
export function readDecimal(value: unknown): unknown {
  return typeof value === "string" || value === null || value === undefined
    ? value
    : toDecimalString(value);
}

/**
 * The core's read step of a long column (since 0.1.209): a string passes
 * through; an engine number, bigint or `Long` becomes its decimal text.
 */
export function readLong(value: unknown): unknown {
  return typeof value === "string" || value === null || value === undefined ? value : textOf(value);
}

/**
 * The core's write / comparand step of a decimal column (since 0.1.209): a
 * number or bigint becomes its decimal text ({@link toDecimalString}); a
 * string is written as given (no canonicalization) and any other value
 * (an operator payload such as `$exists: true`) passes through.
 */
export function writeDecimal(value: unknown): unknown {
  return typeof value === "number" || typeof value === "bigint" ? toDecimalString(value) : value;
}

/**
 * The core's write / comparand step of a long column (since 0.1.209): a
 * string, safe-integer number or bigint becomes its canonical text
 * ({@link canonicalLong}); anything else passes through unchanged.
 */
export function writeLong(value: unknown): unknown {
  const type = typeof value;
  if (type !== "string" && type !== "number" && type !== "bigint") return value;
  return canonicalLong(value) ?? value;
}

/** The core's read / write step of each exact kind ({@link readDecimal}, {@link writeLong}, …). */
export const EXACT_STEPS: Readonly<
  Record<TExactKind, { read: (value: unknown) => unknown; write: (value: unknown) => unknown }>
> = {
  decimal: { read: readDecimal, write: writeDecimal },
  long: { read: readLong, write: writeLong },
};

// ── number ──────────────────────────────────────────────────────────────────

/**
 * A `number` value read as engine text or a bigint — a NUMERIC / DECIMAL
 * column or aggregate (PostgreSQL, MySQL return those as text), an INTEGER
 * read with bigints (SQLite) — as its JS number (since 0.1.209); any other
 * value (a number, `null`, text that is no number) as it is.
 */
export function numericToNumber(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (typeof value !== "string" || value.trim() === "") return value;
  const n = Number(value);
  return Number.isNaN(n) ? value : n;
}

import { describe, expect, it } from "vite-plus/test";

import * as meta from "../meta";
import {
  canonicalLong,
  compareExact,
  exactKey,
  numericToNumber,
  readDecimal,
  readLong,
  toDecimalString,
  writeDecimal,
  writeLong,
} from "../shared/exact";

// The exact-kind helpers (since 0.1.209): `decimal` and `long` stay text in JS
// and are compared by value — never through a JS number.

const MAX = "9223372036854775807"; // 2^63 - 1
const MIN = "-9223372036854775808"; // -2^63

describe("canonicalLong", () => {
  // Why: the int64 bounds are where a hand-written range check breaks.
  it("accepts the int64 bounds and refuses one past them", () => {
    expect(canonicalLong(MAX)).toBe(MAX);
    expect(canonicalLong(MIN)).toBe(MIN);
    expect(canonicalLong("9223372036854775808")).toBeUndefined();
    expect(canonicalLong("-9223372036854775809")).toBeUndefined();
    expect(canonicalLong(2n ** 63n - 1n)).toBe(MAX);
    expect(canonicalLong(-(2n ** 63n))).toBe(MIN);
    expect(canonicalLong(2n ** 63n)).toBeUndefined();
  });

  // Why: filter comparands are lenient — blanks, `+`, leading zeros and `-0` canonicalize.
  it("canonicalizes lenient integer text", () => {
    expect(canonicalLong(" +007 ")).toBe("7");
    expect(canonicalLong("-0")).toBe("0");
    expect(canonicalLong("000")).toBe("0");
    expect(canonicalLong("-0042")).toBe("-42");
  });

  // Why: a JS number beyond 2^53 is already rounded — it is no exact integer anymore.
  it("takes safe-integer numbers only", () => {
    expect(canonicalLong(2 ** 53 - 1)).toBe("9007199254740991");
    expect(canonicalLong(-0)).toBe("0");
    expect(canonicalLong(2 ** 53)).toBeUndefined();
    expect(canonicalLong(1.5)).toBeUndefined();
    expect(canonicalLong(Number.NaN)).toBeUndefined();
  });

  // Why: MongoDB returns a `Long` object for values beyond 2^53 — read through its `toString()`.
  it("reads a Long-like object through its toString()", () => {
    expect(canonicalLong({ toString: () => "9007199254740993" })).toBe("9007199254740993");
    expect(canonicalLong({})).toBeUndefined();
  });

  it("refuses non-integers", () => {
    for (const value of ["1.5", "", " ", "1e3", "0x10", "abc", null, undefined, true]) {
      expect(canonicalLong(value), String(value)).toBeUndefined();
    }
  });

  // Why: every long filter value, `$having` comparand and key part (`/one/<id>`) is
  // request input — a run of zeros must not backtrack quadratically (CPU DoS).
  it("rejects a long run of zeros in linear time", () => {
    const started = performance.now();
    expect(canonicalLong(`${"0".repeat(50_000)}x`)).toBeUndefined();
    expect(canonicalLong(` ${"0".repeat(50_000)}7 `)).toBe("7");
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("exactKey", () => {
  // Why: the value identity behind memory's unique / group / $in — "1.0" and "1.00" are one value.
  it("keys equal values alike", () => {
    for (const value of ["1", "1.0", "1.00", "+1", " 001.000 ", 1, 1n, "1e0", "0.1e1"]) {
      expect(exactKey(value), String(value)).toBe("1");
    }
    for (const value of ["0", "-0", "-0.00", "0E-8", 0, -0]) {
      expect(exactKey(value), String(value)).toBe("0");
    }
    expect(exactKey(".5")).toBe("0.5");
    expect(exactKey("-12.50")).toBe("-12.5");
    expect(exactKey("1E+2")).toBe("100");
    expect(exactKey({ toString: () => "5E-8" })).toBe("0.00000005");
  });

  // Why: decimals over 15 significant digits and longs over 2^53 keep every digit.
  it("keeps every digit", () => {
    expect(exactKey("12345678901234567.890")).toBe("12345678901234567.89");
    expect(exactKey("9007199254740993")).toBe("9007199254740993");
    expect(exactKey(MAX)).toBe(MAX);
  });

  it("refuses values that are no number, and absurd exponents", () => {
    for (const value of ["", "abc", "1.2.3", ".", "-", "1e", Infinity, Number.NaN, null]) {
      expect(exactKey(value), String(value)).toBeUndefined();
    }
    expect(exactKey("1e999999")).toBeUndefined();
  });
});

describe("exactKey on long input", () => {
  // Why: decimal comparands and key parts are request input — a long run of fraction zeros
  // before a last digit must not backtrack quadratically (CPU DoS).
  it("keys a long run of zeros in linear time", () => {
    const started = performance.now();
    // (a trailing zero makes it no canonical text, so the zeros are stripped)
    expect(exactKey(`0.${"0".repeat(50_000)}10`)).toBe(`0.${"0".repeat(50_000)}1`);
    expect(exactKey(`+0.${"0".repeat(50_000)}1`)).toBe(`0.${"0".repeat(50_000)}1`);
    expect(exactKey(`1.${"0".repeat(50_000)}`)).toBe("1");
    expect(exactKey(`1.${"0".repeat(50_000)}x`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("compareExact", () => {
  const sign = (a: unknown, b: unknown) => Math.sign(compareExact(a, b));

  // Why: text order is not value order — "9" < "10" by value, "1.0" = "1.00".
  it("orders by value, not by text", () => {
    expect(sign("9", "10")).toBe(-1);
    expect(sign("10", "9")).toBe(1);
    expect(sign("1.0", "1.00")).toBe(0);
    expect(sign("0.5", "0.55")).toBe(-1);
    expect(sign("0.6", "0.55")).toBe(1);
    expect(sign("-1", "0.5")).toBe(-1);
    expect(sign("-2", "-1.5")).toBe(-1);
    expect(sign("-0", "0")).toBe(0);
  });

  // Why: values beyond what a double holds still compare exactly.
  it("is exact beyond 2^53 and 15 significant digits", () => {
    expect(sign("9007199254740993", "9007199254740992")).toBe(1);
    expect(sign(MIN, MAX)).toBe(-1);
    expect(sign("12345678901234567.89", "12345678901234567.88")).toBe(1);
    expect(sign("0.000000000000000001", "0")).toBe(1);
  });

  it("is NaN when a side is no number", () => {
    expect(compareExact("x", "1")).toBeNaN();
    expect(compareExact(null, "1")).toBeNaN();
  });
});

describe("decimal text (no canonicalization)", () => {
  // Why: Q1 — a decimal reads as the engine wrote it; "12.50" is never rewritten to "12.5".
  it("toDecimalString keeps the digits and only writes an exponent out", () => {
    expect(toDecimalString("12.50")).toBe("12.50");
    expect(toDecimalString("12345678901234567.890")).toBe("12345678901234567.890");
    expect(toDecimalString(1e-7)).toBe("0.0000001");
    expect(toDecimalString(12n)).toBe("12");
    expect(toDecimalString({ toString: () => "0E-8" })).toBe("0.00000000");
  });

  // Why: the core read step passes engine text through untouched and converts engine values.
  it("readDecimal passes text through and converts numbers and engine objects", () => {
    expect(readDecimal("12.50")).toBe("12.50");
    expect(readDecimal("12345678901234567.89")).toBe("12345678901234567.89");
    expect(readDecimal(12.5)).toBe("12.5");
    expect(readDecimal({ toString: () => "1.5E+3" })).toBe("1500");
    expect(readDecimal(null)).toBeNull();
  });

  // Why: the write step converts numbers only — a written string is stored as given.
  it("writeDecimal writes numbers as text and leaves strings and operator payloads alone", () => {
    expect(writeDecimal(0.1)).toBe("0.1");
    expect(writeDecimal(5n)).toBe("5");
    expect(writeDecimal("1.50")).toBe("1.50");
    expect(writeDecimal(true)).toBe(true);
  });
});

describe("long text", () => {
  // Why: drivers hand a BIGINT over as a number, bigint or Long — the read step makes it text.
  it("readLong makes engine values text and passes strings through", () => {
    expect(readLong(42)).toBe("42");
    expect(readLong(2n ** 63n - 1n)).toBe(MAX);
    expect(readLong({ toString: () => MIN })).toBe(MIN);
    expect(readLong("9007199254740993")).toBe("9007199254740993");
    expect(readLong(undefined)).toBeUndefined();
  });

  // Why: comparands arrive as numbers, bigints or lenient text — engines get canonical text.
  it("writeLong canonicalizes comparands and leaves other values alone", () => {
    expect(writeLong(5)).toBe("5");
    expect(writeLong(5n)).toBe("5");
    expect(writeLong(" +05")).toBe("5");
    expect(writeLong(MAX)).toBe(MAX);
    expect(writeLong("1.5")).toBe("1.5");
    expect(writeLong(true)).toBe(true);
  });
});

describe("numericToNumber", () => {
  // Why: a number column read as engine text (NUMERIC / DECIMAL) or a bigint (SQLite) is a number.
  it("converts numeric text and bigints, nothing else", () => {
    expect(numericToNumber("12.50")).toBe(12.5);
    expect(numericToNumber("-3")).toBe(-3);
    expect(numericToNumber(7n)).toBe(7);
    expect(numericToNumber(1.5)).toBe(1.5);
    for (const other of ["", "  ", "NaN", "abc", null, undefined, true]) {
      expect(numericToNumber(other)).toBe(other);
    }
  });
});

describe("@atscript/db/meta", () => {
  // Why: the helpers are browser-safe — a client (UI, OData peer) compares exact values the same way.
  it("exports the browser-safe exact helpers", () => {
    expect(meta.canonicalLong).toBe(canonicalLong);
    expect(meta.compareExact).toBe(compareExact);
    expect(meta.exactKey).toBe(exactKey);
    expect(meta.toDecimalString).toBe(toDecimalString);
  });
});

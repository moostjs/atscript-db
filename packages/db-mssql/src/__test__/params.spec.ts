import { describe, it, expect } from "vite-plus/test";
import { DbError } from "@atscript/db";

import { bindParams, numberPlaceholders, paramBinding, MSSQL_MAX_PARAMS } from "../driver/params";
import type { TMssqlTypes } from "../driver/params";

describe("paramBinding", () => {
  it.each([
    ["null", null, "NVarChar", null],
    ["undefined", undefined, "NVarChar", null],
    ["a short string", "abc", "NVarChar", "abc"],
    ["4000 code units", "x".repeat(4000), "NVarChar", "x".repeat(4000)],
    ["4001 code units", "x".repeat(4001), "NVarCharMax", "x".repeat(4001)],
    ["an int32", 2_147_483_647, "Int", 2_147_483_647],
    ["the lowest int32", -2_147_483_648, "Int", -2_147_483_648],
    ["past int32", 2_147_483_648, "BigInt", 2_147_483_648],
    ["a safe integer", Number.MAX_SAFE_INTEGER, "BigInt", Number.MAX_SAFE_INTEGER],
    ["an unsafe whole number", 1e20, "Float", 1e20],
    ["a fraction", 1.5, "Float", 1.5],
    ["-0", -0, "Int", -0],
    ["a bigint", 9_007_199_254_740_993n, "BigInt", 9_007_199_254_740_993n],
    ["the largest int64", 2n ** 63n - 1n, "BigInt", 2n ** 63n - 1n],
    ["a bigint past int64", 2n ** 63n, "NVarChar", "9223372036854775808"],
    ["true", true, "Bit", true],
    ["false", false, "Bit", false],
    ["an object", { a: 1 }, "NVarChar", '{"a":1}'],
    ["an array", [1, "x"], "NVarChar", '[1,"x"]'],
  ])("%s", (_name, value, type, sent) => {
    expect(paramBinding(value)).toEqual({ type, value: sent });
  });

  it("a Date is DATETIME2(3), never the legacy datetime", () => {
    const d = new Date(0);
    expect(paramBinding(d)).toEqual({ type: "DateTime2", value: d });
  });

  it("bytes are VARBINARY(MAX); a Uint8Array becomes a Buffer over the same memory", () => {
    const buf = Buffer.from([1, 2]);
    expect(paramBinding(buf)).toEqual({ type: "VarBinaryMax", value: buf });
    const u8 = new Uint8Array([0, 7, 8, 9]).subarray(1, 3);
    const bound = paramBinding(u8);
    expect(bound.type).toBe("VarBinaryMax");
    expect(Buffer.isBuffer(bound.value)).toBe(true);
    expect([...(bound.value as Buffer)]).toEqual([7, 8]);
  });

  it("long JSON is NVARCHAR(MAX)", () => {
    expect(paramBinding({ s: "x".repeat(4000) }).type).toBe("NVarCharMax");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "refuses %s before sending (INVALID_QUERY)",
    (value) => {
      let error: unknown;
      try {
        paramBinding(value);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(DbError);
      expect((error as DbError).code).toBe("INVALID_QUERY");
    },
  );
});

describe("bindParams", () => {
  const types: TMssqlTypes = {
    MAX: 65535,
    NVarChar: (length) => `NVarChar(${length})`,
    VarBinary: (length) => `VarBinary(${length})`,
    DateTime2: (scale) => `DateTime2(${scale})`,
    Int: "Int",
    BigInt: "BigInt",
    Float: "Float",
    Bit: "Bit",
  };

  it("binds @p1… with the node-mssql type of each value", () => {
    const inputs: unknown[][] = [];
    const request = { input: (...args: unknown[]) => inputs.push(args) };
    bindParams(request, types, ["a", "x".repeat(5000), 7, 2 ** 40, 0.5, true, null, new Date(1)]);
    expect(inputs.map(([name, type]) => [name, type])).toEqual([
      ["p1", "NVarChar(4000)"],
      ["p2", "NVarChar(65535)"],
      ["p3", "Int"],
      ["p4", "BigInt"],
      ["p5", "Float"],
      ["p6", "Bit"],
      ["p7", "NVarChar(4000)"],
      ["p8", "DateTime2(3)"],
    ]);
    expect(inputs[6]![2]).toBeNull();
  });
});

describe("numberPlaceholders", () => {
  it("numbers ? as @p1, @p2, …", () => {
    expect(numberPlaceholders(`SELECT * FROM "t" WHERE "a" = ? AND "b" IN (?, ?)`, [1, 2, 3])).toBe(
      `SELECT * FROM "t" WHERE "a" = @p1 AND "b" IN (@p2, @p3)`,
    );
  });

  it("leaves a ? inside N'…', '…', a quoted identifier or a comment alone", () => {
    expect(
      numberPlaceholders(`SELECT N'it''s ? not' AS "a?b", '?' AS "c" -- ?\n, /* ? */ ? AS "d"`, [
        "x",
      ]),
    ).toBe(`SELECT N'it''s ? not' AS "a?b", '?' AS "c" -- ?\n, /* ? */ @p1 AS "d"`);
  });

  it("a statement without placeholders is unchanged", () => {
    expect(numberPlaceholders("SELECT 1", [])).toBe("SELECT 1");
  });

  it("throws when the placeholders and the params differ in number", () => {
    expect(() => numberPlaceholders("SELECT ?", [])).toThrow("1 placeholder(s) but 0 param(s)");
    expect(() => numberPlaceholders("SELECT 1", [1])).toThrow("0 placeholder(s) but 1 param(s)");
    expect(() => numberPlaceholders("SELECT ?, ?", [1])).toThrow("2 placeholder(s) but 1 param(s)");
  });

  it("the cap leaves sp_executesql its own two of SQL Server's 2,100 parameters", () => {
    expect(MSSQL_MAX_PARAMS).toBe(2098);
  });
});

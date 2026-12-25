import { describe, it, expect } from "vite-plus/test";

import { canonicalTypeText, liveTypeText, modelDefault } from "../sync/live-type";
import type { TLiveTypeRow } from "../sync/live-type";

/** A `sys.columns` / `sys.types` row. */
function row(type: string, opts: Partial<TLiveTypeRow> = {}): TLiveTypeRow {
  return {
    type,
    baseType: type,
    udt: false,
    clr: false,
    maxLength: 0,
    precision: 0,
    scale: 0,
    ...opts,
  };
}

describe("liveTypeText", () => {
  it.each<[string, TLiveTypeRow, string]>([
    ["nvarchar(255)", row("nvarchar", { maxLength: 510 }), "NVARCHAR(255)"],
    ["nvarchar(max)", row("nvarchar", { maxLength: -1 }), "NVARCHAR(MAX)"],
    ["nchar(36)", row("nchar", { maxLength: 72 }), "NCHAR(36)"],
    ["varchar(10)", row("varchar", { maxLength: 10 }), "VARCHAR(10)"],
    ["varchar(max)", row("varchar", { maxLength: -1 }), "VARCHAR(MAX)"],
    ["char(3)", row("char", { maxLength: 3 }), "CHAR(3)"],
    ["varbinary(max)", row("varbinary", { maxLength: -1 }), "VARBINARY(MAX)"],
    ["binary(16)", row("binary", { maxLength: 16 }), "BINARY(16)"],
    ["decimal(10,2)", row("decimal", { precision: 10, scale: 2 }), "DECIMAL(10,2)"],
    ["numeric(18,4)", row("numeric", { precision: 18, scale: 4 }), "NUMERIC(18,4)"],
    ["datetime2(7)", row("datetime2", { scale: 7 }), "DATETIME2(7)"],
    ["datetimeoffset(3)", row("datetimeoffset", { scale: 3 }), "DATETIMEOFFSET(3)"],
    ["time(0)", row("time", { scale: 0 }), "TIME(0)"],
    ["float", row("float", { precision: 53, maxLength: 8 }), "FLOAT"],
    ["real", row("real", { precision: 24, maxLength: 4 }), "REAL"],
    ["bigint", row("bigint"), "BIGINT"],
    ["bit", row("bit"), "BIT"],
    ["geography (a CLR type)", row("geography", { udt: true, clr: true }), "GEOGRAPHY"],
    [
      "an alias type: its base type, sized",
      row("phone", { baseType: "nvarchar", udt: true, maxLength: 40 }),
      "NVARCHAR(20)",
    ],
  ])("%s", (_label, input, expected) => {
    expect(liveTypeText(input)).toBe(expected);
  });
});

describe("canonicalTypeText", () => {
  it.each([
    ["nvarchar(100)", "NVARCHAR(100)"],
    ["DECIMAL(18, 4)", "DECIMAL(18,4)"],
    ["dec(9,2)", "DECIMAL(9,2)"],
    ["FLOAT(53)", "FLOAT"],
    ["float(24)", "REAL"],
    ["float(10)", "REAL"],
    ["FLOAT(30)", "FLOAT"],
    ["integer", "INT"],
    ["double precision", "FLOAT"],
    ["money", "MONEY"],
    [" varchar(max) ", "VARCHAR(MAX)"],
    // the size the server gives a type written without one
    ["DATETIME2", "DATETIME2(7)"],
    ["datetimeoffset", "DATETIMEOFFSET(7)"],
    ["TIME", "TIME(7)"],
    ["DECIMAL", "DECIMAL(18,0)"],
    ["numeric", "NUMERIC(18,0)"],
    ["dec", "DECIMAL(18,0)"],
    ["DECIMAL(5)", "DECIMAL(5,0)"],
    ["FLOAT", "FLOAT"],
    ["VARCHAR", "VARCHAR(1)"],
    ["NVARCHAR", "NVARCHAR(1)"],
    ["CHAR", "CHAR(1)"],
    ["NCHAR", "NCHAR(1)"],
    ["BINARY", "BINARY(1)"],
    ["VARBINARY", "VARBINARY(1)"],
    ["DATETIME2(3)", "DATETIME2(3)"],
    ["DATE", "DATE"],
  ])("%s → %s", (input, expected) => {
    expect(canonicalTypeText(input)).toBe(expected);
  });
});

describe("modelDefault", () => {
  it.each<[string, string, string | undefined]>([
    ["a string", "(N'active')", "active"],
    ["quotes and 4-byte characters", "(N'it''s ü 😀')", "it's ü 😀"],
    ["an empty string", "(N'')", ""],
    ["a BIT", "((1))", "1"],
    ["a negative number", "((-5))", "-5"],
    ["a fraction", "((1.5))", "1.5"],
    ["an exponent", "((1.0000000000000000e+021))", "1.0000000000000000e+021"],
    ["a scaled decimal", "((12.50))", "12.50"],
    ["a tiny decimal", "((-0.000000000000000001))", "-0.000000000000000001"],
    ["a long (trailing dot)", "((9007199254740993.))", "9007199254740993"],
    ["JSON text", `(N'{"a":1,"b":[true,null]}')`, `{"a":1,"b":[true,null]}`],
    ["now", "(datediff_big(millisecond,'19700101',sysutcdatetime()))", "fn:now"],
    ["uuid", "(lower(CONVERT([nchar](36),newid())))", "fn:uuid"],
    ["a string with parentheses", "(N'(a)')", "(a)"],
    ["another expression stays as it is", "(getdate())", "getdate()"],
  ])("%s", (_label, definition, expected) => {
    expect(modelDefault(definition, false)).toBe(expected);
  });

  it("is fn:increment for an IDENTITY column and undefined without a constraint", () => {
    expect(modelDefault(null, true)).toBe("fn:increment");
    expect(modelDefault(null, false)).toBeUndefined();
  });
});

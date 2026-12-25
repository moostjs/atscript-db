import { describe, it, expect } from "vite-plus/test";

import { conversionGuardSql, convertExpr, isLossyConversion } from "../sync/conversion";

describe("convertExpr", () => {
  it("writes a float as its round-trip text, else all its digits", () => {
    expect(convertExpr(`"x"`, "FLOAT", "NVARCHAR(MAX)")).toBe(
      `CASE WHEN CAST(FORMAT("x", 'R', 'en-US') AS FLOAT) = "x" THEN FORMAT("x", 'R', 'en-US') ELSE FORMAT("x", 'G17', 'en-US') END`,
    );
    expect(convertExpr(`"x"`, "REAL", "NVARCHAR(40)")).toBe(
      `CASE WHEN CAST(FORMAT("x", 'R', 'en-US') AS REAL) = "x" THEN FORMAT("x", 'R', 'en-US') ELSE FORMAT("x", 'G9', 'en-US') END`,
    );
  });

  it("leaves every other conversion to the server", () => {
    expect(convertExpr(`"x"`, "INT", "NVARCHAR(MAX)")).toBe(`"x"`);
    expect(convertExpr(`"x"`, "FLOAT", "DECIMAL(10,2)")).toBe(`"x"`);
    expect(isLossyConversion("NVARCHAR(MAX)", "FLOAT")).toBe(false);
  });
});

describe("conversionGuardSql", () => {
  it("refuses a fraction going to an integer type", () => {
    expect(conversionGuardSql(`"t"`, "qty", "FLOAT", "INT")).toBe(
      `IF EXISTS (SELECT 1 FROM "t" WHERE "qty" <> ROUND("qty", 0, 1)) THROW 50000, N'Column "qty" holds a value with a fraction, which INT would cut. Round the values first, or keep a fractional type.', 1`,
    );
    for (const from of ["REAL", "DECIMAL(10,2)", "NUMERIC(8,3)", "MONEY"]) {
      expect(conversionGuardSql(`"t"`, "c", from, "BIGINT")).toContain(`ROUND("c", 0, 1)`);
    }
  });

  it("refuses a number other than 0 and 1 going to BIT, from a number or a numeric text", () => {
    expect(conversionGuardSql(`"t"`, "n", "FLOAT", "BIT")).toContain(`WHERE "n" NOT IN (0, 1)`);
    expect(conversionGuardSql(`"t"`, "n", "INT", "BIT")).toContain(`WHERE "n" NOT IN (0, 1)`);
    expect(conversionGuardSql(`"t"`, "n", "NVARCHAR(MAX)", "BIT")).toContain(
      `WHERE TRY_CONVERT(FLOAT, "n") NOT IN (0, 1)`,
    );
  });

  it("guards nothing the server keeps or refuses by itself", () => {
    for (const [from, to] of [
      ["DECIMAL(10,0)", "INT"],
      ["INT", "BIGINT"],
      ["BIGINT", "SMALLINT"],
      ["FLOAT", "DECIMAL(10,2)"],
      ["NVARCHAR(MAX)", "INT"],
      ["FLOAT", "NVARCHAR(MAX)"],
      ["BIT", "INT"],
    ]) {
      expect(conversionGuardSql(`"t"`, "c", from!, to!)).toBeUndefined();
    }
  });
});

import { describe, it, expect } from "vite-plus/test";

import { buildWhere, decimalOperandPlaceholder } from "../filter-builder";

const where = (filter: Record<string, unknown>) =>
  buildWhere(filter as never, { placeholder: decimalOperandPlaceholder(new Set(["price"])) });

describe("buildWhere", () => {
  it("renders T-SQL with positional placeholders", () => {
    expect(buildWhere({ a: 1, b: { $ne: null }, c: { $in: ["x", "y"] } } as never)).toEqual({
      sql: '"a" = ? AND "b" IS NOT NULL AND "c" IN (?, ?)',
      params: [1, "x", "y"],
    });
  });

  it("$regex goes through the dialect", () => {
    expect(buildWhere({ name: { $regex: "/^Al/i" } } as never)).toEqual({
      sql: `LOWER("name") LIKE LOWER(?) ESCAPE '\\'`,
      params: ["Al%"],
    });
  });
});

describe("decimalOperandPlaceholder", () => {
  it("a decimal comparand is cast at its own scale, so the column's scale does not round it", () => {
    expect(where({ price: { $gt: "1.005" } })).toEqual({
      sql: '"price" > CAST(? AS DECIMAL(38, 3))',
      params: ["1.005"],
    });
    expect(where({ price: "12.50" }).sql).toBe('"price" = CAST(? AS DECIMAL(38, 1))');
    expect(where({ price: 5 }).sql).toBe('"price" = CAST(? AS DECIMAL(38, 0))');
    expect(where({ price: "-0.0001" }).sql).toBe('"price" = CAST(? AS DECIMAL(38, 4))');
  });

  it("the scale is capped at what 38 digits leave after the integer digits", () => {
    expect(where({ price: `${"9".repeat(30)}.${"1".repeat(20)}` }).sql).toBe(
      '"price" = CAST(? AS DECIMAL(38, 8))',
    );
    expect(where({ price: "9".repeat(38) }).sql).toBe('"price" = CAST(? AS DECIMAL(38, 0))');
  });

  it("past 38 integer digits the comparand is a FLOAT", () => {
    expect(where({ price: { $lt: "1".repeat(39) } }).sql).toBe('"price" < CAST(? AS FLOAT)');
  });

  it("each $in item is cast; a list past 200 values is OPENJSON, uncast", () => {
    expect(where({ price: { $in: ["1.5", "2.25"] } })).toEqual({
      sql: '"price" IN (CAST(? AS DECIMAL(38, 1)), CAST(? AS DECIMAL(38, 2)))',
      params: ["1.5", "2.25"],
    });
    const many = Array.from({ length: 201 }, (_, i) => `${i}.5`);
    expect(where({ price: { $in: many } }).sql).toBe('"price" IN (SELECT value FROM OPENJSON(?))');
  });

  it("other columns, and operands that are no number, stay ?", () => {
    expect(where({ qty: 2, price: { $ne: "n/a" } })).toEqual({
      sql: '"qty" = ? AND "price" != ?',
      params: [2, "n/a"],
    });
    expect(where({ price: null }).sql).toBe('"price" IS NULL');
  });
});

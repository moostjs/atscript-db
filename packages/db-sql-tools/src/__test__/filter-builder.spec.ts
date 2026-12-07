import { describe, it, expect } from "vite-plus/test";

import { sqlStringLiteral } from "../common";
import { createFilterVisitor, buildWhere } from "../filter-builder";
import { EMPTY_AND, EMPTY_OR, integerSearchArms, searchRankOrder } from "../dialect";
import type { SqlDialect } from "../dialect";

const mockDialect: SqlDialect = {
  quoteIdentifier: (name) => `[${name}]`,
  quoteTable: (name) => `[${name}]`,
  unlimitedLimit: "-1",
  stringLiteral: sqlStringLiteral,
  toValue: (v) => {
    if (v === undefined) {
      return null;
    }
    if (v === null) {
      return null;
    }
    if (typeof v === "object") {
      return JSON.stringify(v);
    }
    if (typeof v === "boolean") {
      return v ? 1 : 0;
    }
    return v;
  },
  toParam: (v) => (typeof v === "boolean" ? (v ? 1 : 0) : v),
  regex: (col, v) => ({ sql: `${col} LIKE ?`, params: [String(v)] }),
  createViewPrefix: "CREATE VIEW",
};

describe("createFilterVisitor", () => {
  const visitor = createFilterVisitor(mockDialect);

  describe("comparison", () => {
    it("handles $eq with a value", () => {
      const result = visitor.comparison("name", "$eq", "Alice");
      expect(result).toEqual({ sql: "[name] = ?", params: ["Alice"] });
    });

    it("rejects $geoWithin with GEO_NOT_SUPPORTED (geo is MongoDB-only in v1)", () => {
      expect(() =>
        visitor.comparison(
          "geo",
          "$geoWithin" as never,
          {
            center: [0, 0],
            radius: 10,
          } as never,
        ),
      ).toThrow(expect.objectContaining({ code: "GEO_NOT_SUPPORTED" }));
    });

    it("handles $eq with null", () => {
      const result = visitor.comparison("name", "$eq", null);
      expect(result).toEqual({ sql: "[name] IS NULL", params: [] });
    });

    it("handles $ne with a value", () => {
      const result = visitor.comparison("name", "$ne", "Bob");
      expect(result).toEqual({ sql: "[name] != ?", params: ["Bob"] });
    });

    it("handles $ne with null", () => {
      const result = visitor.comparison("name", "$ne", null);
      expect(result).toEqual({ sql: "[name] IS NOT NULL", params: [] });
    });

    it("handles $gt", () => {
      const result = visitor.comparison("age", "$gt", 18);
      expect(result).toEqual({ sql: "[age] > ?", params: [18] });
    });

    it("handles $gte", () => {
      const result = visitor.comparison("age", "$gte", 21);
      expect(result).toEqual({ sql: "[age] >= ?", params: [21] });
    });

    it("handles $lt", () => {
      const result = visitor.comparison("score", "$lt", 100);
      expect(result).toEqual({ sql: "[score] < ?", params: [100] });
    });

    it("handles $lte", () => {
      const result = visitor.comparison("score", "$lte", 50);
      expect(result).toEqual({ sql: "[score] <= ?", params: [50] });
    });

    it("handles $in with values", () => {
      const result = visitor.comparison("status", "$in", ["active", "pending"]);
      expect(result).toEqual({ sql: "[status] IN (?, ?)", params: ["active", "pending"] });
    });

    it("handles $in with empty array", () => {
      const result = visitor.comparison("status", "$in", []);
      expect(result).toBe(EMPTY_OR);
    });

    it("handles $nin with values", () => {
      const result = visitor.comparison("status", "$nin", ["deleted", "archived"]);
      expect(result).toEqual({ sql: "[status] NOT IN (?, ?)", params: ["deleted", "archived"] });
    });

    it("handles $nin with empty array", () => {
      const result = visitor.comparison("status", "$nin", []);
      expect(result).toBe(EMPTY_AND);
    });

    it("handles $exists true", () => {
      const result = visitor.comparison("email", "$exists", true);
      expect(result).toEqual({ sql: "[email] IS NOT NULL", params: [] });
    });

    it("handles $exists false", () => {
      const result = visitor.comparison("email", "$exists", false);
      expect(result).toEqual({ sql: "[email] IS NULL", params: [] });
    });

    it("renders $integerRegex over the dialect's integer text", () => {
      const dialect: SqlDialect = { ...mockDialect, integerText: (c) => `TXT(${c})` };
      const result = createFilterVisitor(dialect).comparison("n", "$integerRegex" as never, "^29");
      expect(result).toEqual({ sql: "TXT([n]) LIKE ?", params: ["^29"] });
    });

    it("falls back to CAST(... AS TEXT) when the dialect has no integerText", () => {
      const result = visitor.comparison("n", "$integerRegex" as never, "29");
      expect(result).toEqual({ sql: "CAST([n] AS TEXT) LIKE ?", params: ["29"] });
    });

    it("handles $regex by delegating to dialect", () => {
      const result = visitor.comparison("name", "$regex", "^A.*");
      expect(result).toEqual({ sql: "[name] LIKE ?", params: ["^A.*"] });
    });

    it("handles boolean values via toParam", () => {
      const result = visitor.comparison("active", "$eq", true);
      expect(result).toEqual({ sql: "[active] = ?", params: [1] });
    });

    it("throws for unsupported operator", () => {
      expect(() => visitor.comparison("x", "$weird" as any, 1)).toThrow(
        "Unsupported filter operator: $weird",
      );
    });
  });

  describe("and", () => {
    it("returns EMPTY_AND for empty children", () => {
      expect(visitor.and([])).toBe(EMPTY_AND);
    });

    it("joins children with AND", () => {
      const result = visitor.and([
        { sql: "[a] = ?", params: [1] },
        { sql: "[b] > ?", params: [2] },
      ]);
      expect(result).toEqual({ sql: "[a] = ? AND [b] > ?", params: [1, 2] });
    });
  });

  describe("or", () => {
    it("returns EMPTY_OR for empty children", () => {
      expect(visitor.or([])).toBe(EMPTY_OR);
    });

    it("joins children with OR and wraps in parens", () => {
      const result = visitor.or([
        { sql: "[x] = ?", params: [10] },
        { sql: "[y] = ?", params: [20] },
      ]);
      expect(result).toEqual({ sql: "([x] = ? OR [y] = ?)", params: [10, 20] });
    });
  });

  describe("not", () => {
    it("wraps child with NOT", () => {
      const result = visitor.not({ sql: "[z] = ?", params: [0] });
      expect(result).toEqual({ sql: "NOT ([z] = ?)", params: [0] });
    });
  });
});

describe("buildWhere", () => {
  it("returns EMPTY_AND for null filter", () => {
    expect(buildWhere(mockDialect, null as any)).toEqual(EMPTY_AND);
  });

  it("returns EMPTY_AND for undefined filter", () => {
    expect(buildWhere(mockDialect, undefined as any)).toEqual(EMPTY_AND);
  });

  it("returns EMPTY_AND for empty object filter", () => {
    expect(buildWhere(mockDialect, {})).toEqual(EMPTY_AND);
  });

  it("builds a simple equality filter", () => {
    const result = buildWhere(mockDialect, { name: "Alice" });
    expect(result.sql).toBe("[name] = ?");
    expect(result.params).toEqual(["Alice"]);
  });

  it("builds a filter with $and", () => {
    const result = buildWhere(mockDialect, {
      $and: [{ age: { $gt: 18 } }, { status: "active" }],
    });
    expect(result.sql).toContain("AND");
    expect(result.params.length).toBeGreaterThan(0);
  });

  it("builds a filter with $or", () => {
    const result = buildWhere(mockDialect, {
      $or: [{ status: "active" }, { role: "admin" }],
    });
    expect(result.sql).toContain("OR");
  });
});

// ── Finding 34: mixed comparison + logical nodes (uniqu ≥ 0.1.8 implicit AND) ──
// Pre-0.1.8 `walkFilter` returned the LAST member of a node, so a `transformFilter`
// overlay that spread a scope field next to a URL-produced `$or` silently dropped
// the scope predicate. Pin the implicit-AND contract in key insertion order.
describe("buildWhere — mixed comparison + logical nodes", () => {
  it("keeps sibling predicates when fields are mixed with $or (uniqu ≥ 0.1.8 implicit AND)", () => {
    const result = buildWhere(mockDialect, {
      id: 101,
      nextRefreshAt: { $lte: 5 },
      $or: [{ a: 1 }, { b: 2 }],
    } as any);
    expect(result.sql).toBe("[id] = ? AND [nextRefreshAt] <= ? AND ([a] = ? OR [b] = ?)");
    expect(result.params).toEqual([101, 5, 1, 2]);
  });

  it("flattens an $and sibling next to a field (no parentheses around AND children)", () => {
    const result = buildWhere(mockDialect, { id: 101, $and: [{ x: 1 }, { y: 2 }] } as any);
    expect(result.sql).toBe("[id] = ? AND [x] = ? AND [y] = ?");
    expect(result.params).toEqual([101, 1, 2]);
  });

  it("keeps a $not sibling in key order", () => {
    const result = buildWhere(mockDialect, { $not: { s: 1 }, id: 101 } as any);
    expect(result.sql).toBe("NOT ([s] = ?) AND [id] = ?");
    expect(result.params).toEqual([1, 101]);
  });

  it("a field with two operators contributes one comparison per operator, ANDed with the $or", () => {
    const result = buildWhere(mockDialect, {
      nextRefreshAt: { $gte: 1, $lte: 5 },
      $or: [{ a: 1 }, { b: 2 }],
    } as any);
    expect(result.sql).toBe(
      "[nextRefreshAt] >= ? AND [nextRefreshAt] <= ? AND ([a] = ? OR [b] = ?)",
    );
    expect(result.params).toEqual([1, 5, 1, 2]);
  });
});

/** A `placeholder` hook that casts integer operands on `n`. */
function cast(field: string, value: unknown): string {
  return field === "n" && Number.isInteger(value) ? "CAST(? AS BIGINT)" : "?";
}

describe("buildWhere — placeholder option", () => {
  // Why: one hook renders every comparison operand of a field, the params stay one per operand.
  it("renders each comparison operand's placeholder through the hook", () => {
    const result = buildWhere(
      mockDialect,
      {
        n: { $gte: 1, $lte: 9007199254740991, $ne: 2.5 },
        m: { $in: [3, 4] },
        $or: [{ n: { $in: [5, 6.5] } }, { n: { $nin: [7] } }],
      } as any,
      { placeholder: cast },
    );
    expect(result.sql).toBe(
      "[n] >= CAST(? AS BIGINT) AND [n] <= CAST(? AS BIGINT) AND [n] != ? AND [m] IN (?, ?)" +
        " AND ([n] IN (CAST(? AS BIGINT), ?) OR [n] NOT IN (CAST(? AS BIGINT)))",
    );
    expect(result.params).toEqual([1, 9007199254740991, 2.5, 3, 4, 5, 6.5, 7]);
  });

  it("keeps IS NULL for a null operand", () => {
    expect(buildWhere(mockDialect, { n: null } as any, { placeholder: cast }).sql).toBe(
      "[n] IS NULL",
    );
  });
});

/** A member column qualified by `t.`. */
function col(name: string): string {
  return `t.[${name}]`;
}

/** A `placeholder` hook that casts the `code` member's bounds. */
function castCode(field: string): string {
  return field === "code" ? "CAST(? AS BIGINT)" : "?";
}

describe("integerSearchArms / searchRankOrder", () => {
  const members = [
    { name: "code", sort: "asc" as const, integer: true, prefix: { min: 10000, max: 39999 } },
    { name: "ref", sort: "asc" as const, integer: true },
  ];

  // Why: an exact member keeps its `= ?` arm; a prefix member gets one BETWEEN per range.
  it("an exact member is one equality, a prefix member a BETWEEN per range", () => {
    expect(integerSearchArms(members, "180", col)).toEqual([
      { sql: "t.[code] BETWEEN ? AND ?", params: [18000, 18099] },
      { sql: "t.[ref] = ?", params: [180] },
    ]);
    // the filter visitor's `placeholder` hook renders each bound, per member
    expect(integerSearchArms(members, "180", col, castCode)).toEqual([
      { sql: "t.[code] BETWEEN CAST(? AS BIGINT) AND CAST(? AS BIGINT)", params: [18000, 18099] },
      { sql: "t.[ref] = ?", params: [180] },
    ]);
  });

  it("a term that gives no range adds no arm", () => {
    expect(integerSearchArms(members, "-180", col)).toEqual([
      { sql: "t.[ref] = ?", params: [-180] },
    ]);
    expect(integerSearchArms(members, "abc", col)).toEqual([]);
  });

  // Why: rows any integer arm matched rank first, before the text rank — prefix ranges included.
  it("the rank puts the integer arms first, next to a text rank only", () => {
    const arms = integerSearchArms(members, "180", (name) => `[${name}]`);
    const textRank = { sql: "score(?) DESC", params: ["180"] };
    expect(
      searchRankOrder(mockDialect, { integerArms: arms, textRank, pkColumns: ["id"] }),
    ).toEqual({
      sql: "CASE WHEN [code] BETWEEN ? AND ? OR [ref] = ? THEN 0 ELSE 1 END, score(?) DESC, [id] ASC",
      params: [18000, 18099, 180, "180"],
    });
    expect(searchRankOrder(mockDialect, { integerArms: arms, pkColumns: ["id"] })).toEqual({
      sql: "[id] ASC",
      params: [],
    });
  });
});

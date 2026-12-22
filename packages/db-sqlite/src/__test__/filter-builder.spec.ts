import { describe, it, expect } from "vite-plus/test";

import { buildWhere } from "../filter-builder";

describe("buildWhere", () => {
  // ── Empty / trivial ────────────────────────────────────────────────────

  it("should return 1=1 for empty filter", () => {
    expect(buildWhere({})).toEqual({ sql: "1=1", params: [] });
  });

  it("should return 1=1 for null/undefined filter", () => {
    expect(buildWhere(null as any)).toEqual({ sql: "1=1", params: [] });
  });

  // ── Equality ───────────────────────────────────────────────────────────

  it("should handle simple equality", () => {
    const { sql, params } = buildWhere({ name: "John" });
    expect(sql).toBe('"name" = ?');
    expect(params).toEqual(["John"]);
  });

  it("should handle multiple equalities with AND", () => {
    const { sql, params } = buildWhere({ name: "John", age: 30 });
    expect(sql).toBe('"name" = ? AND "age" = ?');
    expect(params).toEqual(["John", 30]);
  });

  it("should handle null equality", () => {
    const { sql, params } = buildWhere({ name: null });
    expect(sql).toBe('"name" IS NULL');
    expect(params).toEqual([]);
  });

  // ── Comparison operators ───────────────────────────────────────────────

  it("should handle $gt", () => {
    const { sql, params } = buildWhere({ age: { $gt: 18 } });
    expect(sql).toBe('"age" > ?');
    expect(params).toEqual([18]);
  });

  it("should handle $gte", () => {
    const { sql, params } = buildWhere({ age: { $gte: 18 } });
    expect(sql).toBe('"age" >= ?');
    expect(params).toEqual([18]);
  });

  it("should handle $lt", () => {
    const { sql, params } = buildWhere({ age: { $lt: 65 } });
    expect(sql).toBe('"age" < ?');
    expect(params).toEqual([65]);
  });

  it("should handle $lte", () => {
    const { sql, params } = buildWhere({ age: { $lte: 65 } });
    expect(sql).toBe('"age" <= ?');
    expect(params).toEqual([65]);
  });

  it("should handle $ne", () => {
    const { sql, params } = buildWhere({ status: { $ne: "banned" } });
    expect(sql).toBe('"status" != ?');
    expect(params).toEqual(["banned"]);
  });

  it("should handle $ne with null", () => {
    const { sql, params } = buildWhere({ status: { $ne: null } });
    expect(sql).toBe('"status" IS NOT NULL');
    expect(params).toEqual([]);
  });

  it("should handle multiple operators on same field", () => {
    const { sql, params } = buildWhere({ age: { $gte: 18, $lt: 65 } });
    expect(sql).toBe('"age" >= ? AND "age" < ?');
    expect(params).toEqual([18, 65]);
  });

  // ── Set operators ──────────────────────────────────────────────────────

  it("should handle $in", () => {
    const { sql, params } = buildWhere({ status: { $in: ["active", "pending"] } });
    expect(sql).toBe('"status" IN (?, ?)');
    expect(params).toEqual(["active", "pending"]);
  });

  it("should handle $in with empty array", () => {
    const { sql, params } = buildWhere({ status: { $in: [] } });
    expect(sql).toBe("0=1");
    expect(params).toEqual([]);
  });

  it("should handle $nin", () => {
    const { sql, params } = buildWhere({ status: { $nin: ["banned", "deleted"] } });
    expect(sql).toBe('"status" NOT IN (?, ?)');
    expect(params).toEqual(["banned", "deleted"]);
  });

  it("should handle $nin with empty array", () => {
    const { sql, params } = buildWhere({ status: { $nin: [] } });
    expect(sql).toBe("1=1");
    expect(params).toEqual([]);
  });

  // ── Existence ──────────────────────────────────────────────────────────

  it("should handle $exists: true", () => {
    const { sql, params } = buildWhere({ email: { $exists: true } });
    expect(sql).toBe('"email" IS NOT NULL');
    expect(params).toEqual([]);
  });

  it("should handle $exists: false", () => {
    const { sql, params } = buildWhere({ email: { $exists: false } });
    expect(sql).toBe('"email" IS NULL');
    expect(params).toEqual([]);
  });

  // ── Regex / LIKE ───────────────────────────────────────────────────────

  it("should convert $regex prefix to LIKE", () => {
    const { sql, params } = buildWhere({ name: { $regex: "^John" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["John%"]);
  });

  it("should convert $regex suffix to LIKE", () => {
    const { sql, params } = buildWhere({ name: { $regex: "son$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["%son"]);
  });

  it("should convert $regex exact to LIKE", () => {
    const { sql, params } = buildWhere({ name: { $regex: "^John$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["John"]);
  });

  it("should convert $regex contains to LIKE", () => {
    const { sql, params } = buildWhere({ name: { $regex: "oh" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["%oh%"]);
  });

  it("should parse /pattern/flags format and extract raw pattern", () => {
    const { sql, params } = buildWhere({ name: { $regex: "/^Ali/" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["Ali%"]);
  });

  it("should add COLLATE NOCASE for /pattern/i flag", () => {
    const { sql, params } = buildWhere({ name: { $regex: "/^Ali/i" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\' COLLATE NOCASE`);
    expect(params).toEqual(["Ali%"]);
  });

  it("should handle RegExp objects with flags", () => {
    const { sql, params } = buildWhere({ name: { $regex: /^Ali/i } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\' COLLATE NOCASE`);
    expect(params).toEqual(["Ali%"]);
  });

  it("should preserve escaped dot as a literal (\\. → .)", () => {
    const { sql, params } = buildWhere({ email: { $regex: "/@demo\\.test$/i" } });
    expect(sql).toBe(`"email" LIKE ? ESCAPE '\\' COLLATE NOCASE`);
    expect(params).toEqual(["%@demo.test"]);
  });

  it("should escape literal underscore from regex source as \\_", () => {
    // `_` is not a regex metachar, so escapeRegex doesn't add a backslash.
    // The translator must still escape it for SQL LIKE so it doesn't act as
    // a wildcard.
    const { sql, params } = buildWhere({ name: { $regex: "^a_b$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual([`a\\_b`]);
  });

  it("should escape literal percent from regex source as \\%", () => {
    const { sql, params } = buildWhere({ name: { $regex: "^50%$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual([`50\\%`]);
  });

  it("should preserve escaped backslash (\\\\ → \\\\ in LIKE pattern)", () => {
    // Regex source `^a\\b$` matches literal "a\b". The SQL LIKE pattern with
    // ESCAPE '\' encodes a literal backslash as `\\`.
    const { sql, params } = buildWhere({ name: { $regex: "^a\\\\b$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual([`a\\\\b`]);
  });

  it("should translate .* to %", () => {
    const { sql, params } = buildWhere({ name: { $regex: "^J.*n$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["J%n"]);
  });

  it("should treat trailing $ as anchor only when unescaped", () => {
    // `\$` is a literal dollar at end of string.
    const { sql, params } = buildWhere({ name: { $regex: "price\\$" } });
    expect(sql).toBe(`"name" LIKE ? ESCAPE '\\'`);
    expect(params).toEqual(["%price$%"]);
  });

  it("should throw on unsupported escape \\d", () => {
    expect(() => buildWhere({ name: { $regex: "^\\d+$" } })).toThrow(/unsupported regex escape/i);
  });

  it("a pattern it cannot match is INVALID_QUERY", () => {
    for (const $regex of ["(", "Ali|Bob", "[AB]", "\\d", "a\\"]) {
      expect(() => buildWhere({ name: { $regex } })).toThrow(
        expect.objectContaining({ code: "INVALID_QUERY" }),
      );
    }
  });

  it("should throw on character class", () => {
    expect(() => buildWhere({ name: { $regex: "^[abc]$" } })).toThrow(/unsupported regex feature/i);
  });

  it("should throw on alternation", () => {
    expect(() => buildWhere({ name: { $regex: "^(a|b)$" } })).toThrow(/unsupported regex feature/i);
  });

  it("should throw on non-.* quantifier", () => {
    expect(() => buildWhere({ name: { $regex: "^a+$" } })).toThrow(/unsupported regex feature/i);
  });

  it("should throw on trailing backslash", () => {
    expect(() => buildWhere({ name: { $regex: "abc\\" } })).toThrow(/trailing backslash/i);
  });

  // ── Logical operators ──────────────────────────────────────────────────

  it("should handle $and", () => {
    const { sql, params } = buildWhere({
      $and: [{ name: "John" }, { age: { $gt: 18 } }],
    });
    expect(sql).toBe('"name" = ? AND "age" > ?');
    expect(params).toEqual(["John", 18]);
  });

  it("should handle $or", () => {
    const { sql, params } = buildWhere({
      $or: [{ status: "active" }, { role: "admin" }],
    });
    expect(sql).toBe('("status" = ? OR "role" = ?)');
    expect(params).toEqual(["active", "admin"]);
  });

  it("should handle $not", () => {
    const { sql, params } = buildWhere({
      $not: { status: "banned" },
    });
    expect(sql).toBe('NOT ("status" = ?)');
    expect(params).toEqual(["banned"]);
  });

  it("should handle nested logical operators", () => {
    const { sql, params } = buildWhere({
      $or: [{ $and: [{ name: "John" }, { age: { $gt: 18 } }] }, { status: "admin" }],
    });
    expect(sql).toBe('("name" = ? AND "age" > ? OR "status" = ?)');
    expect(params).toEqual(["John", 18, "admin"]);
  });

  // ── Edge cases ─────────────────────────────────────────────────────────

  it("should throw on unsupported operator", () => {
    expect(() => buildWhere({ field: { $unknown: 1 } })).toThrow(
      "Unsupported filter operator: $unknown",
    );
  });

  it("should escape identifier with double quotes", () => {
    const { sql } = buildWhere({ 'my"field': "value" });
    expect(sql).toBe('"my""field" = ?');
  });
});

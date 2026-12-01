/* eslint-disable unicorn/consistent-function-scoping */
import { describe, it, expect } from "vite-plus/test";

import {
  sqlStringLiteral,
  toSqlValue,
  refActionToSql,
  defaultValueForType,
  defaultValueToSqlLiteral,
  longParam,
  queryNodeToSql,
} from "../common";
import type { AtscriptQueryFieldRef } from "@atscript/db";

describe("sqlStringLiteral", () => {
  it("wraps a plain string in single quotes", () => {
    expect(sqlStringLiteral("hello")).toBe("'hello'");
  });

  it("escapes single quotes by doubling them", () => {
    expect(sqlStringLiteral("it's")).toBe("'it''s'");
  });

  it("handles multiple single quotes", () => {
    expect(sqlStringLiteral("a'b'c")).toBe("'a''b''c'");
  });

  it("handles empty string", () => {
    expect(sqlStringLiteral("")).toBe("''");
  });
});

describe("toSqlValue", () => {
  it("converts undefined to null", () => {
    expect(toSqlValue(undefined)).toBeNull();
  });

  it("converts null to null", () => {
    expect(toSqlValue(null)).toBeNull();
  });

  it("converts objects to JSON strings", () => {
    expect(toSqlValue({ a: 1 })).toBe('{"a":1}');
  });

  it("converts arrays to JSON strings", () => {
    expect(toSqlValue([1, 2, 3])).toBe("[1,2,3]");
  });

  it("converts true to 1", () => {
    expect(toSqlValue(true)).toBe(1);
  });

  it("converts false to 0", () => {
    expect(toSqlValue(false)).toBe(0);
  });

  it("passes numbers through", () => {
    expect(toSqlValue(42)).toBe(42);
  });

  it("passes strings through", () => {
    expect(toSqlValue("hello")).toBe("hello");
  });
});

describe("refActionToSql", () => {
  it("maps cascade", () => {
    expect(refActionToSql("cascade")).toBe("CASCADE");
  });

  it("maps restrict", () => {
    expect(refActionToSql("restrict")).toBe("RESTRICT");
  });

  it("maps setNull", () => {
    expect(refActionToSql("setNull")).toBe("SET NULL");
  });

  it("maps setDefault", () => {
    expect(refActionToSql("setDefault")).toBe("SET DEFAULT");
  });

  it("defaults to NO ACTION for unknown values", () => {
    expect(refActionToSql("noAction" as any)).toBe("NO ACTION");
    expect(refActionToSql("unknown" as any)).toBe("NO ACTION");
  });
});

describe("defaultValueForType", () => {
  it("returns 0 for number", () => {
    expect(defaultValueForType("number")).toBe("0");
  });

  it("returns 0 for integer", () => {
    expect(defaultValueForType("integer")).toBe("0");
  });

  it("returns 0 for boolean", () => {
    expect(defaultValueForType("boolean")).toBe("0");
  });

  it("returns '' for string", () => {
    expect(defaultValueForType("string")).toBe("''");
  });

  it("returns '' for unknown types", () => {
    expect(defaultValueForType("date")).toBe("''");
  });
});

describe("defaultValueToSqlLiteral — exact kinds (since 0.1.209)", () => {
  // Why: a JS number rounds a decimal past its 15th digit and a long past 2^53 — the DDL
  // literal is the validated text, verbatim (an unquoted numeric literal).
  it("writes decimal and long defaults verbatim", () => {
    expect(defaultValueToSqlLiteral("decimal", "12345678901234567.890")).toBe(
      "12345678901234567.890",
    );
    expect(defaultValueToSqlLiteral("decimal", "12.50")).toBe("12.50");
    expect(defaultValueToSqlLiteral("decimal", "+1.5")).toBe("1.5");
    expect(defaultValueToSqlLiteral("decimal", "-0.10")).toBe("-0.10");
    expect(defaultValueToSqlLiteral("long", "9223372036854775807")).toBe("9223372036854775807");
    expect(defaultValueToSqlLiteral("long", "-9223372036854775808")).toBe("-9223372036854775808");
  });

  // Why: the literal is emitted unquoted — anything that is no plain number must never reach SQL.
  it("never emits text that is no plain number", () => {
    expect(defaultValueToSqlLiteral("decimal", "1; DROP TABLE t")).toBe("0");
    expect(defaultValueToSqlLiteral("decimal", "1e3")).toBe("0");
    expect(defaultValueToSqlLiteral("long", "1.5")).toBe("0");
    expect(defaultValueToSqlLiteral("long", "9223372036854775808")).toBe("0");
  });

  it("a long column's type default is 0", () => {
    expect(defaultValueForType("long")).toBe("0");
  });
});

describe("longParam (since 0.1.209)", () => {
  // Why: a long is bound as a bigint at ±2^63 — but `BigInt("")` is a silent 0n and
  // `BigInt("1.5")` throws: only canonical int64 text is converted.
  it("longParam converts canonical int64 text only", () => {
    expect(longParam("9223372036854775807")).toBe(2n ** 63n - 1n);
    expect(longParam("-9223372036854775808")).toBe(-(2n ** 63n));
    expect(longParam("0")).toBe(0n);
    for (const other of [
      "",
      " 5",
      "+5",
      "007",
      "1.5",
      "9223372036854775808",
      "abc",
      5,
      true,
      null,
    ]) {
      expect(longParam(other)).toBe(other);
    }
  });
});

describe("queryNodeToSql", () => {
  const resolveFieldRef = (ref: AtscriptQueryFieldRef) => `[${(ref as any).table}].[${ref.field}]`;

  it("renders a simple $eq comparison", () => {
    const node = { left: { table: "t", field: "id" }, op: "$eq", right: 5 };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("[t].[id] = 5");
  });

  it("renders string values with the dialect's literal when given", () => {
    const node = {
      left: { table: "t", field: "code" },
      op: "$in",
      right: [String.raw`a\b`, "c"],
    } as any;
    const mysqlLiteral = (v: string) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
    expect(queryNodeToSql({ $not: node } as any, resolveFieldRef, mysqlLiteral)).toBe(
      String.raw`NOT ([t].[code] IN ('a\\b', 'c'))`,
    );
    expect(queryNodeToSql(node, resolveFieldRef)).toBe(String.raw`[t].[code] IN ('a\b', 'c')`);
  });

  it("renders a string comparison with quote escaping", () => {
    const node = { left: { table: "t", field: "name" }, op: "$eq", right: "O'Brien" };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("[t].[name] = 'O''Brien'");
  });

  it("renders IS NULL for null right value", () => {
    const node = { left: { table: "t", field: "col" }, op: "$eq", right: null };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("[t].[col] IS NULL");
  });

  it("renders IS NOT NULL for $ne with null right value", () => {
    const node = { left: { table: "t", field: "col" }, op: "$ne", right: null };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("[t].[col] IS NOT NULL");
  });

  it("renders field-to-field comparison", () => {
    const node = {
      left: { table: "a", field: "id" },
      op: "$eq",
      right: { table: "b", field: "a_id" },
    };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("[a].[id] = [b].[a_id]");
  });

  it("renders $and", () => {
    const node = {
      $and: [
        { left: { table: "t", field: "x" }, op: "$gt", right: 1 },
        { left: { table: "t", field: "y" }, op: "$lt", right: 10 },
      ],
    };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("[t].[x] > 1 AND [t].[y] < 10");
  });

  it("renders $or", () => {
    const node = {
      $or: [
        { left: { table: "t", field: "a" }, op: "$eq", right: 1 },
        { left: { table: "t", field: "b" }, op: "$eq", right: 2 },
      ],
    };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("([t].[a] = 1 OR [t].[b] = 2)");
  });

  it("renders $not", () => {
    const node = {
      $not: { left: { table: "t", field: "active" }, op: "$eq", right: 0 },
    };
    expect(queryNodeToSql(node, resolveFieldRef)).toBe("NOT ([t].[active] = 0)");
  });

  // Since 0.1.136 an operator the renderer doesn't know fails loudly instead
  // of silently rendering `=`.
  it("throws on unknown operators", () => {
    const node = { left: { table: "t", field: "x" }, op: "$unknown", right: 42 };
    expect(() => queryNodeToSql(node, resolveFieldRef)).toThrow(
      'Operator "$unknown" is not supported in view predicates',
    );
  });
});

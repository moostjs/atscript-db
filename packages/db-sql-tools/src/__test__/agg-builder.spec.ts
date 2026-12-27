import { describe, it, expect } from "vite-plus/test";

import { sqlStringLiteral } from "../common";
import { buildAggregateSelect, buildAggregateCount } from "../agg";
import type { SqlDialect, TSqlFragment } from "../dialect";
import { UniquSelect } from "@atscript/db";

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

const emptyWhere: TSqlFragment = { sql: "1=1", params: [] };

function makeSelect(
  items: Array<string | { $fn: string; $field: string; $as?: string }>,
): UniquSelect {
  return new UniquSelect(items as any);
}

describe("buildAggregateSelect", () => {
  // WHY: it rendered `SELECT *`: every column of the table, whatever was asked.
  it("refuses a query that selects nothing", () => {
    for (const $select of [undefined, makeSelect([])]) {
      expect(() =>
        buildAggregateSelect(mockDialect, "orders", emptyWhere, { $groupBy: ["status"], $select }),
      ).toThrow("An aggregate selects at least one field or function");
    }
  });

  it("builds a simple groupBy with one SUM", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["currency"],
      $select: makeSelect(["currency", { $fn: "sum", $field: "amount", $as: "total" }]),
    });
    expect(result.sql).toBe(
      "SELECT [currency], SUM([amount]) AS [total] FROM [orders] WHERE 1=1 GROUP BY [currency]",
    );
    expect(result.params).toEqual([]);
  });

  it("builds multiple aggregates (sum, count, avg, min, max)", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect([
        "status",
        { $fn: "sum", $field: "amount", $as: "total" },
        { $fn: "count", $field: "*", $as: "cnt" },
        { $fn: "avg", $field: "amount", $as: "avg_amount" },
        { $fn: "min", $field: "amount", $as: "min_amount" },
        { $fn: "max", $field: "amount", $as: "max_amount" },
      ]),
    });
    expect(result.sql).toBe(
      "SELECT [status], SUM([amount]) AS [total], COUNT(*) AS [cnt], AVG([amount]) AS [avg_amount], MIN([amount]) AS [min_amount], MAX([amount]) AS [max_amount] FROM [orders] WHERE 1=1 GROUP BY [status]",
    );
  });

  it("handles count(*) vs count(field)", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect([
        "status",
        { $fn: "count", $field: "*", $as: "total_count" },
        { $fn: "count", $field: "email", $as: "email_count" },
      ]),
    });
    expect(result.sql).toContain("COUNT(*) AS [total_count]");
    expect(result.sql).toContain("COUNT([email]) AS [email_count]");
  });

  it("includes WHERE filter, sort, limit, and skip", () => {
    const where: TSqlFragment = { sql: "[active] = ?", params: [1] };
    const result = buildAggregateSelect(mockDialect, "orders", where, {
      $groupBy: ["currency"],
      $select: makeSelect(["currency", { $fn: "sum", $field: "amount", $as: "total" }]),
      $sort: { total: -1 } as any,
      $limit: 10,
      $skip: 20,
    });
    expect(result.sql).toBe(
      "SELECT [currency], SUM([amount]) AS [total] FROM [orders] WHERE [active] = ? GROUP BY [currency] ORDER BY [total] DESC LIMIT ? OFFSET ?",
    );
    expect(result.params).toEqual([1, 10, 20]);
  });

  it("includes HAVING clause — an aggregate alias renders its expression", () => {
    // PostgreSQL rejects `HAVING "total" > $1` (SELECT aliases are not visible
    // in HAVING); the expression form is valid on every dialect.
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["currency"],
      $select: makeSelect(["currency", { $fn: "sum", $field: "amount", $as: "total" }]),
      $having: { total: { $gt: 100 } },
    });
    expect(result.sql).toBe(
      "SELECT [currency], SUM([amount]) AS [total] FROM [orders] WHERE 1=1 GROUP BY [currency] HAVING SUM([amount]) > ?",
    );
    expect(result.params).toEqual([100]);
  });

  it("HAVING on a grouped column keeps rendering the column", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["currency"],
      $select: makeSelect(["currency", { $fn: "sum", $field: "amount", $as: "total" }]),
      $having: { currency: "EUR" },
    });
    expect(result.sql).toBe(
      "SELECT [currency], SUM([amount]) AS [total] FROM [orders] WHERE 1=1 GROUP BY [currency] HAVING [currency] = ?",
    );
    expect(result.params).toEqual(["EUR"]);
  });

  it("HAVING mixes alias expressions and grouped columns inside $or", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["currency"],
      $select: makeSelect([
        "currency",
        { $fn: "sum", $field: "amount", $as: "total" },
        { $fn: "count", $field: "*", $as: "cnt" },
      ]),
      $having: { $or: [{ total: { $gt: 100 } }, { currency: "EUR" }, { cnt: { $gte: 3 } }] },
    });
    expect(result.sql).toBe(
      "SELECT [currency], SUM([amount]) AS [total], COUNT(*) AS [cnt] FROM [orders] WHERE 1=1 GROUP BY [currency] HAVING (SUM([amount]) > ? OR [currency] = ? OR COUNT(*) >= ?)",
    );
    expect(result.params).toEqual([100, "EUR", 3]);
  });

  it("HAVING on a count() alias renders COUNT(*) / COUNT([field])", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect([
        "status",
        { $fn: "count", $field: "*", $as: "cnt" },
        { $fn: "count", $field: "email", $as: "with_email" },
      ]),
      $having: { cnt: { $gt: 1 }, with_email: { $gte: 1 } },
    });
    expect(result.sql).toBe(
      "SELECT [status], COUNT(*) AS [cnt], COUNT([email]) AS [with_email] FROM [orders] WHERE 1=1 GROUP BY [status] HAVING COUNT(*) > ? AND COUNT([email]) >= ?",
    );
    expect(result.params).toEqual([1, 1]);
  });

  it("HAVING resolves the implicit fn_field alias", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect(["status", { $fn: "sum", $field: "amount" }]),
      $having: { sum_amount: { $gt: 10 } },
    });
    expect(result.sql).toContain("HAVING SUM([amount]) > ?");
    expect(result.params).toEqual([10]);
  });

  it("handles multiple groupBy fields", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status", "currency"],
      $select: makeSelect(["status", "currency", { $fn: "count", $field: "*", $as: "cnt" }]),
    });
    expect(result.sql).toContain("GROUP BY [status], [currency]");
    expect(result.sql).toContain("[status], [currency], COUNT(*) AS [cnt]");
  });

  it("uses unlimitedLimit when skip is set but limit is not", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect(["status", { $fn: "count", $field: "*", $as: "cnt" }]),
      $skip: 5,
    });
    expect(result.sql).toContain("LIMIT -1 OFFSET ?");
    expect(result.params).toEqual([5]);
  });

  it("generates auto-alias when $as is absent", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect(["status", { $fn: "sum", $field: "amount" }]),
    });
    expect(result.sql).toContain("SUM([amount]) AS [sum_amount]");
  });

  it("renders countDistinct as COUNT(DISTINCT col); HAVING inlines it, ORDER BY keeps the alias", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect(["status", { $fn: "countDistinct", $field: "customer", $as: "buyers" }]),
      $having: { buyers: { $gt: 2 } } as any,
      $sort: { buyers: -1 },
    });
    expect(result.sql).toBe(
      "SELECT [status], COUNT(DISTINCT [customer]) AS [buyers] FROM [orders] WHERE 1=1 GROUP BY [status] HAVING COUNT(DISTINCT [customer]) > ? ORDER BY [buyers] DESC",
    );
    expect(result.params).toEqual([2]);
    const count = buildAggregateCount(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status"],
      $select: makeSelect([{ $fn: "countDistinct", $field: "customer", $as: "buyers" }]),
      $having: { buyers: { $gt: 2 } } as any,
    });
    expect(count.sql).toContain("HAVING COUNT(DISTINCT [customer]) > ?");
  });

  it("the default countDistinct alias is countDistinct_<field>", () => {
    const result = buildAggregateSelect(mockDialect, "orders", emptyWhere, {
      $groupBy: [],
      $select: makeSelect([{ $fn: "countDistinct", $field: "customer" }]),
    });
    expect(result.sql).toBe(
      "SELECT COUNT(DISTINCT [customer]) AS [countDistinct_customer] FROM [orders] WHERE 1=1",
    );
  });

  it.each(["sleep", "constructor"])(
    "throws INVALID_QUERY on an unknown $fn %s instead of rendering it (select and $having)",
    (fn) => {
      const controls = {
        $groupBy: ["status"],
        $select: makeSelect(["status", { $fn: fn, $field: "amount", $as: "x" }]),
      };
      const expected = {
        code: "INVALID_QUERY",
        errors: [expect.objectContaining({ path: "$select" })],
      };
      expect(() => buildAggregateSelect(mockDialect, "orders", emptyWhere, controls)).toThrow(
        expect.objectContaining(expected),
      );
      const having = { ...controls, $having: { x: { $gt: 1 } } as any };
      expect(() => buildAggregateCount(mockDialect, "orders", emptyWhere, having)).toThrow(
        expect.objectContaining(expected),
      );
    },
  );
});

describe("buildAggregateCount", () => {
  it("builds a group count query", () => {
    const result = buildAggregateCount(mockDialect, "orders", emptyWhere, {
      $groupBy: ["currency"],
    });
    expect(result.sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT 1 FROM [orders] WHERE 1=1 GROUP BY [currency]) AS [_groups]",
    );
    expect(result.params).toEqual([]);
  });

  it("passes through WHERE params", () => {
    const where: TSqlFragment = { sql: "[active] = ?", params: [1] };
    const result = buildAggregateCount(mockDialect, "orders", where, {
      $groupBy: ["currency"],
    });
    expect(result.sql).toContain("WHERE [active] = ?");
    expect(result.params).toEqual([1]);
  });

  it("handles multiple groupBy fields", () => {
    const result = buildAggregateCount(mockDialect, "orders", emptyWhere, {
      $groupBy: ["status", "currency"],
    });
    expect(result.sql).toContain("GROUP BY [status], [currency]");
  });

  it("counts the one group when $groupBy is empty, whatever the rows", () => {
    const result = buildAggregateCount(mockDialect, "orders", emptyWhere, {});
    expect(result.sql).toBe("SELECT 1 AS [count]");
    expect(result.params).toEqual([]);
  });

  it("ends the table-less count with SqlDialect.dummyFrom", () => {
    const hanaLike: SqlDialect = { ...mockDialect, dummyFrom: " FROM DUMMY" };
    expect(buildAggregateCount(hanaLike, "orders", emptyWhere, {}).sql).toBe(
      "SELECT 1 AS [count] FROM DUMMY",
    );
    // a count that reads the table is unchanged
    const grouped = { $groupBy: ["currency"] };
    expect(buildAggregateCount(hanaLike, "orders", emptyWhere, grouped).sql).toBe(
      buildAggregateCount(mockDialect, "orders", emptyWhere, grouped).sql,
    );
  });

  // `$count` + `$having` = the number of groups that survive HAVING — the
  // same predicate the row query renders (alias → aggregate expression).
  it("$having on an alias renders the aggregate expression inside the subquery, params in order", () => {
    const where: TSqlFragment = { sql: "[active] = ?", params: [1] };
    const result = buildAggregateCount(mockDialect, "orders", where, {
      $groupBy: ["currency"],
      $select: makeSelect(["currency", { $fn: "sum", $field: "amount", $as: "total" }]),
      $having: { total: { $gt: 100 } },
    });
    expect(result.sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT 1 FROM [orders] WHERE [active] = ? GROUP BY [currency] HAVING SUM([amount]) > ?) AS [_groups]",
    );
    expect(result.params).toEqual([1, 100]);
  });

  it("$having on a grouped key renders the column", () => {
    const result = buildAggregateCount(mockDialect, "orders", emptyWhere, {
      $groupBy: ["currency"],
      $select: makeSelect(["currency", { $fn: "sum", $field: "amount", $as: "total" }]),
      $having: { currency: "USD", total: { $gt: 100 } },
    });
    expect(result.sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT 1 FROM [orders] WHERE 1=1 GROUP BY [currency] HAVING [currency] = ? AND SUM([amount]) > ?) AS [_groups]",
    );
    expect(result.params).toEqual(["USD", 100]);
  });

  it("$having without $groupBy counts the whole table as one group (0 or 1)", () => {
    const result = buildAggregateCount(mockDialect, "orders", emptyWhere, {
      $select: makeSelect([{ $fn: "sum", $field: "amount", $as: "total" }]),
      $having: { total: { $gt: 100 } },
    });
    expect(result.sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT COUNT(*) FROM [orders] WHERE 1=1 HAVING SUM([amount]) > ?) AS [_groups]",
    );
    expect(result.params).toEqual([100]);
  });
});

// ── Finding 34: $having with a mixed comparison + logical node ────────────────
describe("buildAggregateSelect — mixed $having node", () => {
  it("keeps the alias predicate next to an $or in HAVING (implicit AND)", () => {
    const result = buildAggregateSelect(
      mockDialect,
      "orders",
      { sql: "1=1", params: [] },
      {
        $groupBy: ["currency"],
        $select: new UniquSelect([
          "currency",
          { $fn: "sum", $field: "amount", $as: "total" },
        ] as any),
        $having: { total: { $gt: 100 }, $or: [{ currency: "EUR" }, { currency: "USD" }] } as any,
      },
    );
    expect(result.sql).toBe(
      "SELECT [currency], SUM([amount]) AS [total] FROM [orders] WHERE 1=1 GROUP BY [currency] HAVING SUM([amount]) > ? AND ([currency] = ? OR [currency] = ?)",
    );
    expect(result.params).toEqual([100, "EUR", "USD"]);
  });
});

describe("aggregate builders — filterOptions", () => {
  const filterDialect: SqlDialect = { ...mockDialect, conditionalAggregate: "filter" };
  const filterOptions = {
    placeholder: (field: string) => (field === "qty" ? "CAST(? AS BIGINT)" : "?"),
  };
  const select = new UniquSelect([
    "qty",
    { $fn: "count", $field: "*", $where: { qty: { $gt: 5 }, amount: 2 }, $as: "big" },
    { $fn: "sum", $field: "amount", $as: "total" },
  ] as any);

  // Why: PostgreSQL's placeholder (an integer operand on a narrow integer column binds as BIGINT)
  // must reach a conditional aggregate's condition and `$having`, not only the caller's WHERE;
  // `$having` keeps its own key rendering (an alias renders its aggregate).
  it("compiles the conditions and $having of the row query with the placeholder", () => {
    const controls = {
      $groupBy: ["qty"],
      $select: select,
      $having: { qty: { $lt: 100 }, total: { $gt: 1 } },
    };
    const result = buildAggregateSelect(
      filterDialect,
      "orders",
      emptyWhere,
      controls,
      filterOptions,
    );
    expect(result.sql).toBe(
      "SELECT [qty], COUNT(*) FILTER (WHERE [__as_w0]) AS [big], SUM([amount]) AS [total] FROM (SELECT [qty], [amount], ([qty] > CAST(? AS BIGINT) AND [amount] = ?) AS [__as_w0] FROM [orders] WHERE 1=1) AS [__as_rows] GROUP BY [qty] HAVING [qty] < CAST(? AS BIGINT) AND SUM([amount]) > ?",
    );
    expect(result.params).toEqual([5, 2, 100, 1]);
    expect(buildAggregateSelect(filterDialect, "orders", emptyWhere, controls).sql).not.toContain(
      "CAST",
    );
  });

  it("compiles the conditions and $having of the group count with the placeholder", () => {
    const result = buildAggregateCount(
      filterDialect,
      "orders",
      emptyWhere,
      { $groupBy: ["qty"], $select: select, $having: { qty: { $lt: 100 }, big: { $gt: 0 } } },
      filterOptions,
    );
    expect(result.sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT 1 FROM (SELECT [qty], [amount], ([qty] > CAST(? AS BIGINT) AND [amount] = ?) AS [__as_w0] FROM [orders] WHERE 1=1) AS [__as_rows] GROUP BY [qty] HAVING [qty] < CAST(? AS BIGINT) AND COUNT(*) FILTER (WHERE [__as_w0]) > ?) AS [_groups]",
    );
    expect(result.params).toEqual([5, 2, 100, 0]);
  });
});

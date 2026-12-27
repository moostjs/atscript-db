/* eslint-disable unicorn/consistent-function-scoping */
import { describe, it, expect } from "vite-plus/test";

import { sqlStringLiteral } from "../common";
import {
  SQL_DEFAULT,
  buildInsert,
  chunkInsertRows,
  buildSelect,
  readLockSql,
  buildPartitionedSelect,
  stripPartitionRowNumber,
  buildUpdate,
  buildDelete,
  buildProjection,
  buildCreateView,
  fillReplacePayload,
  isExactKeyFilter,
  replaceColumnsFor,
} from "../sql-builder";
import { viewAggExpr } from "../view-builder";
import type { SqlDialect, TSqlFragment } from "../dialect";
import type {
  UniquSelect,
  TViewPlan,
  TViewColumnMapping,
  AtscriptQueryFieldRef,
} from "@atscript/db";
const stubType = (() => null) as unknown as TViewPlan["entryType"];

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

describe("buildInsert", () => {
  it("builds a basic INSERT statement", () => {
    const result = buildInsert(mockDialect, "users", { name: "Alice", age: 30 });
    expect(result.sql).toBe("INSERT INTO [users] ([name], [age]) VALUES (?, ?)");
    expect(result.params).toEqual(["Alice", 30]);
  });

  it("converts values via dialect.toValue", () => {
    const result = buildInsert(mockDialect, "items", {
      active: true,
      tags: ["a", "b"],
      note: null,
    });
    expect(result.params).toEqual([1, '["a","b"]', null]);
  });
});

describe("chunkInsertRows", () => {
  it("returns the shared column union and batches under the parameter budget", () => {
    const rows = Array.from({ length: 10 }, (_, i) => (i === 9 ? { a: 1, b: 2, c: 3 } : { a: i }));
    const { columns, batches } = chunkInsertRows(rows, 9);
    expect(columns).toEqual(["a", "b", "c"]);
    // 9 params / 3 columns = 3 rows per batch
    expect(batches.map((b) => b.length)).toEqual([3, 3, 3, 1]);
    expect(batches.flat()).toEqual(rows);
  });

  it("defaults to 60000 params; a column-less row set stays one batch", () => {
    expect(
      chunkInsertRows(Array.from({ length: 30_000 }, () => ({ a: 1, b: 2 }))).batches,
    ).toHaveLength(1);
    expect(
      chunkInsertRows(Array.from({ length: 30_001 }, () => ({ a: 1, b: 2 }))).batches,
    ).toHaveLength(2);
    expect(chunkInsertRows([{}, {}]).batches).toEqual([[{}, {}]]);
    expect(chunkInsertRows([]).batches).toEqual([]);
  });
});

describe("buildSelect", () => {
  const emptyWhere: TSqlFragment = { sql: "1=1", params: [] };

  it("builds a basic SELECT", () => {
    const result = buildSelect(mockDialect, "users", emptyWhere);
    expect(result.sql).toBe("SELECT * FROM [users] WHERE 1=1");
    expect(result.params).toEqual([]);
  });

  it("includes sort", () => {
    const result = buildSelect(mockDialect, "users", emptyWhere, {
      $sort: { name: 1, age: -1 },
    });
    expect(result.sql).toBe("SELECT * FROM [users] WHERE 1=1 ORDER BY [name] ASC, [age] DESC");
  });

  it("appends a row-locking clause after LIMIT / OFFSET (since 0.1.162)", () => {
    const result = buildSelect(
      mockDialect,
      "users",
      emptyWhere,
      { $sort: { id: 1 }, $limit: 2, $skip: 4 },
      { mode: "update", wait: "block" },
    );
    expect(result.sql).toBe(
      "SELECT * FROM [users] WHERE 1=1 ORDER BY [id] ASC LIMIT ? OFFSET ? FOR UPDATE",
    );
    expect(result.params).toEqual([2, 4]);
  });

  it("readLockSql renders every mode / wait combination", () => {
    expect(readLockSql(undefined)).toBe("");
    expect(readLockSql({ mode: "update", wait: "block" })).toBe(" FOR UPDATE");
    expect(readLockSql({ mode: "share", wait: "block" })).toBe(" FOR SHARE");
    expect(readLockSql({ mode: "update", wait: "nowait" })).toBe(" FOR UPDATE NOWAIT");
    expect(readLockSql({ mode: "share", wait: "skipLocked" })).toBe(" FOR SHARE SKIP LOCKED");
    // a dialect's own words (`SqlDialect.shareLock`)
    const lock = { mode: "share", wait: "nowait" } as const;
    expect(readLockSql(lock, "LOCK IN SHARE MODE")).toBe(" LOCK IN SHARE MODE NOWAIT");
    const dialect = { ...mockDialect, shareLock: "LOCK IN SHARE MODE" };
    expect(buildSelect(dialect, "users", emptyWhere, undefined, lock).sql).toMatch(
      / LOCK IN SHARE MODE NOWAIT$/,
    );
  });

  it("renders a dialect's own words for SKIP LOCKED (SqlDialect.skipLocked)", () => {
    const skip = { mode: "update", wait: "skipLocked" } as const;
    expect(readLockSql(skip, undefined, "IGNORE LOCKED")).toBe(" FOR UPDATE IGNORE LOCKED");
    const hanaLike = { ...mockDialect, skipLocked: "IGNORE LOCKED" };
    expect(buildSelect(hanaLike, "users", emptyWhere, { $limit: 1 }, skip).sql).toBe(
      "SELECT * FROM [users] WHERE 1=1 LIMIT ? FOR UPDATE IGNORE LOCKED",
    );
    // only the skip-locked wait changes
    const nowait = { mode: "update", wait: "nowait" } as const;
    expect(buildSelect(hanaLike, "users", emptyWhere, undefined, nowait).sql).toBe(
      "SELECT * FROM [users] WHERE 1=1 FOR UPDATE NOWAIT",
    );
    // the default keeps SKIP LOCKED
    expect(buildSelect(mockDialect, "users", emptyWhere, { $limit: 1 }, skip).sql).toBe(
      "SELECT * FROM [users] WHERE 1=1 LIMIT ? FOR UPDATE SKIP LOCKED",
    );
  });

  it("includes limit", () => {
    const result = buildSelect(mockDialect, "users", emptyWhere, { $limit: 10 });
    expect(result.sql).toBe("SELECT * FROM [users] WHERE 1=1 LIMIT ?");
    expect(result.params).toEqual([10]);
  });

  it("includes skip with limit", () => {
    const result = buildSelect(mockDialect, "users", emptyWhere, { $limit: 10, $skip: 20 });
    expect(result.sql).toBe("SELECT * FROM [users] WHERE 1=1 LIMIT ? OFFSET ?");
    expect(result.params).toEqual([10, 20]);
  });

  it("uses unlimitedLimit when skip is set but limit is not", () => {
    const result = buildSelect(mockDialect, "users", emptyWhere, { $skip: 5 });
    expect(result.sql).toBe("SELECT * FROM [users] WHERE 1=1 LIMIT -1 OFFSET ?");
    expect(result.params).toEqual([5]);
  });

  it("applies projection from $select", () => {
    const select = { asArray: ["name", "age"] } as UniquSelect;
    const result = buildSelect(mockDialect, "users", emptyWhere, { $select: select });
    expect(result.sql).toBe("SELECT [name], [age] FROM [users] WHERE 1=1");
  });

  it("combines where params with control params", () => {
    const where: TSqlFragment = { sql: "[active] = ?", params: [1] };
    const result = buildSelect(mockDialect, "users", where, { $limit: 5 });
    expect(result.sql).toBe("SELECT * FROM [users] WHERE [active] = ? LIMIT ?");
    expect(result.params).toEqual([1, 5]);
  });
});

describe("buildPartitionedSelect", () => {
  const where: TSqlFragment = { sql: "[fk] IN (?, ?)", params: [1, 2] };

  it("pages each partition with a ROW_NUMBER() window", () => {
    const result = buildPartitionedSelect(
      mockDialect,
      "items",
      where,
      { $sort: { rank: -1, id: 1 }, $skip: 1, $limit: 2 },
      ["fk"],
    );
    expect(result.sql).toBe(
      "SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY [fk] ORDER BY [rank] DESC, [id] ASC) AS [__atscript_rn]" +
        " FROM [items] WHERE [fk] IN (?, ?)) AS [__atscript_p]" +
        " WHERE [__atscript_rn] > ? AND [__atscript_rn] <= ? ORDER BY [__atscript_rn]",
    );
    expect(result.params).toEqual([1, 2, 1, 3]);
  });

  it("composite partition, projection, no $sort, no $limit", () => {
    const select = { asArray: ["a", "b"] } as UniquSelect;
    const result = buildPartitionedSelect(
      mockDialect,
      "items",
      where,
      { $select: select, $skip: 2 },
      ["o", "c"],
    );
    expect(result.sql).toBe(
      "SELECT * FROM (SELECT [a], [b], ROW_NUMBER() OVER (PARTITION BY [o], [c]) AS [__atscript_rn]" +
        " FROM [items] WHERE [fk] IN (?, ?)) AS [__atscript_p]" +
        " WHERE [__atscript_rn] > ? ORDER BY [__atscript_rn]",
    );
    expect(result.params).toEqual([1, 2, 2]);
  });

  it("stripPartitionRowNumber drops the row-number column", () => {
    expect(stripPartitionRowNumber([{ id: 1, __atscript_rn: 1 }])).toEqual([{ id: 1 }]);
  });
});

describe("buildUpdate", () => {
  const where: TSqlFragment = { sql: "[id] = ?", params: [1] };

  it("builds a basic UPDATE", () => {
    const result = buildUpdate(mockDialect, "users", { name: "Bob" }, where);
    expect(result.sql).toBe("UPDATE [users] SET [name] = ? WHERE [id] = ?");
    expect(result.params).toEqual(["Bob", 1]);
  });

  it("includes LIMIT when specified", () => {
    const result = buildUpdate(mockDialect, "users", { name: "Bob" }, where, 1);
    expect(result.sql).toBe("UPDATE [users] SET [name] = ? WHERE [id] = ? LIMIT 1");
  });

  it("converts values via dialect.toValue", () => {
    const result = buildUpdate(mockDialect, "items", { active: false, meta: { x: 1 } }, where);
    expect(result.params).toEqual([0, '{"x":1}', 1]);
  });

  // ── OCC: auto-bump + CAS ───────────────────────────────────────────────

  // WHY: the auto-bump is the load-bearing invariant. If a future refactor
  // drops it, OCC silently degrades to no protection (§4.3) — every write
  // would still "succeed" but the version stops moving and concurrent
  // writers stop seeing conflicts.
  it("auto-bumps the version column when versionColumn is provided", () => {
    const result = buildUpdate(
      mockDialect,
      "users",
      { name: "Bob" },
      where,
      undefined,
      undefined,
      "version",
    );
    expect(result.sql).toBe(
      "UPDATE [users] SET [name] = ?, [version] = [version] + 1 WHERE [id] = ?",
    );
    expect(result.params).toEqual(["Bob", 1]);
  });

  // WHY: the CAS predicate is what actually makes the write conditional.
  // Without `AND <vcol> = ?`, the UPDATE matches the filter unconditionally
  // and the auto-bump becomes a write that can't ever be rejected.
  it("appends CAS predicate when expectedVersion is provided", () => {
    const result = buildUpdate(
      mockDialect,
      "users",
      { name: "Bob" },
      where,
      undefined,
      undefined,
      "version",
      7,
    );
    expect(result.sql).toBe(
      "UPDATE [users] SET [name] = ?, [version] = [version] + 1 WHERE [id] = ? AND [version] = ?",
    );
    expect(result.params).toEqual(["Bob", 1, 7]);
  });

  // WHY: programmer-error guard. expectedVersion targets a specific column;
  // supplying it with no `versionColumn` is meaningless and would silently
  // produce a SQL syntax error at execute time. Fail fast at build time.
  it("throws when expectedVersion is supplied without versionColumn", () => {
    expect(() =>
      buildUpdate(mockDialect, "users", { name: "Bob" }, where, undefined, undefined, undefined, 7),
    ).toThrow(/versionColumn/);
  });

  // WHY: the documented contract of a version-exempt patch
  // (`TDbUpdateOptions.keepVersion`, 0.1.150): the adapter passes
  // `versionColumn: undefined` — no `+ 1` and no version predicate.
  it("emits no bump and no version predicate when versionColumn is undefined", () => {
    const result = buildUpdate(
      mockDialect,
      "users",
      { score: 5 },
      where,
      undefined,
      undefined,
      undefined,
    );
    expect(result.sql).toBe("UPDATE [users] SET [score] = ? WHERE [id] = ?");
    expect(result.params).toEqual([5, 1]);
  });

  // WHY: regression guard. Non-versioned tables must not see any new SQL —
  // every byte of the generated statement should match today's output when
  // neither OCC param is supplied.
  it("emits today's SQL when neither versionColumn nor expectedVersion is set", () => {
    const result = buildUpdate(mockDialect, "users", { name: "Bob" }, where, 1, {
      inc: { hits: 5 },
    });
    expect(result.sql).toBe(
      "UPDATE [users] SET [name] = ?, [hits] = COALESCE([hits], 0) + ? WHERE [id] = ? LIMIT 1",
    );
    expect(result.params).toEqual(["Bob", 5, 1]);
  });

  // WHY: §9.1 "Field ops + CAS" — both must coexist atomically in a single
  // statement. Order matters for log readability: user data, then ops, then
  // the auto-bump at the end of SET.
  it("composes with ops.inc, ops.mul, and CAS in a single statement", () => {
    const result = buildUpdate(
      mockDialect,
      "users",
      { status: "active" },
      where,
      undefined,
      { inc: { hits: 5 }, mul: { score: 2 } },
      "version",
      7,
    );
    expect(result.sql).toBe(
      "UPDATE [users] SET [status] = ?, [hits] = COALESCE([hits], 0) + ?, [score] = COALESCE([score], 0) * ?, [version] = [version] + 1 WHERE [id] = ? AND [version] = ?",
    );
    expect(result.params).toEqual(["active", 5, 2, 1, 7]);
  });

  // WHY: the column name `version` collides with the SQL `VERSION()`
  // function in MySQL — lack of quoting would silently misparse the SET
  // clause. Each dialect must apply its own quoting style to the version
  // column the same way it does for every other identifier.
  it("respects dialect identifier quoting on the version column", () => {
    const pgLike: SqlDialect = {
      ...mockDialect,
      quoteIdentifier: (n) => `"${n}"`,
      quoteTable: (n) => `"${n}"`,
    };
    const mysqlLike: SqlDialect = {
      ...mockDialect,
      quoteIdentifier: (n) => `\`${n}\``,
      quoteTable: (n) => `\`${n}\``,
    };

    const w: TSqlFragment = { sql: "id = ?", params: [1] };

    const pgResult = buildUpdate(pgLike, "users", { name: "Bob" }, w, undefined, undefined, "v", 3);
    expect(pgResult.sql).toBe(
      'UPDATE "users" SET "name" = ?, "v" = "v" + 1 WHERE id = ? AND "v" = ?',
    );

    const mysqlResult = buildUpdate(
      mysqlLike,
      "users",
      { name: "Bob" },
      w,
      undefined,
      undefined,
      "v",
      3,
    );
    expect(mysqlResult.sql).toBe(
      "UPDATE `users` SET `name` = ?, `v` = `v` + 1 WHERE id = ? AND `v` = ?",
    );
  });
});

describe("buildDelete", () => {
  const where: TSqlFragment = { sql: "[id] = ?", params: [42] };

  it("builds a basic DELETE", () => {
    const result = buildDelete(mockDialect, "users", where);
    expect(result.sql).toBe("DELETE FROM [users] WHERE [id] = ?");
    expect(result.params).toEqual([42]);
  });

  it("includes LIMIT when specified", () => {
    const result = buildDelete(mockDialect, "users", where, 1);
    expect(result.sql).toBe("DELETE FROM [users] WHERE [id] = ? LIMIT 1");
  });

  it("renders a bounded write's ORDER BY before the LIMIT (UPDATE and DELETE)", () => {
    const limit = { count: 3, orderBy: "[id] DESC" };
    expect(buildDelete(mockDialect, "users", where, limit).sql).toBe(
      "DELETE FROM [users] WHERE [id] = ? ORDER BY [id] DESC LIMIT 3",
    );
    expect(buildUpdate(mockDialect, "users", { name: "Bob" }, where, limit).sql).toBe(
      "UPDATE [users] SET [name] = ? WHERE [id] = ? ORDER BY [id] DESC LIMIT 3",
    );
  });
});

describe("buildProjection", () => {
  it("returns * when select is undefined", () => {
    expect(buildProjection(mockDialect)).toBe("*");
  });

  it("returns * when select has no asArray", () => {
    expect(buildProjection(mockDialect, {} as UniquSelect)).toBe("*");
  });

  it("returns * for empty asArray", () => {
    expect(buildProjection(mockDialect, { asArray: [] } as unknown as UniquSelect)).toBe("*");
  });

  it("quotes and joins field names", () => {
    const select = { asArray: ["id", "name", "email"] } as UniquSelect;
    expect(buildProjection(mockDialect, select)).toBe("[id], [name], [email]");
  });

  it("qualifies every column (and the * fallback) with a table alias", () => {
    const select = { asArray: ["id", "name"] } as UniquSelect;
    expect(buildProjection(mockDialect, select, "t")).toBe("[t].[id], [t].[name]");
    expect(buildProjection(mockDialect, undefined, "t")).toBe("[t].*");
  });
});

describe("buildCreateView", () => {
  const resolveFieldRef = (ref: AtscriptQueryFieldRef) => `[${(ref as any).table}].[${ref.field}]`;

  it("builds a basic CREATE VIEW", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "users",
      joins: [],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      { viewColumn: "user_id", viewPath: "user_id", sourceTable: "users", sourceColumn: "id" },
      {
        viewColumn: "user_name",
        viewPath: "user_name",
        sourceTable: "users",
        sourceColumn: "name",
      },
    ];

    const result = buildCreateView(mockDialect, "user_view", plan, columns, resolveFieldRef);
    expect(result).toBe(
      "CREATE VIEW [user_view] AS SELECT [users].[id] AS [user_id], [users].[name] AS [user_name] FROM [users]",
    );
  });

  it("includes JOIN clauses", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [
        {
          targetType: stubType,
          targetTable: "users",
          scope: "users",
          condition: {
            left: { table: "orders", field: "user_id" } as any as AtscriptQueryFieldRef,
            op: "$eq",
            right: { table: "users", field: "id" } as any as AtscriptQueryFieldRef,
          },
          kind: "inner",
        },
      ],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      { viewColumn: "order_id", viewPath: "order_id", sourceTable: "orders", sourceColumn: "id" },
      {
        viewColumn: "user_name",
        viewPath: "user_name",
        sourceTable: "users",
        sourceColumn: "name",
      },
    ];

    const result = buildCreateView(mockDialect, "order_view", plan, columns, resolveFieldRef);
    expect(result).toContain("JOIN [users] ON [orders].[user_id] = [users].[id]");
  });

  it("includes WHERE filter", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "users",
      joins: [],
      filter: {
        left: { table: "users", field: "active" } as any as AtscriptQueryFieldRef,
        op: "$eq",
        right: 1,
      },
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      { viewColumn: "id", viewPath: "id", sourceTable: "users", sourceColumn: "id" },
    ];

    const result = buildCreateView(mockDialect, "active_users", plan, columns, resolveFieldRef);
    expect(result).toContain("WHERE [users].[active] = 1");
  });

  it("uses dialect createViewPrefix", () => {
    const customDialect = { ...mockDialect, createViewPrefix: "CREATE OR REPLACE VIEW" };
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "users",
      joins: [],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      { viewColumn: "id", viewPath: "id", sourceTable: "users", sourceColumn: "id" },
    ];

    const result = buildCreateView(customDialect, "v", plan, columns, resolveFieldRef);
    expect(result.startsWith("CREATE OR REPLACE VIEW")).toBe(true);
  });

  it("wraps aggregate columns with SQL functions", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "category",
        viewPath: "category",
        sourceTable: "orders",
        sourceColumn: "category",
      },
      {
        viewColumn: "totalRevenue",
        viewPath: "totalRevenue",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sum",
        aggField: "amount",
      },
      {
        viewColumn: "orderCount",
        viewPath: "orderCount",
        sourceTable: "orders",
        sourceColumn: "*",
        aggFn: "count",
        aggField: "*",
      },
      {
        viewColumn: "avgAmount",
        viewPath: "avgAmount",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "avg",
        aggField: "amount",
      },
    ];

    const result = buildCreateView(mockDialect, "order_stats", plan, columns, resolveFieldRef);
    expect(result).toContain("SUM([orders].[amount]) AS [totalRevenue]");
    expect(result).toContain("COUNT(*) AS [orderCount]");
    expect(result).toContain("AVG([orders].[amount]) AS [avgAmount]");
    expect(result).toContain("[orders].[category] AS [category]");
  });

  it("throws INVALID_QUERY on an unknown aggregate function instead of rendering it", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "x",
        viewPath: "x",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sleep",
        aggField: "amount",
      },
    ];
    expect(() => buildCreateView(mockDialect, "v", plan, columns, resolveFieldRef)).toThrow(
      expect.objectContaining({
        code: "INVALID_QUERY",
        errors: [expect.objectContaining({ path: "x" })],
      }),
    );
  });

  it("generates GROUP BY for dimension columns when aggregates present", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "category",
        viewPath: "category",
        sourceTable: "orders",
        sourceColumn: "category",
      },
      { viewColumn: "region", viewPath: "region", sourceTable: "orders", sourceColumn: "region" },
      {
        viewColumn: "total",
        viewPath: "total",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sum",
        aggField: "amount",
      },
    ];

    const result = buildCreateView(mockDialect, "stats", plan, columns, resolveFieldRef);
    expect(result).toContain("GROUP BY [orders].[category], [orders].[region]");
  });

  it("omits GROUP BY when all columns are aggregates", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [],
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "total",
        viewPath: "total",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sum",
        aggField: "amount",
      },
      {
        viewColumn: "cnt",
        viewPath: "cnt",
        sourceTable: "orders",
        sourceColumn: "*",
        aggFn: "count",
        aggField: "*",
      },
    ];

    const result = buildCreateView(mockDialect, "totals", plan, columns, resolveFieldRef);
    expect(result).not.toContain("GROUP BY");
  });

  it("generates HAVING clause with aggregate expression expansion", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [],
      having: {
        left: { field: "totalRevenue" },
        op: "$gt",
        right: 100,
      },
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "category",
        viewPath: "category",
        sourceTable: "orders",
        sourceColumn: "category",
      },
      {
        viewColumn: "totalRevenue",
        viewPath: "totalRevenue",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sum",
        aggField: "amount",
      },
    ];

    const result = buildCreateView(mockDialect, "order_stats", plan, columns, resolveFieldRef);
    expect(result).toContain("HAVING SUM([orders].[amount]) > 100");
  });

  it("generates full aggregate view SQL (SELECT + GROUP BY + HAVING)", () => {
    const plan: TViewPlan = {
      entryType: stubType,
      entryTable: "orders",
      joins: [],
      having: {
        left: { field: "totalRevenue" },
        op: "$gt",
        right: 100,
      },
      materialized: false,
    };
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "category",
        viewPath: "category",
        sourceTable: "orders",
        sourceColumn: "category",
      },
      {
        viewColumn: "totalRevenue",
        viewPath: "totalRevenue",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sum",
        aggField: "amount",
      },
      {
        viewColumn: "orderCount",
        viewPath: "orderCount",
        sourceTable: "orders",
        sourceColumn: "*",
        aggFn: "count",
        aggField: "*",
      },
      {
        viewColumn: "avgAmount",
        viewPath: "avgAmount",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "avg",
        aggField: "amount",
      },
    ];

    const result = buildCreateView(mockDialect, "order_stats", plan, columns, resolveFieldRef);
    expect(result).toBe(
      "CREATE VIEW [order_stats] AS SELECT [orders].[category] AS [category], SUM([orders].[amount]) AS [totalRevenue], COUNT(*) AS [orderCount], AVG([orders].[amount]) AS [avgAmount] FROM [orders] GROUP BY [orders].[category] HAVING SUM([orders].[amount]) > 100",
    );
  });

  // ── Join kinds, chains, predicates, physical names (since 0.1.136) ──────

  const ref = (table: string, field: string) => ({ table, field }) as any as AtscriptQueryFieldRef;
  const plainPlan = (over: Partial<TViewPlan> = {}): TViewPlan => ({
    entryType: stubType,
    entryTable: "orders",
    joins: [],
    materialized: false,
    ...over,
  });
  const idCol: TViewColumnMapping[] = [
    { viewColumn: "id", viewPath: "id", sourceTable: "orders", sourceColumn: "id" },
  ];

  it("renders LEFT JOIN for kind 'left' and chains joins in declaration order", () => {
    const plan = plainPlan({
      joins: [
        {
          targetType: stubType,
          targetTable: "customers",
          scope: "customers",
          condition: {
            left: ref("customers", "id"),
            op: "$eq",
            right: ref("orders", "customer_id"),
          },
          kind: "left",
        },
        {
          targetType: stubType,
          targetTable: "regions",
          scope: "regions",
          condition: {
            $and: [
              { left: ref("regions", "id"), op: "$eq", right: ref("customers", "region_id") },
              { left: ref("regions", "active"), op: "$eq", right: true },
            ],
          },
          kind: "inner",
        },
      ],
    });
    const result = buildCreateView(mockDialect, "v", plan, idCol, resolveFieldRef);
    expect(result).toBe(
      "CREATE VIEW [v] AS SELECT [orders].[id] AS [id] FROM [orders]" +
        " LEFT JOIN [customers] ON [customers].[id] = [orders].[customer_id]" +
        " JOIN [regions] ON [regions].[id] = [customers].[region_id] AND [regions].[active] = true",
    );
  });

  it("renders in / not in / exists / not exists in view predicates", () => {
    const filter = {
      $and: [
        { left: ref("orders", "status"), op: "$in", right: ["paid", "it's"] },
        { left: ref("orders", "code"), op: "$nin", right: [1, 2] },
        { left: ref("orders", "note"), op: "$exists", right: true },
        { left: ref("orders", "deleted"), op: "$exists", right: false },
      ],
    };
    const result = buildCreateView(mockDialect, "v", plainPlan({ filter }), idCol, resolveFieldRef);
    expect(result).toContain(
      "WHERE [orders].[status] IN ('paid', 'it''s') AND [orders].[code] NOT IN (1, 2)" +
        " AND [orders].[note] IS NOT NULL AND [orders].[deleted] IS NULL",
    );
  });

  it("renders an empty in as false and an empty not in as true", () => {
    const filter = {
      $or: [
        { left: ref("orders", "a"), op: "$in", right: [] },
        { left: ref("orders", "b"), op: "$nin", right: [] },
      ],
    };
    const result = buildCreateView(mockDialect, "v", plainPlan({ filter }), idCol, resolveFieldRef);
    expect(result).toContain("WHERE (0=1 OR 1=1)");
  });

  it("rejects matches in a view predicate", () => {
    const filter = { left: ref("orders", "name"), op: "$regex", right: "^a" };
    expect(() =>
      buildCreateView(mockDialect, "v", plainPlan({ filter }), idCol, resolveFieldRef),
    ).toThrow("matches is not supported in view predicates");
  });

  it("uses the physical source and view names in SELECT, GROUP BY and HAVING", () => {
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "city_name",
        viewPath: "city",
        sourceTable: "orders",
        sourceColumn: "address__city",
      },
      {
        viewColumn: "total",
        viewPath: "total",
        sourceTable: "orders",
        sourceColumn: "amount_cents",
        aggFn: "sum",
        aggField: "amount",
      },
    ];
    const having = {
      $and: [
        { left: { field: "total" }, op: "$gt", right: 10 },
        { left: { field: "city" }, op: "$ne", right: "x" },
      ],
    };
    const result = buildCreateView(
      mockDialect,
      "v",
      plainPlan({ having }),
      columns,
      resolveFieldRef,
    );
    expect(result).toBe(
      "CREATE VIEW [v] AS SELECT [orders].[address__city] AS [city_name]," +
        " SUM([orders].[amount_cents]) AS [total] FROM [orders]" +
        " GROUP BY [orders].[address__city]" +
        " HAVING SUM([orders].[amount_cents]) > 10 AND [orders].[address__city] != 'x'",
    );
  });

  it("viewAggExpr renders the aggregate over the mapping's source", () => {
    const col: TViewColumnMapping = {
      viewColumn: "total",
      viewPath: "total",
      sourceTable: "o",
      sourceColumn: "a",
      aggFn: "max",
      aggField: "amount",
    };
    const agg = (c: TViewColumnMapping) => viewAggExpr(mockDialect, c, resolveFieldRef);
    expect(agg(col)).toBe("MAX([o].[a])");
    expect(agg({ ...col, aggFn: "count", aggField: "*" })).toBe("COUNT(*)");
    expect(agg({ ...col, aggFn: "countDistinct" })).toBe("COUNT(DISTINCT [o].[a])");
    expect(() => agg({ ...col, aggFn: "sleep" })).toThrow('Unknown aggregate function "sleep"');
  });

  // ── Conditional aggregates (since 0.1.136) ──────────────────────────────

  it("viewAggExpr wraps a conditional aggregate's source in CASE WHEN", () => {
    const col = (aggFn: string, aggField = "amount"): TViewColumnMapping => ({
      viewColumn: "x",
      viewPath: "x",
      sourceTable: "o",
      sourceColumn: aggField === "*" ? "*" : "a",
      aggFn,
      aggField,
    });
    const paid = {
      left: { table: "o", field: "paid" } as any as AtscriptQueryFieldRef,
      op: "$eq",
      right: 1,
    };
    const agg = (c: TViewColumnMapping) =>
      viewAggExpr(mockDialect, { ...c, aggFilter: paid }, resolveFieldRef);
    expect(agg(col("sum"))).toBe("COALESCE(SUM(CASE WHEN [o].[paid] = 1 THEN [o].[a] END), 0)");
    expect(agg(col("avg"))).toBe("AVG(CASE WHEN [o].[paid] = 1 THEN [o].[a] END)");
    expect(agg(col("min"))).toBe("MIN(CASE WHEN [o].[paid] = 1 THEN [o].[a] END)");
    expect(agg(col("max"))).toBe("MAX(CASE WHEN [o].[paid] = 1 THEN [o].[a] END)");
    expect(agg(col("count"))).toBe("COUNT(CASE WHEN [o].[paid] = 1 THEN [o].[a] END)");
    expect(agg(col("count", "*"))).toBe("COUNT(CASE WHEN [o].[paid] = 1 THEN 1 END)");
    expect(agg(col("countDistinct"))).toBe(
      "COUNT(DISTINCT CASE WHEN [o].[paid] = 1 THEN [o].[a] END)",
    );
  });

  it("renders conditional aggregates in SELECT and re-renders them for HAVING on their alias", () => {
    const paid = { left: ref("orders", "status"), op: "$in", right: ["paid", "shipped"] };
    const columns: TViewColumnMapping[] = [
      { viewColumn: "city", viewPath: "city", sourceTable: "orders", sourceColumn: "city" },
      {
        viewColumn: "paidTotal",
        viewPath: "paidTotal",
        sourceTable: "orders",
        sourceColumn: "amount",
        aggFn: "sum",
        aggField: "amount",
        aggFilter: paid,
      },
      {
        viewColumn: "paidOrders",
        viewPath: "paidOrders",
        sourceTable: "orders",
        sourceColumn: "*",
        aggFn: "count",
        aggField: "*",
        aggFilter: paid,
      },
      {
        viewColumn: "bigBuyers",
        viewPath: "bigBuyers",
        sourceTable: "orders",
        sourceColumn: "customer_id",
        aggFn: "countDistinct",
        aggField: "customerId",
        aggFilter: { left: ref("orders", "amount"), op: "$gte", right: 100 },
      },
    ];
    const having = { left: { field: "paidOrders" }, op: "$gt", right: 0 };
    const result = buildCreateView(
      mockDialect,
      "v",
      plainPlan({ having }),
      columns,
      resolveFieldRef,
    );
    const paidSql = "[orders].[status] IN ('paid', 'shipped')";
    expect(result).toBe(
      "CREATE VIEW [v] AS SELECT [orders].[city] AS [city]," +
        ` COALESCE(SUM(CASE WHEN ${paidSql} THEN [orders].[amount] END), 0) AS [paidTotal],` +
        ` COUNT(CASE WHEN ${paidSql} THEN 1 END) AS [paidOrders],` +
        " COUNT(DISTINCT CASE WHEN [orders].[amount] >= 100 THEN [orders].[customer_id] END) AS [bigBuyers]" +
        " FROM [orders] GROUP BY [orders].[city]" +
        ` HAVING COUNT(CASE WHEN ${paidSql} THEN 1 END) > 0`,
    );
  });

  it("rejects a JSON-leaf column until the dialect supports extraction", () => {
    const columns: TViewColumnMapping[] = [
      {
        viewColumn: "theme",
        viewPath: "theme",
        sourceTable: "orders",
        sourceColumn: "settings",
        json: { path: ["theme"], type: "string" },
      },
    ];
    expect(() => buildCreateView(mockDialect, "v", plainPlan(), columns, resolveFieldRef)).toThrow(
      'View column "theme": JSON extraction is not supported by this adapter',
    );
  });
});

// ── Full replace fill (since 0.1.128) ────────────────────────────────────────

describe("replaceColumnsFor / fillReplacePayload", () => {
  const fd = (over: Record<string, unknown>) =>
    ({
      path: "x",
      physicalName: "x",
      designType: "string",
      optional: true,
      isPrimaryKey: false,
      ignored: false,
      storage: "column",
      type: {} as never,
      ...over,
    }) as never;
  const fields = [
    fd({ path: "id", physicalName: "id", isPrimaryKey: true }),
    fd({ path: "name", physicalName: "name" }),
    fd({ path: "note", physicalName: "note" }),
    fd({ path: "contact.email", physicalName: "contact__email", storage: "flattened" }),
    fd({ path: "createdAt", physicalName: "createdAt", defaultValue: { kind: "fn", fn: "now" } }),
    fd({ path: "token", physicalName: "token", defaultValue: { kind: "fn", fn: "uuid" } }),
    fd({ path: "kind", physicalName: "kind", defaultValue: { kind: "value", value: "a" } }),
    fd({ path: "ghost", physicalName: "ghost", ignored: true }),
    fd({ path: "version", physicalName: "version" }),
  ];

  it("lists every non-ignored non-PK column and flags only native function defaults", () => {
    expect(replaceColumnsFor(fields, new Set(["now"]))).toEqual([
      { name: "name", useDefault: false },
      { name: "note", useDefault: false },
      { name: "contact__email", useDefault: false },
      { name: "createdAt", useDefault: true },
      { name: "token", useDefault: false },
      { name: "kind", useDefault: false },
      { name: "version", useDefault: false },
    ]);
  });

  it("null-fills omitted columns, keeps provided values, uses DEFAULT for native fns, skips the version column", () => {
    const columns = replaceColumnsFor(fields, new Set(["now"]));
    const data = { name: "n", kind: "b" };
    const full = fillReplacePayload(data, columns, "version");
    expect(full).toEqual({
      name: "n",
      kind: "b",
      note: null,
      contact__email: null,
      createdAt: SQL_DEFAULT,
      token: null,
    });
    expect(data).toEqual({ name: "n", kind: "b" }); // input untouched
  });

  it("buildUpdate renders SQL_DEFAULT as `col = DEFAULT` without a parameter", () => {
    const { sql, params } = buildUpdate(
      mockDialect,
      "items",
      { name: "n", note: null, createdAt: SQL_DEFAULT },
      { sql: "[id] = ?", params: [1] },
      undefined,
      undefined,
      "version",
      3,
    );
    expect(sql).toBe(
      "UPDATE [items] SET [name] = ?, [note] = ?, [createdAt] = DEFAULT, [version] = [version] + 1 WHERE [id] = ? AND [version] = ?",
    );
    expect(params).toEqual(["n", null, 1, 3]);
  });
});

// WHY: a write by such a filter runs without the subquery that narrows it to one row, so a
// filter that can match two rows must never count as one.
describe("isExactKeyFilter", () => {
  it.each([
    [{ id: 5 }, ["id"]],
    [{ id: { $eq: "a" } }, ["id"]],
    [{ $and: [{ tenant: "a" }, { id: 5 }] }, ["id"]],
    [{ $and: [{ tenant: "a" }, { $and: [{ a: 1, b: 2 }, { c: { $gt: 1 } }] }] }, ["a", "b"]],
    [{ $and: [{ id: 5 }], name: "x" }, ["id"]],
    [{ $and: [{ name: "x" }], id: 5 }, ["id"]],
    [{ id: 5, name: "x", $or: [{ a: 1 }, { a: 2 }] }, ["id"]],
  ])("%j is the key %j", (filter, key) => {
    expect(isExactKeyFilter(filter, key)).toBe(true);
  });

  it.each([
    [{ $and: [] }, ["id"]],
    [{ $and: [{ tenant: "a" }] }, ["id"]],
    [{ $and: [{ a: 1 }, { b: 2 }] }, ["a", "b", "c"]],
    [{ $and: [{ tenant: "a" }, { id: { $in: [5, 6] } }] }, ["id"]],
    [{ $and: [{ tenant: "a" }, { id: null }] }, ["id"]],
    [{ $or: [{ id: 5 }, { id: 6 }] }, ["id"]],
    [{ $and: [{ tenant: "a" }, { $or: [{ id: 5 }, { id: 6 }] }] }, ["id"]],
    [{ $not: { id: 5 } }, ["id"]],
    [{ $and: [{ tenant: "a" }, { $not: { id: 5 } }] }, ["id"]],
    [{ $and: [{ id: 5 }] }, []],
  ])("%j is not the key %j", (filter, key) => {
    expect(isExactKeyFilter(filter, key)).toBe(false);
  });
});

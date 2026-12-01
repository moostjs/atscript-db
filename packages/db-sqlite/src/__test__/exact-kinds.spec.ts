import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { DbError, DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MAX, P53_1, defineExactKindCases } from "../../../db-sql-tools/test-kit/exact-kinds-cases";
import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import type { TSqliteStatementOptions } from "../types";
import { prepareFixtures } from "./test-utils";

// `long` columns (INTEGER, read with bigints on the statements of a table or
// view that has one) and `decimal` (REAL, 15 significant digits) on a real
// in-memory SQLite (since 0.1.209): the shared case table, plus the
// statement options every read path ran with.

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let space: DbSpace;
/** Every statement with the `bigInts` option it ran with. */
const statements: Array<{ sql: string; bigInts: boolean }> = [];

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/exact-kinds.as");
  driver = new BetterSqlite3Driver(":memory:");
  for (const method of ["all", "get", "run"] as const) {
    const inner = (driver[method] as (...args: unknown[]) => unknown).bind(driver);
    (driver as unknown as Record<string, unknown>)[method] = (
      sql: string,
      params?: unknown[],
      opts?: TSqliteStatementOptions,
    ) => {
      statements.push({ sql, bigInts: opts?.bigInts === true });
      return inner(sql, params, opts);
    };
  }
  space = new DbSpace(() => new SqliteAdapter(driver));
  const result = await new SchemaSync(space).run(
    [fx.XkAccount, fx.XkEntry, fx.XkGroupTotals, fx.XkEntryList, fx.XkPlain, fx.XkNoKey],
    { force: true },
  );
  expect(result.status).toBe("synced");
  statements.length = 0;
});

afterAll(() => {
  driver?.close();
});

defineExactKindCases(
  "SQLite",
  () => ({
    accounts: space.getTable(fx.XkAccount) as never,
    entries: space.getTable(fx.XkEntry) as never,
    totals: space.getView(fx.XkGroupTotals) as never,
    entryList: space.getView(fx.XkEntryList) as never,
  }),
  { exactDecimal: false, generatedFollowsMax: true },
);

/** The statements over `table` run since `from`. */
const over = (table: string, from: number) =>
  statements.slice(from).filter((s) => s.sql.includes(`"${table}"`));

describe("[SQLite] long — bigints on every read path of a table / view with a long", () => {
  // Why: a read path that misses the flag silently rounds a long past 2^53.
  it("row reads, $with loads, views, aggregates and inserts run with bigints; counts do not", async () => {
    const accounts = space.getTable(fx.XkAccount);
    const from = statements.length;
    await accounts.findOne({ filter: { id: P53_1 } } as never);
    await accounts.findMany({ controls: { $with: [{ name: "entries" }] } } as never);
    await accounts.findManyWithCount({ controls: { $limit: 1 } } as never);
    await accounts.aggregate({
      controls: { $groupBy: ["grp"], $select: ["grp", { $fn: "sum", $field: "big", $as: "s" }] },
    } as never);
    await accounts.count({ filter: { big: MAX } } as never);
    await space.getView(fx.XkGroupTotals).findMany({} as never);
    await space.getView(fx.XkEntryList).findMany({} as never);
    await space.getTable(fx.XkEntry).insertOne({ accountId: P53_1, qty: "1" } as never);

    const reads = [
      ...over("xk_accounts", from),
      ...over("xk_entries", from),
      ...over("xk_group_totals", from),
      ...over("xk_entry_list", from),
    ];
    const counts = reads.filter((s) => /^SELECT COUNT\(\*\) as cnt\b/.test(s.sql));
    expect(counts.length).toBeGreaterThan(0);
    for (const s of counts) expect(s, s.sql).toMatchObject({ bigInts: false });
    const rows = reads.filter((s) => !counts.includes(s));
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const s of rows) expect(s, s.sql).toMatchObject({ bigInts: true });
  });

  // Why: no per-cell cost and no driver option for tables without a long.
  it("a table without a long: no bigints, no read formatter on its number fields", async () => {
    const plain = space.getTable(fx.XkPlain);
    const from = statements.length;
    await plain.insertOne({ id: 1, score: 1.5, fixed: 2.25 } as never);
    expect(await plain.findMany({} as never)).toEqual([{ id: 1, score: 1.5, fixed: 2.25 }]);
    const run = over("xk_plain", from);
    expect(run.length).toBe(2);
    for (const s of run) expect(s.bigInts).toBe(false);
    expect(plain.getMetadata().fromStorageFormatters).toBeUndefined();
    // on a table with a long, a number field reads an INTEGER bigint back as a number
    const formatters = space.getTable(fx.XkAccount).getMetadata().fromStorageFormatters!;
    expect(formatters.get("score")?.(7n)).toBe(7);
  });

  // Why: inserts on a table with a long read the rowid as a bigint — the id of a table with no
  // primary key is that rowid, and a bigint id cannot be serialized (a POST answered 500).
  it("a table with no primary key and a long returns number ids", async () => {
    const noKey = space.getTable(fx.XkNoKey);
    const one = await noKey.insertOne({ big: MAX, label: "a" } as never);
    expect(one.insertedId).toBe(1);
    const many = await noKey.insertMany([
      { big: "1", label: "b" },
      { big: "2", label: "c" },
    ] as never);
    expect(many.insertedIds).toEqual([2, 3]);
    expect(JSON.stringify(many)).toContain("[2,3]");
  });

  // Why: a sum of longs may compare with integer text beyond int64 — a BigInt cannot bind it,
  // so it is compared as a REAL (an int64 comparand stays an exact BigInt).
  it("a long $having comparand beyond int64 binds as a REAL", () => {
    const adapter = space.getTable(fx.XkAccount).dbAdapter;
    expect(adapter.exactComparand!("long", MAX)).toBe(2n ** 63n - 1n);
    expect(adapter.exactComparand!("long", "99999999999999999999")).toBe(1e20);
  });

  // Why: SUM over INTEGERs past 64 bits throws in SQLite — a 400, like PG / MySQL overflow.
  it("a sum beyond 64 bits is the Arithmetic overflow 400 (aggregate and view)", async () => {
    const accounts = space.getTable(fx.XkAccount);
    await accounts.insertMany([
      { id: "3001", big: MAX, score: 0, hits: 0, active: true, grp: "of" },
      { id: "3002", big: "1", score: 0, hits: 0, active: true, grp: "of" },
    ] as never);
    try {
      const sum = accounts.aggregate({
        filter: { grp: "of" },
        controls: { $select: [{ $fn: "sum", $field: "big", $as: "s" }] },
      } as never);
      await expect(sum).rejects.toBeInstanceOf(DbError);
      await expect(sum).rejects.toMatchObject({
        code: "INVALID_QUERY",
        errors: [{ path: "$select", message: "Arithmetic overflow" }],
      });
      await expect(
        space.getView(fx.XkGroupTotals).findMany({ filter: { grp: "of" } } as never),
      ).rejects.toMatchObject({ code: "INVALID_QUERY" });
    } finally {
      await accounts.deleteMany({ grp: "of" } as never);
    }
  });
});

describe("[SQLite] long — DDL and schema sync", () => {
  const columnType = (table: string, column: string) =>
    driver
      .all<{ name: string; type: string }>(`PRAGMA table_info("${table}")`)
      .find((c) => c.name === column)?.type;

  // Why: a long is a 64-bit INTEGER; an increment long key is the rowid with AUTOINCREMENT.
  it("a long column is INTEGER, an increment long key INTEGER PRIMARY KEY AUTOINCREMENT", () => {
    const ddl = driver.get<{ sql: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'xk_accounts'`,
    )!.sql;
    expect(ddl).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT');
    expect(ddl).toContain('"big" INTEGER NOT NULL');
    expect(ddl).toContain('"amount" REAL');
  });

  // Why: number.int.int64 (REAL) → long (INTEGER) is a type change; the values carry over.
  it("number.int.int64 → long rebuilds the column as INTEGER, values kept exact", async () => {
    const own = new BetterSqlite3Driver(":memory:");
    try {
      const v1 = new DbSpace(() => new SqliteAdapter(own));
      expect((await new SchemaSync(v1).run([fx.XkRetypeV1], { force: true })).status).toBe(
        "synced",
      );
      await v1.getTable(fx.XkRetypeV1).insertOne({ id: 1, v: 9007199254740991, d: "1.5" } as never);
      const v2 = new DbSpace(() => new SqliteAdapter(own));
      const sync = await new SchemaSync(v2).run([fx.XkRetypeV2]);
      expect(sync.status).toBe("synced");
      expect(
        own
          .all<{ name: string; type: string }>(`PRAGMA table_info("xk_retype")`)
          .map((c) => [c.name, c.type]),
      ).toEqual([
        ["id", "INTEGER"],
        ["v", "INTEGER"],
        ["d", "REAL"],
      ]);
      const table = v2.getTable(fx.XkRetypeV2);
      await table.insertOne({ id: 2, v: MAX, d: "2.25" } as never);
      expect(await table.findMany({ controls: { $sort: { id: 1 } } } as never)).toEqual([
        { id: 1, v: "9007199254740991", d: "1.5" },
        { id: 2, v: MAX, d: "2.25" },
      ]);
    } finally {
      own.close();
    }
    expect(columnType("xk_entries", "qty")).toBe("INTEGER");
  });
});

describe("[SQLite] BetterSqlite3Driver — bigInts per statement", () => {
  // Why: the statement cache shares one prepared statement per SQL text — the option
  // must follow each call, never leak into the next one.
  it("reads INTEGERs as bigints only on the calls that ask, cached statements included", () => {
    const own = new BetterSqlite3Driver(":memory:");
    try {
      own.exec("CREATE TABLE t (l INTEGER, r REAL)");
      own.run("INSERT INTO t VALUES (?, ?)", [2n ** 63n - 1n, 0.5]);
      const sql = "SELECT l, r FROM t";
      expect(own.all(sql, [], { bigInts: true })).toEqual([{ l: 2n ** 63n - 1n, r: 0.5 }]);
      expect(own.get<{ l: unknown }>(sql)!.l).toBe(Number(2n ** 63n - 1n));
      expect(own.get(sql, [], { bigInts: true })).toEqual({ l: 2n ** 63n - 1n, r: 0.5 });
      const insert = "INSERT INTO t (l) VALUES (?)";
      expect(own.run(insert, [1], { bigInts: true }).lastInsertRowid).toBe(2n);
      expect(own.run(insert, [1]).lastInsertRowid).toBe(3);
    } finally {
      own.close();
    }
  });
});

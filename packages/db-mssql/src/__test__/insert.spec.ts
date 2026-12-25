import { describe, it, expect, beforeAll } from "vite-plus/test";
import { InsertSqlCache } from "@atscript/db-sql-tools";

import { mssqlDialect } from "../dialect";
import { columnlessApart, planInsertMany, planInsertOne, sortByIdentity } from "../insert";
import type { TMssqlInsertTarget } from "../insert";
import { bindTable, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/crud.as");
});

const items: TMssqlInsertTarget = {
  table: "shop.items",
  identity: "id",
  keys: [{ column: "id", type: "BIGINT" }],
  fill: (column) => (column === "at" ? "CAST(5 AS BIGINT)" : "NULL"),
  inserts: new InsertSqlCache(mssqlDialect),
};
const plain: TMssqlInsertTarget = {
  table: "codes",
  keys: [{ column: "code", type: "NVARCHAR(255)" }],
  fill: () => "NULL",
  inserts: new InsertSqlCache(mssqlDialect),
};

/** A generated-identity `insert` of a table keyed by `"id" BIGINT`, its keys OUTPUT INTO a table variable and read back. */
const keyed = (insert: string) =>
  `DECLARE @keys TABLE ("id" BIGINT); ${insert}; SELECT "id" FROM @keys`;

describe("planInsertOne", () => {
  it("OUTPUTs the key INTO a table variable when the identity is left to the server", () => {
    expect(planInsertOne({ a: 1, id: null }, items)).toEqual({
      sql: keyed(`INSERT INTO "shop"."items" ("a") OUTPUT INSERTED."id" INTO @keys VALUES (?)`),
      params: [1],
      at: [0],
      generated: true,
    });
    expect(planInsertOne({}, items).sql).toBe(
      keyed(`INSERT INTO "shop"."items" OUTPUT INSERTED."id" INTO @keys DEFAULT VALUES`),
    );
  });

  it("declares every key column with its type", () => {
    const seq: TMssqlInsertTarget = {
      ...items,
      keys: [
        { column: "tenant", type: "NVARCHAR(255)" },
        { column: "id", type: "BIGINT" },
      ],
    };
    expect(planInsertOne({ tenant: "t" }, seq).sql).toBe(
      `DECLARE @keys TABLE ("tenant" NVARCHAR(255), "id" BIGINT); ` +
        `INSERT INTO "shop"."items" ("tenant") OUTPUT INSERTED."tenant", INSERTED."id" INTO @keys VALUES (?); ` +
        `SELECT "tenant", "id" FROM @keys`,
    );
  });

  it("wraps an explicit identity in IDENTITY_INSERT", () => {
    expect(planInsertOne({ id: 7, a: "x" }, items)).toEqual({
      sql: `SET IDENTITY_INSERT "shop"."items" ON; INSERT INTO "shop"."items" ("id", "a") VALUES (?, ?); SET IDENTITY_INSERT "shop"."items" OFF`,
      params: [7, "x"],
      at: [0],
      generated: false,
    });
  });

  it("writes a plain INSERT without an identity", () => {
    expect(planInsertOne({ code: "c", ok: true }, plain)).toEqual({
      sql: `INSERT INTO "codes" ("code", "ok") VALUES (?, ?)`,
      params: ["c", true],
      at: [0],
      generated: false,
    });
  });
});

describe("planInsertMany", () => {
  it("assigns generated identities in row order: INSERT … SELECT … ORDER BY, left-out cells filled", () => {
    const [statement, ...rest] = planInsertMany(
      [{ a: 1, at: 9 }, { a: 2 }, { id: null, b: "x" }],
      items,
    );
    expect(rest).toEqual([]);
    expect(statement).toEqual({
      sql: keyed(
        `INSERT INTO "shop"."items" ("a", "at", "b") OUTPUT INSERTED."id" INTO @keys ` +
          `SELECT "a", "at", "b" FROM (VALUES (?, ?, NULL, 0), (?, CAST(5 AS BIGINT), NULL, 1), (NULL, CAST(5 AS BIGINT), ?, 2)) ` +
          `AS "_v" ("a", "at", "b", "__as_ord") ORDER BY "__as_ord"`,
      ),
      params: [1, 9, 2, "x"],
      at: [0, 1, 2],
      generated: true,
    });
  });

  it("cuts consecutive runs of explicit and generated identities, in input order", () => {
    const statements = planInsertMany(
      [{ id: 1, a: 1 }, { id: 2, a: 2 }, { a: 3 }, { a: 4 }, { id: 9, a: 5 }],
      items,
    );
    expect(statements.map((s) => [s.sql, s.params, s.at, s.generated])).toEqual([
      [
        `SET IDENTITY_INSERT "shop"."items" ON; INSERT INTO "shop"."items" ("id", "a") VALUES (?, ?), (?, ?); SET IDENTITY_INSERT "shop"."items" OFF`,
        [1, 1, 2, 2],
        [0, 1],
        false,
      ],
      [
        keyed(
          `INSERT INTO "shop"."items" ("a") OUTPUT INSERTED."id" INTO @keys SELECT "a" FROM (VALUES (?, 0), (?, 1)) AS "_v" ("a", "__as_ord") ORDER BY "__as_ord"`,
        ),
        [3, 4],
        [2, 3],
        true,
      ],
      [
        `SET IDENTITY_INSERT "shop"."items" ON; INSERT INTO "shop"."items" ("id", "a") VALUES (?, ?); SET IDENTITY_INSERT "shop"."items" OFF`,
        [9, 5],
        [4],
        false,
      ],
    ]);
  });

  it("fills a left-out cell of an explicit run with DEFAULT", () => {
    const [statement] = planInsertMany([{ id: 1, a: 1 }, { id: 2 }], items);
    expect(statement!.sql).toContain(`VALUES (?, ?), (?, DEFAULT)`);
  });

  it("inserts rows without columns one statement each", () => {
    const statements = planInsertMany([{}, {}, { id: null }], items);
    expect(statements.map((s) => [s.sql, s.at])).toEqual([
      [keyed(`INSERT INTO "shop"."items" OUTPUT INSERTED."id" INTO @keys DEFAULT VALUES`), [0]],
      [keyed(`INSERT INTO "shop"."items" OUTPUT INSERTED."id" INTO @keys DEFAULT VALUES`), [1]],
      [keyed(`INSERT INTO "shop"."items" OUTPUT INSERTED."id" INTO @keys DEFAULT VALUES`), [2]],
    ]);
    expect(planInsertMany([{}, {}], plain).map((s) => s.sql)).toEqual([
      `INSERT INTO "codes" DEFAULT VALUES`,
      `INSERT INTO "codes" DEFAULT VALUES`,
    ]);
  });

  it("chunks at 2,098 parameters and at 1,000 rows", () => {
    const wide = Array.from({ length: 1500 }, (_, i) => ({ code: `c${i}`, label: "x", note: "n" }));
    const byParams = planInsertMany(wide, plain);
    expect(byParams.map((s) => s.params.length)).toEqual([2097, 2097, 306]);
    expect(byParams.map((s) => s.at.length)).toEqual([699, 699, 102]);
    expect(byParams[1]!.at[0]).toBe(699);

    const narrow = Array.from({ length: 2500 }, (_, i) => ({ code: `c${i}` }));
    expect(planInsertMany(narrow, plain).map((s) => s.at.length)).toEqual([1000, 1000, 500]);
    const generated = planInsertMany(
      Array.from({ length: 1001 }, (_, i) => ({ a: i })),
      items,
    );
    expect(generated.map((s) => [s.at.length, s.generated])).toEqual([
      [1000, true],
      [1, true],
    ]);
  });
});

describe("columnlessApart", () => {
  it("makes each row without columns a run of its own, the rows between them one run", () => {
    const run = {
      rows: [{ a: 1 }, { b: 2 }, {}, { id: null }, { a: 3 }],
      at: [0, 1, 2, 3, 4],
      generated: true,
    };
    expect(columnlessApart(run, "id")).toEqual([
      { rows: [{ a: 1 }, { b: 2 }], at: [0, 1], generated: true },
      { rows: [{}], at: [2], generated: true },
      { rows: [{ id: null }], at: [3], generated: true },
      { rows: [{ a: 3 }], at: [4], generated: true },
    ]);
    // a given identity is a column
    const given = { rows: [{ id: 5 }, { id: 6 }], at: [0, 1], generated: false };
    expect(columnlessApart(given, "id")).toEqual([given]);
  });
});

describe("sortByIdentity", () => {
  it("sorts the key rows by their identity as integers, past 2^53 too", () => {
    const rows = [{ id: 10 }, { id: 9 }, { id: "9007199254740993" }, { id: "9007199254740992" }];
    expect(sortByIdentity(rows, "id")).toEqual([
      { id: 9 },
      { id: 10 },
      { id: "9007199254740992" },
      { id: "9007199254740993" },
    ]);
  });
});

describe("the adapter's inserts", () => {
  it("insertOne reports the OUTPUT identity", async () => {
    const { driver, adapter } = bindTable(fx.MsItem, { run: () => ({ rows: [{ id: 41 }] }) });
    expect(await adapter.insertOne({ sku: "a", active: true })).toEqual({ insertedId: 41 });
    expect(driver.calls[0]).toMatchObject({
      via: "pool",
      sql: keyed(
        `INSERT INTO "ms_items" ("sku", "active") OUTPUT INSERTED."id" INTO @keys VALUES (?, ?)`,
      ),
      params: ["a", true],
    });
  });

  it("insertOne of an explicit identity reports it, without OUTPUT", async () => {
    const { driver, adapter } = bindTable(fx.MsItem);
    expect(await adapter.insertOne({ id: 602, sku: "a", active: true })).toEqual({
      insertedId: 602,
    });
    expect(driver.calls[0]!.sql).toMatch(/^SET IDENTITY_INSERT "ms_items" ON; INSERT .* OFF$/);
  });

  it("insertMany maps OUTPUT rows by sorted identity; one statement runs without a transaction", async () => {
    const { driver, adapter } = bindTable(fx.MsItem, {
      // OUTPUT order is not the rows' order
      run: () => ({ rows: [{ id: 12 }, { id: 10 }, { id: 11 }] }),
    });
    const result = await adapter.insertMany([
      { sku: "a", active: true },
      { sku: "b", active: true, createdAt: 5 },
      { sku: "c", active: true },
    ]);
    expect(result).toEqual({ insertedCount: 3, insertedIds: [10, 11, 12] });
    expect(driver.calls).toHaveLength(1);
    expect(driver.calls[0]!.via).toBe("pool");
    expect(driver.calls[0]!.sql).toContain(
      `CAST(DATEDIFF_BIG(MILLISECOND, '19700101', SYSUTCDATETIME()) AS BIGINT)`,
    );
    expect(driver.begun).toEqual([]);
  });

  it("insertMany runs several statements in one transaction; explicit ids come from the rows", async () => {
    const { driver, adapter } = bindTable(fx.MsItem, {
      run: (sql) => (sql.includes("OUTPUT") ? { rows: [{ id: 603 }] } : undefined),
    });
    const result = await adapter.insertMany([
      { id: 602, sku: "a", active: true },
      { sku: "b", active: true },
    ]);
    expect(result.insertedIds).toEqual([602, 603]);
    expect(driver.calls.map((c) => c.via)).toEqual(["tx", "tx"]);
    expect(driver.begun).toHaveLength(1);
    expect(driver.commits()).toBe(1);
  });

  it("a composite key reports every part, the identity from OUTPUT", async () => {
    const { driver, adapter } = bindTable(fx.MsSeq, {
      run: () => ({ rows: [{ tenant: "t", seq: 100 }] }),
    });
    expect(await adapter.insertOne({ tenant: "t", label: "x" })).toEqual({
      insertedId: { tenant: "t", seq: 100 },
    });
    expect(driver.calls[0]!.sql).toBe(
      `DECLARE @keys TABLE ("tenant" NVARCHAR(255), "seq" BIGINT); ` +
        `INSERT INTO "ms_seq" ("tenant", "label") OUTPUT INSERTED."tenant", INSERTED."seq" INTO @keys VALUES (?, ?); ` +
        `SELECT "tenant", "seq" FROM @keys`,
    );
  });

  it("a table without an identity inserts without OUTPUT and reports the row's key", async () => {
    const { driver, adapter } = bindTable(fx.MsCode);
    const result = await adapter.insertMany([
      { code: "a", label: "x" },
      { code: "b", label: "y" },
    ]);
    expect(result.insertedIds).toEqual(["a", "b"]);
    expect(driver.calls[0]!.sql).toBe(
      `INSERT INTO "ms_codes" ("code", "label") VALUES (?, ?), (?, ?)`,
    );
  });
});

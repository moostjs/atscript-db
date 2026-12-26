import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, quiet, recreateMssqlDatabase } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Conflict-ignoring insert against a live SQL Server (READ_COMMITTED_SNAPSHOT
// ON): one optimistic INSERT per group, the stored-key SELECT and the
// survivor INSERT only on a duplicate key, halving only on a race or a value
// equal under the collation; inside a caller's transaction the SELECT first.

const DB = "atscript_p4i_insert_ignore";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;
/** Every statement the adapters log (debug level), for statement counting. */
const statements: string[] = [];
const logger = {
  error() {},
  warn() {},
  log() {},
  info() {},
  debug: (sql: unknown) => void statements.push(String(sql)),
};
const t = (type: unknown): any => space.getTable(type as never);
const item = (id: number, sku: string) => ({ id, sku, qty: 1 });
const ignore = { onConflict: "ignore" } as const;
const sent = () => statements.filter((s) => /^(INSERT|SELECT|SET IDENTITY_INSERT)/.test(s));
const items = () => t(fx.IgItem);
const ids = async () =>
  ((await items().findMany({ filter: {}, controls: { $sort: { id: 1 } } })) as any[]).map(
    (r) => r.id,
  );
const idsBySku = async (table: any) =>
  Object.fromEntries(
    ((await table.findMany({ filter: {}, controls: {} })) as any[]).map((r) => [r.sku, r.id]),
  );

describe.skipIf(!reachable)("[mssql live] insert onConflict: ignore", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/insert-ignore.as");
    const driver = new MssqlDriver(await recreateMssqlDatabase(DB), { logger: quiet });
    space = new DbSpace(
      () => {
        const adapter = new MssqlAdapter(driver);
        adapter.setVerbose(true);
        return adapter;
      },
      { logger, onClose: () => driver.close() },
    );
    const result = await new SchemaSync(space).run(
      [fx.IgItem, fx.IgAuto, fx.IgPrice, fx.IgRenamed, fx.IgPair, fx.IgWide],
      { force: true },
    );
    expect(result.status).toBe("synced");
    await driver.exec(`CREATE UNIQUE INDEX "wide_code_any" ON "ig_wide" ("code")`);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    for (const type of [fx.IgItem, fx.IgAuto, fx.IgPrice, fx.IgRenamed, fx.IgPair, fx.IgWide]) {
      await t(type).deleteMany({});
    }
    statements.length = 0;
  });

  it("a renamed IDENTITY key: inserts without an id get distinct ids", async () => {
    const renamed = t(fx.IgRenamed);
    const a = await renamed.insertOne({ label: "a" });
    const b = await renamed.insertMany([{ label: "b" }, { label: "c" }]);
    const c = await renamed.insertMany([{ label: "d" }], ignore);
    expect(typeof a.insertedId).toBe("number");
    expect(new Set([a.insertedId, ...b.insertedIds, ...c.insertedIds]).size).toBe(4);
  });

  it("all-new, mixed and all-conflict batches", async () => {
    expect(await items().insertMany([item(1, "a"), item(2, "b")], ignore)).toEqual({
      insertedCount: 2,
      insertedIds: [1, 2],
      inserted: [0, 1],
      conflicts: [],
    });
    const mixed = await items().insertMany([item(3, "c"), item(4, "a"), item(2, "z")], ignore);
    expect(mixed).toEqual({ insertedCount: 1, insertedIds: [3], inserted: [0], conflicts: [1, 2] });
    const none = await items().insertMany([item(1, "a")], ignore);
    expect(none).toEqual({ insertedCount: 0, insertedIds: [], inserted: [], conflicts: [0] });
    expect(await ids()).toEqual([1, 2, 3]);
  });

  it("a generated identity and a unique conflict: the ids are the stored ids", async () => {
    const auto = t(fx.IgAuto);
    await auto.insertOne({ sku: "s1", label: "one" });
    const result = await auto.insertMany(
      [
        { sku: "s1", label: "dup" },
        { sku: "s2", label: "two" },
        { sku: "s3", label: "three" },
      ],
      ignore,
    );
    const stored = await idsBySku(auto);
    expect(result.conflicts).toEqual([0]);
    expect(result.insertedIds).toEqual([stored.s2, stored.s3]);
  });

  it("explicit and generated identities mixed: every id is the stored id", async () => {
    const auto = t(fx.IgAuto);
    const ignored = await auto.insertMany(
      [
        { sku: "g1", label: "gen" },
        { id: 200, sku: "e1", label: "explicit" },
        { sku: "g2", label: "gen" },
        { sku: "g1", label: "dup" },
      ],
      ignore,
    );
    const stored = await idsBySku(auto);
    expect(ignored.conflicts).toEqual([3]);
    expect(ignored.insertedIds).toEqual([stored.g1, 200, stored.g2]);
    // the identity moved past the explicit 200
    expect(stored.g2).toBeGreaterThan(200);
  });

  it("a value equal under the collation: the earlier row wins, a later one is skipped", async () => {
    const auto = t(fx.IgAuto);
    const result = await auto.insertMany(
      [
        { sku: "CiWins", label: "earlier, generated" },
        { id: 900, sku: "ciwins", label: "later, explicit" },
      ],
      ignore,
    );
    expect(result.conflicts).toEqual([1]);
    const rows = (await auto.findMany({ filter: { sku: "CiWins" }, controls: {} })) as any[];
    expect(rows.map((r) => r.label)).toEqual(["earlier, generated"]);
  });

  it("'A' against a stored 'a' is skipped, standalone and in a caller's transaction", async () => {
    await items().insertOne(item(1, "a"));
    const alone = await items().insertMany([item(2, "A"), item(3, "c")], ignore);
    expect(alone).toMatchObject({ insertedIds: [3], conflicts: [0] });
    const inTx = await items().dbAdapter.withTransaction(() =>
      items().insertMany([item(5, "e"), item(4, "A")], ignore),
    );
    expect(inTx).toMatchObject({ insertedIds: [5], conflicts: [1] });
    expect(await ids()).toEqual([1, 3, 5]);
  });

  it("inside an outer transaction a skipped row never aborts it", async () => {
    await items().insertMany([item(1, "a")]);
    await items().dbAdapter.withTransaction(async () => {
      const result = await items().insertMany([item(2, "a"), item(3, "c")], ignore);
      expect(result.conflicts).toEqual([0]);
      // the optimistic path too (a failed INSERT ends only itself)
      const optimistic = await items().dbAdapter.insertManyIgnore([item(1, "x"), item(6, "f")], {
        inCallerTransaction: false,
      });
      expect(optimistic).toEqual([null, { insertedId: 6 }]);
      await items().insertOne(item(4, "d"));
    });
    expect(await ids()).toEqual([1, 3, 4, 6]);
  });

  it("a caller's transaction (as-test 108.21): the SELECT first, then the missing rows in key order", async () => {
    await items().insertOne(item(100, "taken-100"));
    statements.length = 0;
    const result = await items().dbAdapter.withTransaction(() =>
      items().insertMany(
        [
          item(104, "s104"),
          item(100, "other"),
          item(101, "taken-100"),
          item(102, "s102"),
          item(102, "s102b"),
          item(103, "s102"),
        ],
        ignore,
      ),
    );
    expect(result).toEqual({
      insertedCount: 2,
      insertedIds: [104, 102],
      inserted: [0, 3],
      conflicts: [1, 2, 4, 5],
    });
    expect(sent()).toEqual([
      `SELECT "id", "sku", "pairA", "pairB" FROM "ig_items" WITH (READCOMMITTED) WHERE "id" IN (?, ?, ?, ?) UNION ALL ` +
        `SELECT "id", "sku", "pairA", "pairB" FROM "ig_items" WITH (READCOMMITTED) WHERE "sku" IN (?, ?, ?, ?)`,
      `INSERT INTO "ig_items" ("id", "sku", "qty") VALUES (?, ?, ?), (?, ?, ?)`,
    ]);
    expect(await ids()).toEqual([100, 102, 104]);
  });

  it("rows without columns started with other writes in a transaction: every write it reports is stored", async () => {
    const wide = t(fx.IgWide);
    const auto = t(fx.IgAuto);
    let reported: any[] = [];
    await auto.getAdapter().withTransaction(async () => {
      reported = await Promise.all([
        wide.insertMany([{}, {}, {}], ignore),
        auto.insertOne({ sku: "x1", label: "x" }),
        auto.insertOne({ sku: "x2", label: "x" }),
      ]);
    });
    // the first NULL code goes in, the others collide with it
    expect(reported[0]).toMatchObject({ insertedCount: 1, inserted: [0], conflicts: [1, 2] });
    expect(await wide.count()).toBe(1);
    expect(Object.keys(await idsBySku(auto)).toSorted()).toEqual(["x1", "x2"]);
  });

  it("an all-new batch is ONE statement", async () => {
    await items().insertMany(
      Array.from({ length: 50 }, (_, i) => item(i + 1, `n${i}`)),
      ignore,
    );
    expect(sent()).toHaveLength(1);
  });

  it("a few duplicates: failed INSERT + SELECT + survivor INSERT, exact result", async () => {
    await items().insertMany([item(1000, "dup1"), item(1001, "dup2")]);
    statements.length = 0;
    const rows = Array.from({ length: 64 }, (_, i) => item(i + 1, `s${i}`));
    rows[10] = item(11, "dup1");
    rows[40] = item(1001, "s40");
    const result = await items().insertMany(rows, ignore);
    expect(result.conflicts).toEqual([10, 40]);
    expect(result.insertedCount).toBe(62);
    expect(result.insertedIds).toEqual(
      rows.map((r) => r.id).filter((id) => id !== 11 && id !== 1001),
    );
    expect(sent().map((s) => s.split(" ")[0])).toEqual(["INSERT", "SELECT", "INSERT"]);
    expect(await items().count({ filter: {}, controls: {} })).toBe(64);
  });

  it("20,000 rows with 3,000 stored duplicates (as-test 108.16): O(1) statements per chunk", async () => {
    await items().insertMany(Array.from({ length: 3000 }, (_, i) => item(2 * i + 1, `old${i}`)));
    statements.length = 0;
    const rows = Array.from({ length: 20_000 }, (_, i) => item(i + 1, `n${i + 1}`));
    const result = await items().insertMany(rows, ignore);
    expect(result.insertedCount).toBe(17_000);
    expect(result.conflicts).toHaveLength(3000);
    expect(result.conflicts[0]).toBe(0);
    // 29 chunks of 699 rows: the 9 holding stored ids take 3 statements, the others one
    expect(sent()).toHaveLength(9 * 3 + 20);
    expect(await items().count({ filter: {}, controls: {} })).toBe(20_000);
  });

  it("a decimal unique key collides by value (1.5 against a stored 1.50)", async () => {
    const prices = t(fx.IgPrice);
    await prices.insertOne({ price: "1.50" });
    const alone = await prices.insertMany([{ price: "1.5" }, { price: "2.25" }], ignore);
    expect(alone.conflicts).toEqual([0]);
    const inTx = await prices.dbAdapter.withTransaction(() =>
      prices.insertMany([{ price: "3" }, { price: "2.250" }], ignore),
    );
    expect(inTx.conflicts).toEqual([1]);
    const stored = (await prices.findMany({
      filter: {},
      controls: { $sort: { price: 1 } },
    })) as any[];
    expect(stored.map((r) => r.price)).toEqual(["1.50", "2.25", "3.00"]);
  });

  it("a composite primary key (as-test 165.11): the ids are the key objects", async () => {
    const pairs = t(fx.IgPair);
    await pairs.insertMany([
      { left: 1, right: "a", label: "A" },
      { left: 1, right: "b", label: "B", code: 7 },
    ]);
    const result = await pairs.insertMany(
      [
        { left: 1, right: "a", label: "dup" },
        { left: 3, right: "c", label: "D" },
        { left: 4, right: "d", label: "same code", code: 7 },
      ],
      ignore,
    );
    expect(result).toMatchObject({ insertedIds: [{ left: 3, right: "c" }], conflicts: [0, 2] });
    const one = await pairs.insertMany([{ left: 1, right: "a", label: "again" }], ignore);
    expect(one.conflicts).toEqual([0]);
  });

  it("NOT NULL still raises and writes nothing", async () => {
    const error = await caught(items().dbAdapter.insertManyIgnore([{ id: 9, sku: "n" }]));
    expect(error.code).not.toBe("CONFLICT");
    await caught(items().dbAdapter.insertManyIgnore([item(8, "m"), { id: 9, sku: "n" }]));
    expect(await ids()).toEqual([]);
  });

  it("the default mode still throws CONFLICT", async () => {
    await items().insertMany([item(1, "a")]);
    await expect(items().insertMany([item(2, "a")])).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vite-plus/test";
import { DbError, isRetryableDbError } from "@atscript/db";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import type { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Row locks of a conflict-ignoring insert inside a caller's transaction, on a
// live SQL Server (READ_COMMITTED_SNAPSHOT ON). A failed duplicate INSERT
// keeps an exclusive lock on the stored row until the transaction ends, so
// in a caller's transaction the stored keys are looked up first (a SELECT
// that takes no lock under RCSI). Each `withTransaction` holds its own pooled
// connection, so two concurrent ones are two sessions.

const DB = "atscript_p4i_ignore_locking";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;
let driver: MssqlDriver;
const t = (type: unknown): any => space.getTable(type as never);
const item = (id: number, sku: string, qty = 1) => ({ id, sku, qty });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const items = () => t(fx.IgItem);
const adapter = (): MssqlAdapter => items().dbAdapter;
/** An UPDATE of row 1 that gives up after 1 s (SET LOCK_TIMEOUT), outside any transaction. */
const impatientUpdate = () =>
  (adapter() as any)
    ._exec()
    .run(`SET LOCK_TIMEOUT 1000; UPDATE "ig_items" SET "qty" = 5 WHERE "id" = 1`);

/** Resolves once `n` callers are waiting on it. */
function barrier(n: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((r) => (release = r));
  return () => {
    if (++arrived === n) release();
    return all;
  };
}

/** A promise plus its resolver. */
function signal(): { wait: Promise<void>; fire: () => void } {
  let fire!: () => void;
  const wait = new Promise<void>((r) => (fire = r));
  return { wait, fire };
}

describe.skipIf(!reachable)("[mssql live] onConflict: ignore row locks", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/insert-ignore.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.IgItem, fx.IgAuto], { force: true });
    expect(result.status).toBe("synced");
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    await items().deleteMany({});
    await t(fx.IgAuto).deleteMany({});
    await items().insertOne(item(1, "a"));
  });

  it("engine behaviour: the optimistic path in a caller's transaction keeps the stored row locked (a retryable LOCK_TIMEOUT)", async () => {
    // `inCallerTransaction: false` forces the optimistic INSERT inside the caller's transaction
    const inserted = signal();
    const release = signal();
    const t1 = adapter().withTransaction(async () => {
      const slots = await adapter().insertManyIgnore([item(1, "a"), item(2, "b")], {
        inCallerTransaction: false,
      });
      expect(slots).toEqual([null, { insertedId: 2 }]);
      inserted.fire();
      await release.wait;
    });
    await inserted.wait;
    const error = await impatientUpdate().catch((e: unknown) => e);
    release.fire();
    await t1;
    expect(error).toBeInstanceOf(DbError);
    expect(error).toMatchObject({ code: "LOCK_TIMEOUT", retryable: true });
    expect(isRetryableDbError(error)).toBe(true);
  });

  it("A: in a caller's transaction the SELECT runs first: the conflicting row is not locked", async () => {
    const inserted = signal();
    const release = signal();
    const t1 = adapter().withTransaction(async () => {
      const r = await items().insertMany([item(1, "a"), item(2, "b")], { onConflict: "ignore" });
      expect(r.conflicts).toEqual([0]);
      inserted.fire();
      await release.wait; // T1 stays open while the update runs
    });
    await inserted.wait;
    const started = Date.now();
    await impatientUpdate();
    expect(Date.now() - started).toBeLessThan(1000);
    release.fire();
    await t1;
  });

  it("A: two transactions ignore-insert the stored row, meet, then both update it: both commit", async () => {
    const meet = barrier(2);
    const run = (newId: number) =>
      adapter().withTransaction(async () => {
        await items().insertMany([item(1, "a"), item(newId, `n${newId}`)], {
          onConflict: "ignore",
        });
        await meet();
        await items().updateOne({ id: 1, qty: newId });
      });
    const results = await Promise.allSettled([run(100), run(101)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const stored = (await items().findMany({
      filter: {},
      controls: { $sort: { id: 1 } },
    })) as any[];
    expect(stored.map((r) => r.id)).toEqual([1, 100, 101]);
    expect([100, 101]).toContain(stored[0].qty);
  });

  it("B: lockConflicts serializes: the second transaction's insert waits for the first to commit", async () => {
    const events: string[] = [];
    const locked = signal();
    const t1 = adapter().withTransaction(async () => {
      const r = await items().insertMany([item(1, "a"), item(2, "b")], {
        onConflict: "ignore",
        lockConflicts: true,
      });
      expect(r.conflicts).toEqual([0]);
      locked.fire();
      await sleep(700);
      await items().updateOne({ id: 1, qty: 10 });
      events.push("t1 done");
    });
    await locked.wait;
    const started = Date.now();
    const t2 = adapter().withTransaction(async () => {
      const r = await items().insertMany([item(1, "a"), item(3, "c")], {
        onConflict: "ignore",
        lockConflicts: true,
      });
      events.push("t2 locked");
      expect(r.conflicts).toEqual([0]);
      expect(r.insertedIds).toEqual([3]);
      await items().updateOne({ id: 1, qty: { $inc: 1 } });
    });
    await Promise.all([t1, t2]);
    expect(events).toEqual(["t1 done", "t2 locked"]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(((await items().findById(1)) as any).qty).toBe(11);
  });

  it("B: only the found keys are locked: an insert next to them goes through, the found row waits", async () => {
    const locked = signal();
    const release = signal();
    const t1 = adapter().withTransaction(async () => {
      // 1 is stored (locked), 9 is new (looked up without a lock, then inserted)
      await items().insertMany([item(1, "a"), item(9, "i")], {
        onConflict: "ignore",
        lockConflicts: true,
      });
      locked.fire();
      await release.wait;
    });
    await locked.wait;
    try {
      const started = Date.now();
      const outcome = await Promise.race([
        items()
          .insertOne(item(5, "e"))
          .then(() => "inserted"),
        sleep(3000).then(() => "blocked"),
      ]);
      expect(outcome).toBe("inserted");
      expect(Date.now() - started).toBeLessThan(2000);
      // …while the found key itself IS locked
      const error = await impatientUpdate().catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "LOCK_TIMEOUT" });
    } finally {
      release.fire();
      await t1;
    }
  });

  it("B: a row hit on a unique field locks the stored row itself, not only its index entry", async () => {
    const locked = signal();
    const release = signal();
    const t1 = adapter().withTransaction(async () => {
      // 7 is new, its sku "a" is row 1's
      const r = await items().insertMany([item(7, "a")], {
        onConflict: "ignore",
        lockConflicts: true,
      });
      expect(r.conflicts).toEqual([0]);
      locked.fire();
      await release.wait;
    });
    await locked.wait;
    try {
      // an UPDATE of another column of row 1 waits
      const error = await impatientUpdate().catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "LOCK_TIMEOUT" });
    } finally {
      release.fire();
      await t1;
    }
  });

  it("a key another transaction inserts but has not committed yet: the INSERT waits, then the row is skipped (race path)", async () => {
    const other = await driver.begin();
    await other.run(`INSERT INTO "ig_items" ("id", "sku", "qty") VALUES (?, ?, ?)`, [9, "late", 1]);
    const t1 = adapter().withTransaction(() =>
      // the SELECT does not see the uncommitted row; the INSERT waits for its lock
      items().insertMany([item(10, "j"), item(9, "late")], { onConflict: "ignore" }),
    );
    await sleep(500);
    await other.commit();
    const r = await t1;
    expect(r).toEqual({ insertedCount: 1, insertedIds: [10], inserted: [0], conflicts: [1] });
  });

  it("explicit ids in a caller's transaction: inserted in key order, ids reported in input order", async () => {
    const r = await adapter().withTransaction(() =>
      items().insertMany([item(5, "e"), item(1, "a"), item(3, "c"), item(4, "d")], {
        onConflict: "ignore",
      }),
    );
    expect(r).toEqual({
      insertedCount: 3,
      insertedIds: [5, 3, 4],
      inserted: [0, 2, 3],
      conflicts: [1],
    });
  });

  it("generated ids in a caller's transaction are the stored ids", async () => {
    const auto = t(fx.IgAuto);
    await auto.insertOne({ sku: "s1", label: "one" });
    const r: any = await adapter().withTransaction(() =>
      auto.insertMany(
        [
          { sku: "s2", label: "two" },
          { sku: "s1", label: "dup" },
          { sku: "s3", label: "three" },
        ],
        { onConflict: "ignore" },
      ),
    );
    const stored = Object.fromEntries(
      ((await auto.findMany({ filter: {}, controls: {} })) as any[]).map((row) => [
        row.sku,
        row.id,
      ]),
    );
    expect(r.conflicts).toEqual([1]);
    expect(r.insertedIds).toEqual([stored.s2, stored.s3]);
  });
});

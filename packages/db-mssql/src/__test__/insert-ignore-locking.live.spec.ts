import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vite-plus/test";
import { DbError, DbSpace, isRetryableDbError } from "@atscript/db";
import type { TDbIsolationLevel } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MssqlDriver } from "../driver/mssql-driver";
import { parseMssqlUrl } from "../driver/url";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, onAzure, openMssqlSpace, quiet } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Row locks of a conflict-ignoring insert inside a caller's transaction, on a
// live SQL Server (READ_COMMITTED_SNAPSHOT ON). A failed duplicate INSERT
// keeps an exclusive lock on the stored row until the transaction ends, so
// in a caller's transaction the stored keys are looked up first (a SELECT
// that takes no lock under RCSI, WITH (READCOMMITTED) at any level). Each
// `withTransaction` holds its own pooled connection, so two concurrent ones
// are two sessions. Lock counts come from `sys.dm_tran_locks`.

const DB = "atscript_p4i_ignore_locking";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;
let driver: MssqlDriver;
let url: string;
const t = (type: unknown): any => space.getTable(type as never);
const item = (id: number, sku: string, qty = 1) => ({ id, sku, qty });
const ignore = { onConflict: "ignore" } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const items = () => t(fx.IgItem);
const pairs = () => t(fx.IgPair);
const adapter = (): MssqlAdapter => items().dbAdapter;
/** An UPDATE of row 1 that gives up after 1 s (SET LOCK_TIMEOUT), outside any transaction. */
const impatientUpdate = () =>
  (adapter() as any)
    ._exec()
    .run(`SET LOCK_TIMEOUT 1000; UPDATE "ig_items" SET "qty" = 5 WHERE "id" = 1`);

/**
 * The row locks (`KEY` locks on the clustered index) of `mode` that the
 * session of the open transaction holds on `table`.
 */
async function rowLocks(table: string, mode: "S" | "X"): Promise<number> {
  const row = await (adapter() as any)
    ._exec()
    .get(
      `SELECT COUNT(*) AS "n" FROM sys.dm_tran_locks WHERE request_session_id = @@SPID ` +
        `AND resource_type = 'KEY' AND request_mode = '${mode}' AND resource_associated_entity_id IN ` +
        `(SELECT hobt_id FROM sys.partitions WHERE object_id = OBJECT_ID('${table}') AND index_id = 1)`,
    );
  return Number(row.n);
}

/** `ig_items` holds exactly rows 1…n (sku `s<id>`). */
async function seedItems(n: number): Promise<void> {
  await items().deleteMany({});
  const rows = Array.from({ length: n }, (_, i) => item(i + 1, `s${i + 1}`));
  for (let i = 0; i < n; i += 500) await items().insertMany(rows.slice(i, i + 500));
}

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
    ({ driver, space, url } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.IgItem, fx.IgAuto, fx.IgPair], {
      force: true,
    });
    expect(result.status).toBe("synced");
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    await items().deleteMany({});
    await t(fx.IgAuto).deleteMany({});
    await pairs().deleteMany({});
    await items().insertOne(item(1, "a"));
  });

  // Azure SQL runs with optimized locking ON: a failed duplicate INSERT keeps
  // no lock on the stored row there, so the other session's UPDATE goes through
  it.skipIf(onAzure)(
    "engine behaviour: the optimistic path in a caller's transaction keeps the stored row locked (a retryable LOCK_TIMEOUT)",
    async () => {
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
    },
  );

  const levels: TDbIsolationLevel[] = ["read committed", "repeatable read"];

  it.each(levels)(
    "A (%s): in a caller's transaction the SELECT runs first: the conflicting row is not locked",
    async (isolation) => {
      const inserted = signal();
      const release = signal();
      const t1 = adapter().withTransaction(
        async () => {
          const r = await items().insertMany([item(1, "a"), item(2, "b")], ignore);
          expect(r.conflicts).toEqual([0]);
          inserted.fire();
          await release.wait; // T1 stays open while the update runs
        },
        { isolation },
      );
      await inserted.wait;
      const started = Date.now();
      try {
        await impatientUpdate();
        expect(Date.now() - started).toBeLessThan(1000);
      } finally {
        release.fire();
        await t1;
      }
    },
  );

  it.each(levels)(
    "A (%s): two transactions ignore-insert the stored row, meet, then both update it: both commit",
    async (isolation) => {
      const meet = barrier(2);
      const run = (newId: number) =>
        adapter().withTransaction(
          async () => {
            await items().insertMany([item(1, "a"), item(newId, `n${newId}`)], ignore);
            await meet();
            await items().updateOne({ id: 1, qty: newId });
          },
          { isolation },
        );
      const results = await Promise.allSettled([run(100), run(101)]);
      expect(results.map((r) => (r.status === "fulfilled" ? "ok" : r.reason?.code))).toEqual([
        "ok",
        "ok",
      ]);
      const stored = (await items().findMany({
        filter: {},
        controls: { $sort: { id: 1 } },
      })) as any[];
      expect(stored.map((r) => r.id)).toEqual([1, 100, 101]);
      expect([100, 101]).toContain(stored[0].qty);
    },
  );

  it("A (repeatable read): the SELECT leaves no share lock: 150 keys against 260 stored rows", async () => {
    await seedItems(260);
    const rows = Array.from({ length: 150 }, (_, i) => item(i + 1, `s${i + 1}`));
    const held = await adapter().withTransaction(
      async () => {
        const r = await items().insertMany(rows, ignore);
        expect(r.conflicts).toHaveLength(150);
        return rowLocks("ig_items", "S");
      },
      { isolation: "repeatable read" },
    );
    expect(held).toBe(0);
  });

  it("B: lockConflicts serializes: the second transaction's insert waits for the first to commit", async () => {
    const events: string[] = [];
    const locked = signal();
    const t1 = adapter().withTransaction(async () => {
      const r = await items().insertMany([item(1, "a"), item(2, "b")], {
        ...ignore,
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
        ...ignore,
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
      await items().insertMany([item(1, "a"), item(9, "i")], { ...ignore, lockConflicts: true });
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

  it("B (repeatable read): two transactions lock the same stored row at once, then update it: no deadlock", async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 5; round++) {
      await items().deleteMany({});
      await items().insertOne(item(1, "a"));
      const start = barrier(2);
      const run = (newId: number) =>
        adapter().withTransaction(
          async () => {
            await start();
            const r = await items().insertMany([item(1, "a"), item(newId, `n${newId}`)], {
              ...ignore,
              lockConflicts: true,
            });
            expect(r.conflicts).toEqual([0]);
            await items().updateOne({ id: 1, qty: { $inc: 1 } });
          },
          { isolation: "repeatable read" },
        );
      const results = await Promise.allSettled([run(100), run(101)]);
      outcomes.push(...results.map((r) => (r.status === "fulfilled" ? "ok" : r.reason?.code)));
      if (results.every((r) => r.status === "fulfilled")) {
        expect(((await items().findById(1)) as any).qty).toBe(3);
      }
    }
    expect(outcomes).toEqual(Array.from({ length: 10 }, () => "ok"));
  });

  // a scan would X-lock every row it passes: the lock read seeks (FORCESEEK)
  for (const [stored, hits] of [
    [260, 50],
    [260, 150],
    [300, 250], // past 200 keys: one OPENJSON list
  ] as const) {
    it(`B: lockConflicts X-locks only the rows it hits: ${hits} of ${stored} stored rows`, async () => {
      await seedItems(stored);
      const rows = Array.from({ length: hits }, (_, i) => item(i + 1, `s${i + 1}`));
      const held = await adapter().withTransaction(async () => {
        const r = await items().insertMany(rows, { ...ignore, lockConflicts: true });
        expect(r.conflicts).toHaveLength(hits);
        return rowLocks("ig_items", "X");
      });
      expect(held).toBe(hits);
    });
  }

  it("B: lockConflicts X-locks only the rows it hits on a composite primary key: 20 of 260 stored pairs", async () => {
    const all = Array.from({ length: 260 }, (_, i) => ({
      left: i % 10,
      right: `r${i}`,
      label: "x",
    }));
    await pairs().insertMany(all);
    const held = await adapter().withTransaction(async () => {
      const r = await pairs().insertMany(all.slice(0, 20), { ...ignore, lockConflicts: true });
      expect(r.conflicts).toHaveLength(20);
      return rowLocks("ig_pairs", "X");
    });
    expect(held).toBe(20);
  });

  it.each(["A", "a "])(
    "B: lockConflicts locks a stored row equal to the input only under the collation (%j vs 'a')",
    async (sku) => {
      const locked = signal();
      const release = signal();
      const t1 = adapter().withTransaction(async () => {
        const r = await items().insertMany([item(7, sku)], { ...ignore, lockConflicts: true });
        expect(r.conflicts).toEqual([0]);
        locked.fire();
        await release.wait;
      });
      await locked.wait;
      try {
        const error = await impatientUpdate().catch((e: unknown) => e);
        expect(error).toMatchObject({ code: "LOCK_TIMEOUT" });
      } finally {
        release.fire();
        await t1;
      }
    },
  );

  it("B: a row hit on a unique field locks the stored row itself, not only its index entry", async () => {
    const locked = signal();
    const release = signal();
    const t1 = adapter().withTransaction(async () => {
      // 7 is new, its sku "a" is row 1's
      const r = await items().insertMany([item(7, "a")], { ...ignore, lockConflicts: true });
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
      items().insertMany([item(10, "j"), item(9, "late")], ignore),
    );
    await sleep(500);
    await other.commit();
    const r = await t1;
    expect(r).toEqual({ insertedCount: 1, insertedIds: [10], inserted: [0], conflicts: [1] });
  });

  it("explicit ids in a caller's transaction: inserted in key order, ids reported in input order", async () => {
    const r = await adapter().withTransaction(() =>
      items().insertMany([item(5, "e"), item(1, "a"), item(3, "c"), item(4, "d")], ignore),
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
        ignore,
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

  it("XACT_ABORT ON (an application's pool): a conflict that ended the transaction is thrown, nothing written", async () => {
    // 'A' passes the exact pre-check (stored 'a'), and its INSERT fails with
    // 2601: the server rolls the whole transaction back
    const config = parseMssqlUrl(url);
    const xaDriver = new MssqlDriver(
      { ...config, options: { ...(config.options as object), abortTransactionOnError: true } },
      { logger: quiet },
    );
    const xaSpace = new DbSpace(() => new MssqlAdapter(xaDriver), {
      onClose: () => xaDriver.close(),
    });
    try {
      const xaItems: any = xaSpace.getTable(fx.IgItem as never);
      const inCaller = await xaItems.dbAdapter
        .withTransaction(() => xaItems.insertMany([item(7, "A"), item(8, "z")], ignore))
        .catch((e: unknown) => e);
      expect(inCaller).toBeInstanceOf(DbError);
      expect(inCaller).toMatchObject({ code: "CONFLICT" });
      const standalone = await xaItems
        .insertMany([item(9, "A"), item(10, "q"), item(11, "r")], ignore)
        .catch((e: unknown) => e);
      expect(standalone).toMatchObject({ code: "CONFLICT" });
      const stored = (await items().findMany({ filter: {}, controls: {} })) as any[];
      expect(stored.map((row) => row.id)).toEqual([1]);
    } finally {
      await xaSpace.close();
    }
  });
});

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import type { DbError, DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MssqlDriver } from "../driver/mssql-driver";
import type { MssqlAdapter } from "../mssql-adapter";
import { LEVEL_SQL, dropMssqlDatabase, mssqlReachable, openMssqlSpace, quiet } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Transactions of the adapter against a live SQL Server: commit and
// rollback, the three levels (the pooled session never leaves READ
// COMMITTED), a failed statement that ends the transaction on the server,
// a deadlock victim, statements started together (they run one after the
// other on the transaction's connection, and none once it is over).

const DB = "atscript_1b_transactions";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;
let url: string;
let codes: any;
let categories: any;
let adapter: MssqlAdapter;

/** The isolation level of the session a statement outside a transaction runs on. */
const level = async (): Promise<number> =>
  (await (adapter as any).driver.get(LEVEL_SQL)).iso as number;

describe.skipIf(!reachable)("[mssql live] transactions", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/crud.as");
    // one pooled connection: every statement outside a transaction runs on the session a transaction used
    ({ space, url } = await openMssqlSpace(DB, { max: 1 }));
    const result = await new SchemaSync(space).run([fx.MsCode, fx.MsCategory, fx.MsItem], {
      force: true,
    });
    expect(result.status).toBe("synced");
    codes = space.getTable(fx.MsCode);
    categories = space.getTable(fx.MsCategory);
    adapter = codes.getAdapter();
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    await codes.deleteMany({});
    await categories.deleteMany({});
  });

  /** The codes stored, in order. */
  const storedCodes = async () =>
    ((await codes.findMany({ filter: {}, controls: { $sort: { code: 1 } } })) as any[]).map(
      (r) => r.code,
    );

  it("commits several writes together; rolls them all back on a failure", async () => {
    await adapter.withTransaction(async () => {
      await codes.insertOne({ code: "a", label: "1" });
      await codes.insertOne({ code: "b", label: "2" });
    });
    expect(await codes.count()).toBe(2);
    const error = await caught(
      adapter.withTransaction(async () => {
        await codes.insertOne({ code: "c", label: "3" });
        await codes.insertOne({ code: "a", label: "dup" });
      }),
    );
    expect(error.code).toBe("CONFLICT");
    expect(await codes.count()).toBe(2);
  });

  it("each level reads in its transaction; the session is back at READ COMMITTED after", async () => {
    for (const isolation of ["read committed", "repeatable read", "serializable"] as const) {
      await adapter.withTransaction(
        async () => {
          await codes.insertOne({ code: isolation, label: "x" });
          expect(await codes.count({ filter: { code: isolation } })).toBe(1);
        },
        { isolation },
      );
      expect(await level()).toBe(2);
    }
    await expect(
      adapter.withTransaction(
        async () => {
          await codes.insertOne({ code: "z", label: "x" });
          throw new Error("rollback");
        },
        { isolation: "serializable" },
      ),
    ).rejects.toThrow("rollback");
    expect(await level()).toBe(2);
    expect(await codes.count({ filter: { code: "z" } })).toBe(0);
  });

  it("a conversion error ends the transaction on the server: INVALID_QUERY, nothing kept", async () => {
    const error = await caught(
      adapter.withTransaction(async () => {
        await codes.insertOne({ code: "k", label: "x" });
        // a text comparand against an INT key that does not convert (245)
        await space
          .getTable(fx.MsCategory)
          .getAdapter()
          .findMany({
            filter: { id: "not a number" },
            controls: {},
          });
      }),
    );
    expect(error.code).toBe("INVALID_QUERY");
    expect(await codes.count({ filter: { code: "k" } })).toBe(0);
  });

  it("a multi-chunk insertMany joins the caller's transaction", async () => {
    await expect(
      adapter.withTransaction(async () => {
        await codes.insertMany(
          Array.from({ length: 1500 }, (_, i) => ({ code: `m${i}`, label: "x", note: "n" })),
        );
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await codes.count()).toBe(0);
  });

  it("a deadlock victim caught in withTransaction: every later statement and the COMMIT answer DEADLOCK", async () => {
    await codes.insertMany([
      { code: "d1", label: "x" },
      { code: "d2", label: "x" },
    ]);
    const other = new MssqlDriver(url, { logger: quiet });
    try {
      const rival = await other.begin();
      const seen: string[] = [];
      const error = await caught(
        adapter.withTransaction(async () => {
          await codes.updateOne({ code: "d1", label: "mine" });
          await rival.run(`UPDATE "ms_codes" SET "label" = N'rival' WHERE "code" = N'd2'`);
          const blocked = caught(codes.updateOne({ code: "d2", label: "mine" }));
          await new Promise((resolve) => setTimeout(resolve, 300));
          // closes the cycle, and is not the victim
          const closing = rival.run(
            `SET DEADLOCK_PRIORITY HIGH; UPDATE "ms_codes" SET "label" = N'rival' WHERE "code" = N'd1'`,
          );
          seen.push((await blocked).code);
          await closing;
          seen.push((await caught(codes.findMany({ filter: {}, controls: {} }))).code);
          seen.push((await caught(codes.insertOne({ code: "d3", label: "x" }))).code);
          seen.push((await caught(codes.updateOne({ code: "d1", label: "again" }))).code);
        }),
      );
      await rival.commit();
      expect(seen).toEqual(["DEADLOCK", "DEADLOCK", "DEADLOCK", "DEADLOCK"]);
      expect(error.code).toBe("DEADLOCK");
      expect(
        ((await codes.findMany({ filter: {}, controls: { $sort: { code: 1 } } })) as any[]).map(
          (r) => [r.code, r.label],
        ),
      ).toEqual([
        ["d1", "rival"],
        ["d2", "rival"],
      ]);
    } finally {
      await other.close();
    }
  });

  it("writes started together run one after the other in it, on two tables", async () => {
    await adapter.withTransaction(() =>
      Promise.all([
        codes.insertOne({ code: "t1", label: "x" }),
        codes.insertOne({ code: "t2", label: "x" }),
        categories.insertOne({ id: 1, name: "c" }),
      ]),
    );
    expect(await storedCodes()).toEqual(["t1", "t2"]);
    expect(await categories.count()).toBe(1);
  });

  it("writes started with a deadlock victim, or queued behind it: none is stored, the queued ones answer DEADLOCK", async () => {
    await codes.insertMany([
      { code: "d1", label: "x" },
      { code: "d2", label: "x" },
    ]);
    const other = new MssqlDriver(url, { logger: quiet });
    /**
     * A transaction whose update of d2 waits for the rival's lock and is then
     * chosen the deadlock victim: `withIt()` starts with that update,
     * `behind()` once it waits. The outcome of each, after the asserts.
     */
    const deadlocked = async (
      withIt: () => Promise<unknown>[],
      behind: () => Promise<unknown>[],
    ) => {
      const rival = await other.begin();
      let settled: PromiseSettledResult<unknown>[][] = [];
      const error = await caught(
        adapter.withTransaction(async () => {
          await codes.updateOne({ code: "d1", label: "mine" });
          await rival.run(`UPDATE "ms_codes" SET "label" = N'rival' WHERE "code" = N'd2'`);
          const started = Promise.allSettled([
            codes.updateOne({ code: "d2", label: "mine" }),
            ...withIt(),
          ]);
          // it waits for the rival's lock
          await new Promise((resolve) => setTimeout(resolve, 300));
          const queued = Promise.allSettled(behind());
          const closing = rival.run(
            `SET DEADLOCK_PRIORITY HIGH; UPDATE "ms_codes" SET "label" = N'rival' WHERE "code" = N'd1'`,
          );
          settled = [await started, await queued];
          await closing;
        }),
      );
      await rival.commit();
      expect(error.code).toBe("DEADLOCK");
      expect(await storedCodes()).toEqual(["d1", "d2"]);
      expect(await categories.count()).toBe(0);
      await codes.updateMany({}, { label: "x" });
      return settled.map((round) =>
        round.map((s) => (s.status === "rejected" ? (s.reason as DbError).code : "ran, undone")),
      );
    };
    try {
      // started together: one may run before the victim (in the transaction, undone with it)
      const [together] = await deadlocked(
        () => [
          codes.insertOne({ code: "q1", label: "x" }),
          categories.insertOne({ id: 2, name: "q2" }),
        ],
        () => [],
      );
      expect(together[0]).toBe("DEADLOCK");
      for (const outcome of together) expect(["DEADLOCK", "ran, undone"]).toContain(outcome);
      // queued behind it
      const [, queued] = await deadlocked(
        () => [],
        () => [
          codes.insertOne({ code: "q3", label: "x" }),
          categories.insertOne({ id: 4, name: "q4" }),
          codes.findMany({ filter: {}, controls: {} }),
        ],
      );
      expect(queued).toEqual(["DEADLOCK", "DEADLOCK", "DEADLOCK"]);
    } finally {
      await other.close();
    }
  });

  it("writes waiting behind a refused one: not stored, those that never ran say the transaction is over", async () => {
    await codes.insertOne({ code: "used", label: "x" });
    let writes: Promise<unknown>[] = [];
    const run = adapter.withTransaction(() => {
      writes = [
        codes.insertOne({ code: "used", label: "again" }),
        ...["w1", "w2", "w3"].map((code) => codes.insertOne({ code, label: "waits" })),
        categories.insertOne({ id: 3, name: "waits" }),
      ];
      return Promise.all(writes);
    });
    await expect(run).rejects.toMatchObject({ code: "CONFLICT" });
    const settled = await Promise.allSettled(writes);
    // (late ones would arrive by now)
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await storedCodes()).toEqual(["used"]);
    expect(await categories.count()).toBe(0);
    // one that ran before the ROLLBACK was undone by it; the others never ran
    const never = settled.slice(1).filter((s) => s.status === "rejected");
    expect(never.length).toBeGreaterThan(0);
    for (const s of never) {
      expect((s as PromiseRejectedResult).reason).toMatchObject({
        message: "The transaction has already ended",
      });
    }
    // a refused write caught on its own leaves the transaction open
    await adapter.withTransaction(async () => {
      await codes.insertOne({ code: "used", label: "again" }).catch(() => undefined);
      await codes.insertOne({ code: "e", label: "x" });
    });
    expect(await storedCodes()).toEqual(["e", "used"]);
  });
});

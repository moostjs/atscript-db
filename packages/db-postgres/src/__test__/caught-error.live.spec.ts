import { DbSpace } from "@atscript/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DB = "caught_error";
const reachable = await pgReachable();

let driver: PgDriver;
let t: any;

beforeAll(async () => {
  if (!reachable) return;
  await prepareFixtures();
  const fx = (await import("./fixtures/constraint-errors.as")) as any;
  driver = new PgDriver(await recreatePgDatabase(DB));
  t = new DbSpace(() => new PostgresAdapter(driver)).getTable(fx.CeHousehold);
  await t.ensureTable();
  await t.insertOne({ id: 1, name: "a" });
});

afterAll(async () => {
  if (!reachable) return;
  await driver.close();
  await dropPgDatabase(DB);
});

describe.skipIf(!reachable)("[pg live] an error caught inside a transaction", () => {
  it("as the last call: withTransaction fails instead of losing the writes silently", async () => {
    const run = t.getAdapter().withTransaction(async () => {
      await t.insertOne({ id: 2, name: "b" });
      await t.insertOne({ id: 1, name: "again" }).catch(() => {});
      return "stored";
    });
    await expect(run).rejects.toThrow(/was not stored: an error in it was caught/);
    await expect(run).rejects.toMatchObject({ cause: { code: "23505" } });
    expect(await t.count({ filter: {} })).toBe(1);
    // The connection goes back to the pool and works.
    await t.getAdapter().withTransaction(() => t.insertOne({ id: 3, name: "c" }));
    expect(await t.count({ filter: {} })).toBe(2);
  });

  it("a deadlock can be tried again", async () => {
    await t.insertMany([
      { id: 11, name: "a" },
      { id: 12, name: "b" },
    ]);
    let release!: () => void;
    const ready = new Promise<void>((resolve) => (release = resolve));
    let locked = 0;
    const work = (own: number, other: number) =>
      t.getAdapter().withTransaction(async () => {
        await t.updateOne({ id: own, name: `by ${own}` });
        if (++locked === 2) release();
        await ready;
        await t.updateOne({ id: other, name: `by ${own}` }).catch(() => {});
        // Refused, because the transaction is over: not the cause of anything.
        await t.count({ filter: {} }).catch(() => {});
      });
    const results = await Promise.allSettled([work(11, 12), work(12, 11)]);
    const failed = results.filter((r) => r.status === "rejected");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toMatchObject({ code: "DEADLOCK", retryable: true });
  });

  it("conflicts that the insert itself ignores do not end it", async () => {
    await t.getAdapter().withTransaction(async () => {
      await t.insertOne({ id: 1, name: "again" }, { onConflict: "ignore" });
      await t.insertOne({ id: 4, name: "d" });
    });
    expect(await t.count({ filter: { id: 4 } })).toBe(1);
  });
});

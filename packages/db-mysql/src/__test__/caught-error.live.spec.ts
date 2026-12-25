import { DbError, DbSpace } from "@atscript/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { Mysql2Driver } from "../mysql2-driver";
import { MysqlAdapter } from "../mysql-adapter";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DB = "caught_error";
const reachable = await mysqlReachable();

let driver: Mysql2Driver;
let t: any;

beforeAll(async () => {
  if (!reachable) return;
  await prepareFixtures();
  const fx = (await import("./fixtures/constraint-errors.as")) as any;
  driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
  t = new DbSpace(() => new MysqlAdapter(driver)).getTable(fx.CeHousehold);
  await t.ensureTable();
  await t.insertMany([
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);
});

afterAll(async () => {
  if (!reachable) return;
  await driver.close();
  await dropMysqlDatabase(DB);
});

describe.skipIf(!reachable)("[mysql live] an error caught inside a transaction", () => {
  it("a deadlock ends it: later calls and the end throw it again, nothing is stored", async () => {
    const work = (own: number, other: number, after: boolean, bothLocked: () => Promise<void>) =>
      t.getAdapter().withTransaction(async () => {
        await t.updateOne({ id: own, name: `by ${own}` });
        await bothLocked();
        await t.updateOne({ id: other, name: `by ${own}` }).catch(() => {});
        if (after) await t.insertOne({ id: 10 + own, name: "after" }).catch(() => {});
      });

    for (const after of [true, false]) {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => (release = resolve));
      let locked = 0;
      const both = () => {
        if (++locked === 2) release();
        return ready;
      };
      const results = await Promise.allSettled([work(1, 2, after, both), work(2, 1, after, both)]);
      const lost = results.findIndex((r) => r.status === "rejected");
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      const { reason } = results[lost] as PromiseRejectedResult;
      expect(reason).toBeInstanceOf(DbError);
      expect(reason).toMatchObject({ code: "DEADLOCK", retryable: true });
      // The winner's writes are there, none of the other one's.
      const rows = await t.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
      const winner = lost === 0 ? 2 : 1;
      expect(rows.map((r: any) => r.name)).toEqual([
        `by ${winner}`,
        `by ${winner}`,
        ...(after ? ["after"] : []),
      ]);
      await t.deleteMany({ id: { $gt: 2 } });
    }
    // The connections work again.
    await t.getAdapter().withTransaction(() => t.updateOne({ id: 1, name: "a" }));
  });

  it("another refused write leaves it open", async () => {
    await t.getAdapter().withTransaction(async () => {
      await t.insertOne({ id: 1, name: "again" }).catch(() => {});
      await t.insertOne({ id: 5, name: "e" });
    });
    expect(await t.count({ filter: { id: 5 } })).toBe(1);
  });
});

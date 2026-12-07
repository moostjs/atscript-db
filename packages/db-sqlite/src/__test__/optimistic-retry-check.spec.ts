import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vite-plus/test";
import { AtscriptDbTable, withOptimisticRetry } from "@atscript/db";
import type { TDbWriteCheckContext } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";

import { prepareFixtures } from "./test-utils";

let OccDoc: any;

/**
 * A cross-field rule (`mode: "owned"` needs an `owner`) on a `merge` block: only
 * the stored post-image can be judged — a merged block keeps the children a
 * patch did not send. `withOptimisticRetry` passes `check` to its updateOne,
 * so the rule runs on the stored row inside the write's transaction.
 */
describe("withOptimisticRetry with a post-write check", () => {
  let driver: BetterSqlite3Driver;
  let table: AtscriptDbTable;

  beforeAll(async () => {
    await prepareFixtures();
    OccDoc = (await import("./fixtures/occ-check.as")).OccDoc;
  });

  beforeEach(async () => {
    driver = new BetterSqlite3Driver(":memory:");
    table = new AtscriptDbTable(OccDoc, new SqliteAdapter(driver));
    await table.ensureTable();
    await table.insertMany([
      { id: 1, rules: { owner: "ann" } },
      { id: 2, rules: {} },
    ] as any);
  });

  afterEach(() => driver.close());

  /** Every written row with `mode: "owned"` has an `owner` — counted in the stored rows. */
  const ownedNeedsOwner = async (ctx: TDbWriteCheckContext) => {
    const broken = await ctx.count({
      $and: [{ $or: [...ctx.filters] }, { "rules.mode": "owned" }, { "rules.owner": null }],
    });
    if (broken > 0) throw new Error("owned needs an owner");
  };
  const row = async (id: number) => (await table.findOne({ filter: { id }, controls: {} })) as any;

  it("passes on the merged row: the owner the patch did not send is still stored", async () => {
    await withOptimisticRetry(table, { id: 1 }, () => ({ rules: { mode: "owned" } }), {
      check: ownedNeedsOwner,
    });
    expect(await row(1)).toMatchObject({ version: 1, rules: { mode: "owned", owner: "ann" } });
  });

  it("rolls the write back when the stored row breaks the rule", async () => {
    await expect(
      withOptimisticRetry(table, { id: 2 }, () => ({ rules: { mode: "owned" } }), {
        check: ownedNeedsOwner,
      }),
    ).rejects.toThrow("owned needs an owner");
    const stored = await row(2);
    expect(stored.version).toBe(0);
    expect(stored.rules.mode ?? null).toBeNull();
  });
});

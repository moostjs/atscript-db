import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { MssqlAdapter } from "../mssql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/crud.as");
});

function bind(type: unknown) {
  const driver = createMockDriver({ run: () => ({ affectedRows: 2 }) });
  const space = new DbSpace(() => new MssqlAdapter(driver));
  const table = space.getTable(type as any);
  void table.fieldDescriptors; // builds the metadata (the adapter hooks run)
  const adapter = table.getAdapter() as MssqlAdapter;
  const last = () => driver.calls.at(-1)!;
  return { driver, adapter, last };
}

describe("updateOne / deleteOne", () => {
  it("an exact key is a plain UPDATE with the version bump and compare-and-set", async () => {
    const { adapter, last } = bind(fx.MsOrder);
    const result = await adapter.updateOne({ id: 5 }, { note: "n" }, undefined, 3);
    expect(result).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect(last()).toMatchObject({
      sql: `UPDATE "ms_shop"."ms_orders" SET "note" = ?, "version" = "version" + 1 WHERE "id" = ? AND "version" = ?`,
      params: ["n", 5, 3],
    });
  });

  it("any other filter updates the first match through a TOP (1) CTE, its params first", async () => {
    const { adapter, last } = bind(fx.MsOrder);
    await adapter.updateOne({ note: "a" }, { note: "b" }, { inc: { categoryId: 1 } }, 3);
    expect(last()).toMatchObject({
      sql:
        `WITH "_w" AS (SELECT TOP (1) * FROM "ms_shop"."ms_orders" WHERE "note" = ?) ` +
        `UPDATE "_w" SET "note" = ?, "categoryId" = COALESCE("categoryId", 0) + ?, "version" = "version" + 1 WHERE 1=1 AND "version" = ?`,
      params: ["a", "b", 1, 3],
    });
  });

  it("keeps the IDENTITY column out of SET (replace passes the id along)", async () => {
    const { adapter, last } = bind(fx.MsItem);
    await adapter.replaceOne({ id: 5 }, { id: 5, sku: "s", active: true });
    expect(last().sql).toBe(
      `UPDATE "ms_items" SET "sku" = ?, "active" = ?, "title" = ?, "price" = ?, "createdAt" = DEFAULT, "code" = ?, "rank" = ?, "categoryId" = ? WHERE "id" = ?`,
    );
    expect(last().params).toEqual(["s", true, null, null, null, null, null, 5]);
  });

  it("replace keeps the `keep` columns as stored", async () => {
    const { adapter, last } = bind(fx.MsItem);
    await adapter.replaceOne({ id: 5 }, { sku: "s", active: true }, undefined, {
      keep: ["title", "createdAt"],
    });
    expect(last().sql).not.toContain(`"title"`);
    expect(last().sql).not.toContain(`"createdAt"`);
  });

  it("deleteOne: a plain DELETE on an exact key, else a TOP (1) CTE", async () => {
    const { adapter, driver } = bind(fx.MsItem);
    expect(await adapter.deleteOne({ id: 5 })).toEqual({ deletedCount: 2 });
    await adapter.deleteOne({ sku: "x" });
    expect(driver.calls.map((c) => [c.sql, c.params])).toEqual([
      [`DELETE FROM "ms_items" WHERE "id" = ?`, [5]],
      [
        `WITH "_w" AS (SELECT TOP (1) * FROM "ms_items" WHERE "sku" = ?) DELETE FROM "_w" WHERE 1=1`,
        ["x"],
      ],
    ]);
  });
});

describe("updateMany / deleteMany", () => {
  it("unbounded: plain statements", async () => {
    const { adapter, driver } = bind(fx.MsItem);
    await adapter.updateMany({ active: true }, { id: 9, title: "t" });
    await adapter.deleteMany({ active: false });
    expect(driver.calls.map((c) => [c.sql, c.params])).toEqual([
      [`UPDATE "ms_items" SET "title" = ? WHERE "active" = ?`, ["t", true]],
      [`DELETE FROM "ms_items" WHERE "active" = ?`, [false]],
    ]);
  });

  it("bounded: TOP (n) with the ORDER BY and its NULL placement inside the CTE", async () => {
    const { adapter, driver } = bind(fx.MsItem);
    const limit = {
      limit: 5,
      sort: { rank: 1 as const, id: -1 as const },
      nulls: { rank: "last" as const },
    };
    await adapter.updateMany({ active: true }, { title: "t" }, undefined, { limit });
    await adapter.deleteMany({ active: true }, { limit });
    const order = `CASE WHEN "rank" IS NULL THEN 1 ELSE 0 END ASC, "rank" ASC, "id" DESC`;
    expect(driver.calls.map((c) => [c.sql, c.params])).toEqual([
      [
        `WITH "_w" AS (SELECT TOP (5) * FROM "ms_items" WHERE "active" = ? ORDER BY ${order}) UPDATE "_w" SET "title" = ? WHERE 1=1`,
        [true, "t"],
      ],
      [
        `WITH "_w" AS (SELECT TOP (5) * FROM "ms_items" WHERE "active" = ? ORDER BY ${order}) DELETE FROM "_w" WHERE 1=1`,
        [true],
      ],
    ]);
  });

  it("replaceMany adds the @db.onUpdate.inc counters", async () => {
    const { adapter, last } = bind(fx.MsOrder);
    await adapter.replaceMany({ note: "a" }, { note: "b" });
    expect(last().sql).toBe(
      `UPDATE "ms_shop"."ms_orders" SET "note" = ?, "version" = "version" + 1 WHERE "note" = ?`,
    );
  });
});

describe("decimal comparands", () => {
  it("cast to the comparand's own scale, not the column's", async () => {
    const { adapter, last } = bind(fx.MsItem);
    await adapter.deleteMany({ price: { $gt: "1.005" } });
    expect(last()).toMatchObject({
      sql: `DELETE FROM "ms_items" WHERE "price" > CAST(? AS DECIMAL(38, 3))`,
      params: ["1.005"],
    });
  });
});

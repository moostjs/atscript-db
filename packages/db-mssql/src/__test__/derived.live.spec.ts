import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// `@db.column.derived` fields are persisted computed columns over a JSON leaf
// (`TRY_CAST(JSON_VALUE(…) AS <type>) PERSISTED`): created with the table,
// added to a populated one, rebuilt on a path or type change, renamed, turned
// into a stored column and back, dropped; the JSON column they read renamed.
// A unique derived field that may be empty allows one empty value (rule 20).
// JSON leaves are read by their JSON type on 2025, lax on 2022 (rule 23);
// derived text is NVARCHAR(4000) (rule 24): a column still 255 wide is
// rebuilt, an indexed value over 1,700 bytes is refused when written.

const DB = "atscript_p2_derived";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let src: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);

/** Syncs `types`, expecting success, then a forced plan with nothing to do. */
async function syncTo(types: unknown[]): Promise<void> {
  expectSynced(await new SchemaSync(space).run(types as any[], { force: true }));
  await expectInSync(space, types);
}

/** Whether `column` of `tableName` is a computed column (`undefined`: no such column). */
async function computed(tableName: string, column: string): Promise<boolean | undefined> {
  const row = await driver.get<{ c: boolean }>(
    `SELECT is_computed AS "c" FROM sys.columns WHERE object_id = OBJECT_ID(?) AND name = ?`,
    [tableName, column],
  );
  return row?.c;
}

describe.skipIf(!reachable)("[mssql live] derived columns", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/derived.as");
    src = await import("./fixtures/derived-source.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("creates the computed columns with the table; reads and filters them", async () => {
    await syncTo([fx.DvOrder]);
    const orders = table(fx.DvOrder);
    await orders.insertOne({
      id: 1,
      status: "new",
      payload: { customer: { id: "c1", vip: true, tier: "Gold" }, total: 12.5 },
      meta: { region: "eu" },
    });
    await orders.insertOne({
      id: 2,
      status: "new",
      payload: { customer: { id: "c2", vip: false }, total: 3 },
    });
    expect(await orders.findOne({ filter: { id: 1 }, controls: {} })).toMatchObject({
      customerId: "c1",
      vip: true,
      amount: 12.5,
      region: "eu",
      tier: "Gold",
    });
    const two = await orders.findOne({ filter: { id: 2 }, controls: {} });
    expect(two).toMatchObject({ customerId: "c2", vip: false, amount: 3 });
    expect(two.region ?? null).toBeNull();
    // the nocase collation of `tier`
    expect(
      (await orders.findMany({ filter: { tier: "gold" }, controls: {} })).map((r: any) => r.id),
    ).toEqual([1]);
    expect(await computed("dv_orders", "region_code")).toBe(true);
  });

  it("rule 20: a unique derived field that may be empty allows one empty value", async () => {
    const filter = await driver.get<{ f: string | null }>(
      `SELECT filter_definition AS "f" FROM sys.indexes WHERE object_id = OBJECT_ID(N'dv_orders') AND is_unique = 1 AND is_primary_key = 0`,
    );
    expect(filter?.f).toBeNull();
    await expect(
      table(fx.DvOrder).insertOne({
        id: 3,
        status: "new",
        payload: { customer: { id: "c3", vip: false }, total: 1 },
      }),
    ).rejects.toThrow();
    await expect(
      table(fx.DvOrder).insertOne({
        id: 4,
        status: "new",
        payload: { customer: { id: "c4", vip: false }, total: 1 },
        meta: { region: "eu" },
      }),
    ).rejects.toThrow();
  });

  // WHY: rule 23 — rows written by other programs may hold another JSON type than the model
  // declares; 2025 reads such a leaf as null (as the other databases do), 2022 converts it.
  it("rule 23: a leaf of another JSON type reads null on 2025, converts on 2022", async () => {
    const typed = (await driver.serverInfo()).compatibilityLevel >= 170;
    await driver.exec(
      `INSERT INTO "dv_orders" ("id", "status", "payload", "meta_json") VALUES ` +
        `(10, N'raw', N'{"customer":{"id":5,"vip":"true","tier":true},"total":"5"}', N'{"region":"r10"}')`,
    );
    const row = await table(fx.DvOrder).findOne({ filter: { id: 10 }, controls: {} });
    expect([row.customerId, row.vip, row.amount, row.tier].map((v: unknown) => v ?? null)).toEqual(
      typed ? [null, null, null, null] : ["5", true, 5, "true"],
    );
    expect(row.region).toBe("r10");
    await table(fx.DvOrder).deleteOne(10);
  });

  // WHY: rule 24 — at NVARCHAR(255) SQL Server's TRY_CAST cut a longer leaf silently.
  it("rule 24: derived text holds 4,000 characters; an indexed one over 1,700 bytes is refused", async () => {
    const orders = table(fx.DvOrder);
    const long = "x".repeat(4000);
    await orders.insertOne({
      id: 11,
      status: "new",
      payload: { customer: { id: "c11", vip: false, tier: long }, total: 1 },
      meta: { region: "r11" },
    });
    expect((await orders.findOne({ filter: { id: 11 }, controls: {} })).tier).toBe(long);
    // `customerId` is indexed: 900 characters are 1,800 bytes (rule 21)
    const refused = await caught(
      orders.insertOne({
        id: 12,
        status: "new",
        payload: { customer: { id: "y".repeat(900), vip: false }, total: 1 },
        meta: { region: "r12" },
      }),
    );
    expect(refused.code).toBe("INVALID_QUERY");
    expect(refused.errors[0]!.message).toBe("Value too long for a key");
    await orders.deleteOne(11);
  });

  it("rule 24: a derived text column still 255 wide is rebuilt 4,000 wide", async () => {
    await driver.exec(`ALTER TABLE "dv_orders" DROP COLUMN "tier"`);
    await driver.exec(
      `ALTER TABLE "dv_orders" ADD "tier" AS (TRY_CAST(JSON_VALUE("payload", N'$."customer"."tier"') AS NVARCHAR(255)) COLLATE Latin1_General_100_CI_AS_SC) PERSISTED`,
    );
    await syncTo([fx.DvOrder]);
    const col = await driver.get<{ len: number; def: string }>(
      `SELECT c.max_length AS "len", cc.definition AS "def" FROM sys.columns c ` +
        `JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id ` +
        `WHERE c.object_id = OBJECT_ID(N'dv_orders') AND c.name = N'tier'`,
    );
    expect(col?.len).toBe(8000);
    // (made with the server's JSON read: typed on 2025)
    const typed = (await driver.serverInfo()).compatibilityLevel >= 170;
    expect(col?.def.includes("WITH ARRAY WRAPPER")).toBe(typed);
    expect((await table(fx.DvOrder).findOne({ filter: { id: 1 }, controls: {} })).tier).toBe(
      "Gold",
    );
  });

  it("adds, rebuilds, renames, swaps the kind of and drops a derived column on a populated table", async () => {
    await syncTo([fx.DvSyncV0]);
    const rows = [
      { id: 1, payload: { customer: { id: "a", n: 1 }, code: "x1" } },
      { id: 2, payload: { customer: { id: "b", n: 2.5 } } },
    ];
    await table(fx.DvSyncV0).insertMany(rows);
    const read = async (type: unknown, field: string) =>
      (await table(type).findMany({ filter: {}, controls: { $sort: { id: 1 } } })).map(
        (r: any) => r[field] ?? null,
      );

    // added to a populated table
    await syncTo([fx.DvSyncV1]);
    expect(await read(fx.DvSyncV1, "customerId")).toEqual(["a", "b"]);
    // the source path changes
    await syncTo([fx.DvSyncV2]);
    expect(await read(fx.DvSyncV2, "customerId")).toEqual(["x1", null]);
    // the leaf type changes (string → number)
    await syncTo([fx.DvSyncV3]);
    expect(await read(fx.DvSyncV3, "customerId")).toEqual([1, 2.5]);
    // renamed (a computed column cannot be: dropped and added under the new name)
    await syncTo([fx.DvSyncV1]);
    await syncTo([fx.DvSyncV4]);
    expect(await read(fx.DvSyncV4, "custId")).toEqual(["a", "b"]);
    expect(await computed("dv_sync", "customerId")).toBeUndefined();
    // derived → stored, and back
    await syncTo([fx.DvSyncK]);
    expect(await computed("dv_sync", "customerId")).toBe(false);
    await syncTo([fx.DvSyncV1]);
    expect(await computed("dv_sync", "customerId")).toBe(true);
    expect(await read(fx.DvSyncV1, "customerId")).toEqual(["a", "b"]);
    // dropped
    await syncTo([fx.DvSyncV0]);
    expect(await computed("dv_sync", "customerId")).toBeUndefined();
    expect((await table(fx.DvSyncV0).findMany({ filter: {}, controls: {} })).length).toBe(2);
  });

  it("renames the JSON column a derived column reads", async () => {
    await syncTo([src.DvSrcV1]);
    await table(src.DvSrcV1).insertOne({ id: 1, payload: { customer: { id: "k" } } });
    await syncTo([src.DvSrcV2]);
    expect(await table(src.DvSrcV2).findOne({ filter: { id: 1 }, controls: {} })).toMatchObject({
      body: { customer: { id: "k" } },
      cid: "k",
    });
    expect(await computed("dv_src", "payload")).toBeUndefined();
  });
});

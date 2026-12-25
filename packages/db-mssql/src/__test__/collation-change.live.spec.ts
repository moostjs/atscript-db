import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, onAzure, openMssqlSpace } from "./live-server";
import { expectInSync, prepareFixtures } from "./test-utils";

// (Azure SQL runs these collation syncs about 25 times slower than a local server)
vi.setConfig({ testTimeout: onAzure ? 300_000 : 90_000, hookTimeout: 120_000 });

// A changed @db.column.collate: applied in place (ALTER COLUMN … COLLATE, its
// dependants lifted), refused as a whole when a unique field's values become
// equal; the foreign keys to the column take the collation along; a field
// without the annotation keeps the collation its column has.

const DB = "atscript_p2_collation";
const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const collationOf = async (table: string, column: string) =>
  (
    await driver.get<{ c: string }>(
      `SELECT collation_name AS "c" FROM sys.columns WHERE object_id = OBJECT_ID(?) AND name = ?`,
      [table, column],
    )
  )?.c;

const table = (type: string) => space.getTable(fx[type]) as any;
const sync = async (type: string, opts = {}) => {
  const result = await new SchemaSync(space).run([fx[type]], { onError: "silent", ...opts });
  return { status: result.status, entry: result.entries.find((e) => e.name === "cc_vouchers")! };
};
const ab = { filter: { code: "aB" } };
const types = (version: string) =>
  ["CcCat", "CcProduct", "CcUser", "CcLog"].map((t) => fx[t + version]);
const run = (version: string, opts = {}) =>
  new SchemaSync(space).run(types(version), { onError: "silent", ...opts });
const errors = (r: any) => [r.status, ...r.entries.flatMap((e: any) => e.errors)];
const fks = async () =>
  (
    await driver.all<{ name: string }>(
      `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id IN (OBJECT_ID(N'cc_products'), OBJECT_ID(N'cc_logs')) ORDER BY name`,
    )
  ).map((r) => r.name);

describe.skipIf(!reachable)("[mssql live] collation changes", () => {
  let dbCollation: string;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/collation-change.as");
    ({ driver, space } = await openMssqlSpace(DB));
    dbCollation = (await driver.get<{ c: string }>(
      `SELECT CONVERT(NVARCHAR(128), DATABASEPROPERTYEX(DB_NAME(), 'Collation')) AS "c"`,
    ))!.c;
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  // WHY: a `@db.column.collate` added to an existing column was never applied, and sync said
  // `up-to-date`: a voucher code made `'binary'` went on ignoring case.
  it("applies a changed collation in place, and refuses one that makes two codes equal", async () => {
    await sync("CcPlain");
    await table("CcPlain").insertOne({ id: 1, code: "Ab", note: "n" });
    expect(await table("CcPlain").count(ab)).toBe(1);

    const { status, entry } = await sync("CcBinary");
    expect([status, entry.errors]).toEqual(["synced", []]);
    expect(entry.collationChanges).toEqual([
      { column: "code", from: dbCollation, to: "Latin1_General_100_BIN2" },
    ]);
    expect(await table("CcBinary").count(ab)).toBe(0);
    await table("CcBinary").insertOne({ id: 2, code: "AB" });
    expect((await sync("CcBinary")).status).toBe("up-to-date");
    expect((await sync("CcBinary", { force: true })).entry.collationChanges).toEqual([]);

    // two codes the unique index takes for one: the table fails and stays as it was
    const failed = await sync("CcNocase");
    expect(failed.status).toBe("failed");
    expect(failed.entry.errors.join()).toMatch(/duplicate key/);
    expect(await collationOf("cc_vouchers", "code")).toBe("Latin1_General_100_BIN2");
    expect(await table("CcBinary").count(ab)).toBe(0);
    expect(await table("CcBinary").count()).toBe(2);
  });

  // WHY: an ALTER COLUMN without COLLATE gives the column the database's collation: a column that
  // changed for another reason lost its own, and here its unique index with it.
  it("keeps the column's collation when the annotation is removed, through a type change too", async () => {
    await expectInSync(space, [fx.CcBare]);
    const { status, entry } = await sync("CcBareWide", { force: true });
    expect([status, entry.errors]).toEqual(["synced", []]);
    expect(entry.typeChanges.map((c: any) => c.column)).toEqual(["code"]);
    expect(await collationOf("cc_vouchers", "code")).toBe("Latin1_General_100_BIN2");
    expect(await table("CcBareWide").count()).toBe(2);
    await expectInSync(space, [fx.CcBareWide]);
  });

  // WHY: SQL Server wants one collation at both ends of a foreign key (1757): the constraint to a
  // key whose collation changed was left dropped until the next run.
  it("a changed collation of a referenced key takes its foreign keys along", async () => {
    await run("Plain");
    await table("CcCatPlain").insertMany([{ code: "Ab" }, { code: "cd" }]);
    await table("CcProductPlain").insertOne({ id: 1 });
    await table("CcUserPlain").insertOne({ id: 1, email: "A@x" });
    await table("CcLogPlain").insertOne({ id: 1, mail: "A@x" });
    for (const [version, collation] of [
      ["Binary", "Latin1_General_100_BIN2"],
      ["Nocase", "Latin1_General_100_CI_AS_SC"],
      ["Binary", "Latin1_General_100_BIN2"],
    ]) {
      const first = await run(version!);
      expect(errors(first)).toEqual(["synced"]);
      // the referencing columns followed in the parent's step
      expect(await fks()).toEqual(["FK_cc_logs_mail", "FK_cc_products_catCode"]);
      expect(await collationOf("cc_products", "catCode")).toBe(collation);
      expect(await collationOf("cc_logs", "mail")).toBe(collation);
      const again = await run(version!, { force: true });
      expect(errors(again)).toEqual(["synced"]);
      expect(again.entries.map((e) => e.status)).toEqual(Array(4).fill("in-sync"));
    }
    // The foreign keys are there, and the default and NOT NULL of the column
    await table("CcProductBinary").insertOne({ id: 2 });
    expect((await table("CcProductBinary").findById(2)).catCode).toBe("Ab");
    await expect(table("CcProductBinary").insertOne({ id: 3, catCode: "ab" })).rejects.toThrow();
    await table("CcUserBinary").deleteOne(1);
    expect(await table("CcLogBinary").count()).toBe(0);
  });
});

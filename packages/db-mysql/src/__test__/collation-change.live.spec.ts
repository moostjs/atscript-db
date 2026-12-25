import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it, vi } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000 });

const DB = "collation_change";
const reachable = await mysqlReachable();

// WHY: a `@db.column.collate` added to an existing column was never applied, and sync said
// `up-to-date`: a voucher code made `'binary'` went on ignoring case.
it.skipIf(!reachable)("[mysql live] sync applies a changed collation in place", async () => {
  await prepareFixtures();
  const fx = (await import("./fixtures/collation-change.as")) as any;
  const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
  const space = () => new DbSpace(() => new MysqlAdapter(driver));
  const table = (type: string) => space().getTable(fx[type]) as any;
  const sync = async (type: string, opts = {}) => {
    const result = await new SchemaSync(space()).run([fx[type]], { onError: "silent", ...opts });
    return { status: result.status, entry: result.entries.find((e) => e.name === "cc_vouchers")! };
  };
  const ab = { filter: { code: "aB" } };
  try {
    await sync("CcPlain");
    await table("CcPlain").insertOne({ id: 1, code: "Ab", note: "n" });
    expect(await table("CcPlain").count(ab)).toBe(1);

    const { status, entry } = await sync("CcBinary");
    expect([status, entry.errors]).toEqual(["synced", []]);
    expect(entry.collationChanges).toEqual([
      { column: "code", from: "utf8mb4_unicode_ci", to: "utf8mb4_bin" },
    ]);
    expect(await table("CcBinary").count(ab)).toBe(0);
    await table("CcBinary").insertOne({ id: 2, code: "AB" });
    expect((await sync("CcBinary")).status).toBe("up-to-date");
    expect((await sync("CcBinary", { force: true })).entry.collationChanges).toEqual([]);

    // two codes a unique index takes for one: MySQL refuses the change and keeps everything
    const failed = await sync("CcNocase");
    expect(failed.status).toBe("failed");
    expect(failed.entry.errors.join()).toMatch(/Duplicate entry/);
    expect(await table("CcBinary").count(ab)).toBe(0);
    expect(await table("CcBinary").count()).toBe(2);
  } finally {
    await driver.close();
    await dropMysqlDatabase(DB);
  }
});

// WHY: MySQL wants one collation at both ends of a foreign key. Only the referenced key was changed,
// so the sync failed at every start.
it.skipIf(!reachable)(
  "[mysql live] a changed collation of a referenced key takes its foreign keys along",
  async () => {
    await prepareFixtures();
    const fx = (await import("./fixtures/collation-change.as")) as any;
    const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    const space = () => new DbSpace(() => new MysqlAdapter(driver));
    const table = (type: string) => space().getTable(fx[type]) as any;
    const sync = (version: string, opts = {}) =>
      new SchemaSync(space()).run(
        ["CcCat", "CcProduct", "CcUser", "CcLog"].map((t) => fx[t + version]),
        { onError: "silent", ...opts },
      );
    const errors = (r: any) => [r.status, ...r.entries.flatMap((e: any) => e.errors)];
    try {
      await sync("Plain");
      await table("CcCatPlain").insertMany([{ code: "Ab" }, { code: "cd" }]);
      await table("CcProductPlain").insertOne({ id: 1 });
      await table("CcUserPlain").insertOne({ id: 1, email: "A@x" });
      await table("CcLogPlain").insertOne({ id: 1, mail: "A@x" });
      for (const version of ["Binary", "Nocase", "Binary"]) {
        expect(errors(await sync(version))).toEqual(["synced"]);
        const again = await sync(version, { force: true });
        expect(errors(again)).toEqual(["synced"]);
        expect(again.entries.map((e) => e.status)).toEqual(Array(4).fill("in-sync"));
      }
      // The foreign keys are there, and the default and NOT NULL of the column
      await table("CcProductBinary").insertOne({ id: 2 });
      expect((await table("CcProductBinary").findById(2)).catCode).toBe("Ab");
      await expect(table("CcProductBinary").insertOne({ id: 3, catCode: "ab" })).rejects.toThrow();
      await table("CcUserBinary").deleteOne(1);
      expect(await table("CcLogBinary").count()).toBe(0);
    } finally {
      await driver.close();
      await dropMysqlDatabase(DB);
    }
  },
);

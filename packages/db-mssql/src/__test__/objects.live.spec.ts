import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Tables and views by name, on the space's administrative adapter: a
// foreign-key cycle created in any order and dropped as one; a view dropped
// by name; a referenced table's drop refused by the server; what stands under
// a name, in a schema too; the foreign keys referencing a table.

const DB = "atscript_p2_objects";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const tableExists = async (name: string) =>
  (await driver.get<{ id: number | null }>(`SELECT OBJECT_ID(?, N'U') AS "id"`, [name]))?.id !=
  null;

describe.skipIf(!reachable)("[mssql live] tables and views by name", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/sync-objects.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("creates a foreign-key cycle, then drops it as one when its tables leave the model", async () => {
    const created = await new SchemaSync(space).run([fx.ObA, fx.ObB, fx.ObKeep], { force: true });
    expectSynced(created);
    const fks = await driver.all<{ name: string }>(
      `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id IN (OBJECT_ID(N'ob_a'), OBJECT_ID(N'ob_b')) ORDER BY name`,
    );
    expect(fks.map((f) => f.name)).toEqual(["FK_ob_a_bId", "FK_ob_b_aId"]);
    await driver.exec(
      `INSERT INTO "ob_a" ("id") VALUES (1); INSERT INTO "ob_b" ("id", "aId") VALUES (1, 1); UPDATE "ob_a" SET "bId" = 1`,
    );

    const dropped = await new SchemaSync(space).run([fx.ObKeep], { force: true });
    expectSynced(dropped);
    expect(await tableExists("ob_a")).toBe(false);
    expect(await tableExists("ob_b")).toBe(false);
    expect(await tableExists("ob_keep")).toBe(true);
  });

  it("drops a view by name; a missing one is no error", async () => {
    await driver.exec(`CREATE VIEW "ob_view" AS SELECT "id" FROM "ob_keep"`);
    expect(await space.objectExists("ob_view")).toBe(true);
    await space.dropViewByName("ob_view");
    expect(await space.objectExists("ob_view")).toBe(false);
    await space.dropViewByName("ob_view");
  });

  it("tells what stands under a name, in the default schema and in another", async () => {
    const adapter = space.getTable(fx.ObKeep).dbAdapter;
    await driver.exec(`CREATE VIEW "ob_view2" AS SELECT "id" FROM "ob_keep"`);
    await driver.exec(`EXEC(N'CREATE SCHEMA "ob_s"')`);
    await driver.exec(`CREATE TABLE "ob_s"."ob_keep" ("id" INT NOT NULL)`);
    expect(await adapter.getObjectKind!("ob_keep")).toBe("table");
    expect(await adapter.getObjectKind!("ob_view2")).toBe("view");
    expect(await adapter.getObjectKind!("ob_none")).toBeUndefined();
    expect(await adapter.getObjectKind!("ob_keep", "ob_s")).toBe("table");
    expect(await adapter.getObjectKind!("ob_view2", "ob_s")).toBeUndefined();
    expect(await space.objectExists("ob_keep", "ob_s")).toBe(true);
    await space.dropTableByName("ob_keep", "ob_s");
    expect(await space.objectExists("ob_keep", "ob_s")).toBe(false);
  });

  it("lists the foreign keys referencing a table, and the server refuses to drop it", async () => {
    await driver.exec(
      `CREATE TABLE "ob_ext" ("id" INT NOT NULL PRIMARY KEY, "keepId" FLOAT NULL, CONSTRAINT "FK_ext_keep" FOREIGN KEY ("keepId") REFERENCES "ob_keep" ("id"))`,
    );
    expect(await space.getReferencingForeignKeys("ob_keep")).toEqual([
      { table: "ob_ext", fields: ["keepId"], targetFields: ["id"] },
    ]);
    await expect(space.dropTableByName("ob_keep")).rejects.toThrow(/FOREIGN KEY/);
    expect(await tableExists("ob_keep")).toBe(true);
    // the core refuses removing it from the model before any DDL (another
    // model is given: an empty list is refused for itself)
    const result = await new SchemaSync(space).run([fx.FkParent], {
      force: true,
      onError: "silent",
    });
    expect(result.status).toBe("failed");
    expect(result.entries.find((e) => e.name === "ob_keep")?.errors.join()).toMatch(
      /still referenced by ob_ext\.keepId/,
    );
    expect(await tableExists("ob_keep")).toBe(true);
  });
});

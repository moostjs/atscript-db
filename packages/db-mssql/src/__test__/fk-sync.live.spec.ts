import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Foreign keys on live tables, always NO ACTION: added to a populated table
// (`WITH CHECK`: an orphan row refuses it until fixed), retargeted to a
// unique column, an onDelete change (dropped and re-added the same), a cycle
// added once both tables exist.

const DB = "atscript_p2_fk_sync";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

/** `name: column → table.column` of `fk_children`'s foreign keys. */
async function childFks(): Promise<string[]> {
  const rows = await driver.all<{
    name: string;
    col: string;
    ref: string;
    refCol: string;
    del: string;
  }>(
    `SELECT fk.name AS "name", pc.name AS "col", OBJECT_NAME(fk.referenced_object_id) AS "ref",
            rc.name AS "refCol", fk.delete_referential_action_desc AS "del"
       FROM sys.foreign_keys fk
       JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      WHERE fk.parent_object_id = OBJECT_ID(N'fk_children') ORDER BY fk.name`,
  );
  return rows.map((r) => `${r.name}: ${r.col} → ${r.ref}.${r.refCol} ${r.del}`);
}

describe.skipIf(!reachable)("[mssql live] foreign-key sync", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/sync-objects.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.FkParent, fx.FkChildNoFk], { force: true });
    expect(result.status).toBe("synced");
    await driver.exec(`INSERT INTO "fk_parents" ("id", "code") VALUES (1, N'p1'), (2, N'p2')`);
    await driver.exec(
      `INSERT INTO "fk_children" ("id", "parentId", "parentCode") VALUES (1, 1, N'p1'), (2, 9, N'p2')`,
    );
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("adds a foreign key to a populated table once its rows match", async () => {
    const models = [fx.FkParent, fx.FkChild];
    const refused = await new SchemaSync(space).run(models, { force: true, onError: "silent" });
    expect(refused.status).toBe("failed");
    const entry = refused.entries.find((e) => e.name === "fk_children")!;
    expect(entry.errors.join(" ")).toMatch(/FOREIGN KEY|conflicted/);
    expect(await childFks()).toEqual([]);

    await driver.exec(`UPDATE "fk_children" SET "parentId" = 2 WHERE "id" = 2`);
    const added = await new SchemaSync(space).run(models, { force: true });
    expect(added.status).toBe("synced");
    expect(await childFks()).toEqual([
      "FK_fk_children_parentId: parentId → fk_parents.id NO_ACTION",
    ]);
    expect(
      (await new SchemaSync(space).plan(models, { force: true })).entries.every(
        (e) => e.status === "in-sync",
      ),
    ).toBe(true);
  });

  it("re-adds a changed foreign key the same (NO ACTION: Atscript DB runs the cascade)", async () => {
    const models = [fx.FkParent, fx.FkChildCascade];
    const result = await new SchemaSync(space).run(models, { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(await childFks()).toEqual([
      "FK_fk_children_parentId: parentId → fk_parents.id NO_ACTION",
    ]);
    // the cascade runs in Atscript DB
    await space.getTable(fx.FkParent).deleteOne(1 as never);
    expect(
      (await driver.all(`SELECT "id" FROM "fk_children" ORDER BY "id"`)).map((r: any) => r.id),
    ).toEqual([2]);
    expect(
      (await new SchemaSync(space).plan(models, { force: true })).entries.every(
        (e) => e.status === "in-sync",
      ),
    ).toBe(true);
  });

  it("retargets the foreign key to the parent's unique code", async () => {
    const models = [fx.FkParent, fx.FkChildByCode];
    const result = await new SchemaSync(space).run(models, { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(await childFks()).toEqual([
      "FK_fk_children_parentCode: parentCode → fk_parents.code NO_ACTION",
    ]);
    await expect(
      driver.exec(`INSERT INTO "fk_children" ("id", "parentCode") VALUES (5, N'nope')`),
    ).rejects.toThrow(/FOREIGN KEY/);
    expect(
      (await new SchemaSync(space).plan(models, { force: true })).entries.every(
        (e) => e.status === "in-sync",
      ),
    ).toBe(true);
  });

  it("adds a cycle once both tables exist", async () => {
    // the cycle's tables first without their foreign keys (by hand), then the model with them
    await driver.exec(
      `CREATE TABLE "ob_a" ("id" FLOAT NOT NULL CONSTRAINT "PK_ob_a" PRIMARY KEY, "bId" FLOAT NULL)`,
    );
    await driver.exec(
      `CREATE TABLE "ob_b" ("id" FLOAT NOT NULL CONSTRAINT "PK_ob_b" PRIMARY KEY, "aId" FLOAT NULL)`,
    );
    const result = await new SchemaSync(space).run([fx.ObA, fx.ObB], { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    const fks = await driver.all<{ name: string }>(
      `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id IN (OBJECT_ID(N'ob_a'), OBJECT_ID(N'ob_b')) ORDER BY name`,
    );
    expect(fks.map((f) => f.name)).toEqual(["FK_ob_a_bId", "FK_ob_b_aId"]);
    expect(
      (await new SchemaSync(space).plan([fx.ObA, fx.ObB], { force: true })).entries.every(
        (e) => e.status === "in-sync",
      ),
    ).toBe(true);
  });
});

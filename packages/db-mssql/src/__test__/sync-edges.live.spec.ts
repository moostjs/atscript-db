import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Schema-sync edges: a key that moves in safe mode, a rename under a filtered
// index, an index restored over a member still NVARCHAR(MAX), size-less type
// overrides, a hand-made index named like a managed one, a long column name
// through the scratch rebuild, an index's sort order, a derived field that a
// rebuild keeps as a stored one.

const DB = "atscript_p2_sync_edges";
const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

async function keyOf(table: string): Promise<string> {
  const rows = await driver.all<{ name: string; col: string }>(
    `SELECT kc.name AS "name", c.name AS "col" FROM sys.key_constraints kc
       JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE kc.parent_object_id = OBJECT_ID(?) AND kc.type = 'PK' ORDER BY ic.key_ordinal`,
    [table],
  );
  return rows.length > 0 ? `${rows[0]!.name}(${rows.map((r) => r.col).join(", ")})` : "none";
}

async function indexesOf(table: string): Promise<string[]> {
  const rows = await driver.all<{ name: string }>(
    `SELECT name AS "name" FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND name IS NOT NULL AND is_primary_key = 0 ORDER BY name`,
    [table],
  );
  return rows.map((r) => r.name);
}

const lengthOf = async (table: string, column: string) =>
  (
    await driver.get<{ len: number }>(
      `SELECT max_length AS "len" FROM sys.columns WHERE object_id = OBJECT_ID(?) AND name = ?`,
      [table, column],
    )
  )?.len;

const sync = (type: string, opts = {}) =>
  new SchemaSync(space).run([fx[type]], { onError: "silent", ...opts });

describe.skipIf(!reachable)("[mssql live] schema-sync edges", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/sync-edges.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  // WHY: the key was dropped for a rebuild that safe mode skips: the table was left without one,
  // and took a duplicate key.
  it("keeps the primary key when safe mode skips its rebuild", async () => {
    expectSynced(await sync("SeKeyV1"));
    await driver.exec(
      `INSERT INTO "se_keys" ("code", "alt", "name") VALUES (N'c1', N'a1', N'x'), (N'c2', N'a2', N'y')`,
    );
    const plan = await new SchemaSync(space).plan([fx.SeKeyV2], { safe: true });
    expect(plan.entries[0]!.typeChanges.map((c) => c.column)).toEqual(["code"]);

    const safe = await sync("SeKeyV2", { safe: true });
    expect(safe.entries[0]!.errors).toEqual([]);
    expect(safe.entries[0]!.skipped).toContain("pk-rebuild");
    expect(await keyOf("se_keys")).toBe("PK_se_keys(code)");
    expect(await lengthOf("se_keys", "code")).toBe(128);
    await expect(
      driver.exec(`INSERT INTO "se_keys" ("code", "alt", "name") VALUES (N'c1', N'a3', N'z')`),
    ).rejects.toThrow(/PRIMARY KEY/);

    expectSynced(await sync("SeKeyV2"));
    expect(await keyOf("se_keys")).toBe("PK_se_keys(alt)");
    expect(await lengthOf("se_keys", "code")).toBe(64);
    await expectInSync(space, [fx.SeKeyV2]);
  });

  // WHY: sp_rename refuses a column that a filtered index's filter names (4922): an optional
  // unique field could not be renamed, at every run.
  it("renames a column under a filtered unique index", async () => {
    expectSynced(await sync("SeRenameV1"));
    await driver.exec(`INSERT INTO "se_renames" ("email") VALUES (N'a@x'), (NULL), (NULL)`);
    expectSynced(await sync("SeRenameV2"));
    expect(await driver.all(`SELECT "mail" FROM "se_renames" ORDER BY "id"`)).toEqual([
      { mail: "a@x" },
      { mail: null },
      { mail: null },
    ]);
    expect(await indexesOf("se_renames")).toEqual(["atscript__unique__se_email_uq"]);
    await expectInSync(space, [fx.SeRenameV2]);
  });

  // WHY: the lifted index came back from the model with a member still NVARCHAR(MAX), which no
  // index takes: the sync failed at every run.
  it("narrows a new member before an index it restores", async () => {
    expectSynced(await sync("SeIndexV1"));
    await driver.exec(`INSERT INTO "se_indexes" ("a", "b") VALUES (N'x', N'y'), (NULL, N'z')`);
    expectSynced(await sync("SeIndexV2"));
    expect(await lengthOf("se_indexes", "b")).toBe(510);
    expect(await indexesOf("se_indexes")).toEqual(["atscript__plain__se_ab"]);
    await expectInSync(space, [fx.SeIndexV2]);
  });

  // WHY: the model's type was compared without the size the server gives it: every run altered.
  it("reads a size-less @db.mssql.type with the server's default size", async () => {
    expectSynced(await sync("SeType"));
    await expectInSync(space, [fx.SeType]);
  });

  // WHY: the lift matched managed indexes by a case-insensitive LIKE: a hand-made ATSCRIPT__hand
  // was dropped with the computed column it is on, and never put back.
  it("never lifts a hand-made index named like a managed one in another case", async () => {
    expectSynced(await sync("SeHandV1"));
    await driver.exec(`CREATE INDEX "ATSCRIPT__hand" ON "se_hands" ("cid")`);
    const refused = await sync("SeHandV2");
    expect(refused.status).toBe("failed");
    expect(refused.entries[0]!.errors.join()).toMatch(/ATSCRIPT__hand/);
    expect(await indexesOf("se_hands")).toEqual(["ATSCRIPT__hand"]);
    await driver.exec(`DROP INDEX "ATSCRIPT__hand" ON "se_hands"`);
    expectSynced(await sync("SeHandV2"));
  });

  it("rebuilds a float as text under a 123-character column name", async () => {
    expectSynced(await sync("SeLongV1"));
    await driver.exec(
      `INSERT INTO "se_longs" ("c23456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123") VALUES (2.5)`,
    );
    expectSynced(await sync("SeLongV2"));
    expect(((await space.getTable(fx.SeLongV2).findOne({ filter: {} })) as any)?.v).toBe("2.5");
  });

  it("rebuilds an index whose sort order changes", async () => {
    expectSynced(await sync("SeSortV1"));
    const plan = await new SchemaSync(space).plan([fx.SeSortV2], { force: true });
    expect(plan.entries[0]!.status).not.toBe("in-sync");
    expectSynced(await sync("SeSortV2", { force: true }));
    expect(
      await driver.all(
        `SELECT ic.is_descending_key AS "desc" FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id WHERE i.object_id = OBJECT_ID(N'se_sorts') AND i.is_primary_key = 0`,
      ),
    ).toEqual([{ desc: true }]);
    await expectInSync(space, [fx.SeSortV2]);
  });

  it("keeps the values of a derived field that a rebuilt table stores", async () => {
    expectSynced(await sync("SeDerivedV1"));
    await space
      .getTable(fx.SeDerivedV1)
      .insertOne({ id: 1, payload: { customer: { id: "c7" } }, x: 1.5 });
    const rebuilt = await sync("SeDerivedV2");
    expectSynced(rebuilt);
    expect(rebuilt.entries[0]!.recreated).toBe(true);
    expect(await space.getTable(fx.SeDerivedV2).findById(1)).toEqual(
      expect.objectContaining({ cid: "c7", x: "1.5" }),
    );
  });
});

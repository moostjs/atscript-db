import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Schema sync against a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): a populated table changed column by column —
// a unique, foreign-key-referenced text column retyped (its index and the
// inbound foreign key lifted and restored), a default changed, a float
// turned into text without losing digits, a rename, a drop, a column
// becoming required, two added — then the table renamed with its
// constraints. Each step syncs, then plans up to date; the rows stay.

const DB = "atscript_p2_schema_sync";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

/** The `sys.objects` names of the table's own constraints, sorted. */
async function constraints(table: string): Promise<string[]> {
  const rows = await driver.all<{ name: string }>(
    `SELECT name AS "name" FROM sys.objects WHERE parent_object_id = OBJECT_ID(?) ORDER BY name`,
    [table],
  );
  return rows.map((r) => r.name);
}

/** `name type nullable` of each column, in table order. */
async function columns(table: string): Promise<string[]> {
  const rows = await driver.all<{ name: string; type: string; len: number; nullable: boolean }>(
    `SELECT c.name AS "name", t.name AS "type", c.max_length AS "len", c.is_nullable AS "nullable"
       FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE c.object_id = OBJECT_ID(?) ORDER BY c.column_id`,
    [table],
  );
  return rows.map(
    (r) =>
      `${r.name} ${r.type}${r.type.startsWith("n") ? `(${r.len === -1 ? "max" : r.len / 2})` : ""}${r.nullable ? " null" : ""}`,
  );
}

/** The referenced table of the child's foreign key, `undefined` without one. */
async function childFkTarget(): Promise<string | undefined> {
  const row = await driver.get<{ t: string }>(
    `SELECT OBJECT_NAME(referenced_object_id) AS "t" FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'ss_children')`,
  );
  return row?.t;
}

describe.skipIf(!reachable)("[mssql live] schema sync of a populated table", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/sync-stages.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("creates the tables", async () => {
    const result = await new SchemaSync(space).run([fx.SsParentV1, fx.SsChildV1], { force: true });
    expect(result.status).toBe("synced");
    await driver.exec(
      `INSERT INTO "ss_parents" ("code", "score", "old", "gone") VALUES (N'c1', 3.14159265358979, N'o1', N'g1'), (N'c2', 1e21, NULL, NULL)`,
    );
    await driver.exec(`INSERT INTO "ss_children" ("parentCode") VALUES (N'c1'), (NULL)`);
    expect(await childFkTarget()).toBe("ss_parents");
  });

  it("alters every column kind in one run, rows and names kept", async () => {
    const models = [fx.SsParentV2, fx.SsChildV2];
    const result = await new SchemaSync(space).run(models, { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    const parent = result.entries.find((e) => e.name === "ss_parents")!;
    expect(parent.status).toBe("alter");
    expect(parent.columnsRenamed).toEqual(["fresh"]);
    expect(parent.columnsDropped).toEqual(["gone"]);
    expect([...parent.columnsAdded].toSorted()).toEqual(["added", "note"]);

    expect(await columns("ss_parents")).toEqual([
      "id bigint",
      "code nvarchar(100)",
      "label nvarchar(255)",
      "fresh nvarchar(max) null",
      "flag bit",
      "added float",
      "note nvarchar(255) null",
      "score nvarchar(max) null",
    ]);
    expect(await constraints("ss_parents")).toEqual([
      "DF_ss_parents_label",
      "DF_ss_parents_note",
      "PK_ss_parents",
    ]);
    const rows = await driver.all(
      `SELECT "code", "label", "score", "fresh", "flag", "added", "note" FROM "ss_parents" ORDER BY "id"`,
    );
    expect(rows).toEqual([
      {
        code: "c1",
        label: "x",
        score: "3.14159265358979",
        fresh: "o1",
        flag: false,
        added: 0,
        note: "n",
      },
      { code: "c2", label: "x", score: "1E+21", fresh: null, flag: false, added: 0, note: "n" },
    ]);
    await driver.exec(`INSERT INTO "ss_parents" ("code", "flag", "added") VALUES (N'c3', 1, 2)`);
    expect(
      await driver.get(`SELECT "label", "note" FROM "ss_parents" WHERE "code" = N'c3'`),
    ).toEqual({ label: "y", note: "n" });

    // the child's column follows its target, and its foreign key is back
    expect(await columns("ss_children")).toEqual(["id bigint", "parentCode nvarchar(100) null"]);
    expect(await childFkTarget()).toBe("ss_parents");
    const index = await driver.get<{ n: number }>(
      `SELECT COUNT(*) AS "n" FROM sys.indexes WHERE object_id = OBJECT_ID(N'ss_parents') AND name LIKE N'atscript\\_\\_unique%' ESCAPE '\\'`,
    );
    expect(index?.n).toBe(1);

    const again = await new SchemaSync(space).plan(models);
    expect(again.entries.map((e) => `${e.name}:${e.status}`)).toEqual([
      "ss_parents:in-sync",
      "ss_children:in-sync",
    ]);
  });

  it("renames the table with its constraints; the child's foreign key follows", async () => {
    const models = [fx.SsParentV3, fx.SsChildV3];
    const result = await new SchemaSync(space).run(models, { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    expect(await constraints("ss_mothers")).toEqual([
      "DF_ss_mothers_label",
      "DF_ss_mothers_note",
      "PK_ss_mothers",
    ]);
    expect(await childFkTarget()).toBe("ss_mothers");
    expect((await driver.get<{ n: number }>(`SELECT COUNT(*) AS "n" FROM "ss_mothers"`))?.n).toBe(
      3,
    );
    const again = await new SchemaSync(space).plan(models);
    expect(again.entries.every((e) => e.status === "in-sync")).toBe(true);
  });

  it("removes an IDENTITY: values, key and inbound foreign key kept", async () => {
    expect(
      (await new SchemaSync(space).run([fx.IrItemV1, fx.IrRefV1], { force: true })).status,
    ).toBe("synced");
    await driver.exec(`INSERT INTO "ir_items" ("name") VALUES (N'a'), (N'b')`);
    await driver.exec(`INSERT INTO "ir_refs" ("id", "itemId") VALUES (1, 2)`);
    const models = [fx.IrItemV2, fx.IrRefV2];
    const result = await new SchemaSync(space).run(models, { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    const identity = await driver.get<{ i: number }>(
      `SELECT COLUMNPROPERTY(OBJECT_ID(N'ir_items'), 'id', 'IsIdentity') AS "i"`,
    );
    expect(identity?.i).toBe(0);
    expect(await driver.all(`SELECT "id", "name" FROM "ir_items" ORDER BY "id"`)).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    expect(await constraints("ir_items")).toEqual(["PK_ir_items"]);
    expect(await constraints("ir_refs")).toEqual(["FK_ir_refs_itemId", "PK_ir_refs"]);
    await driver.exec(`INSERT INTO "ir_items" ("id", "name") VALUES (10, N'c')`);
    const again = await new SchemaSync(space).plan(models, { force: true });
    expect(again.entries.every((e) => e.status === "in-sync")).toBe(true);
  });
});

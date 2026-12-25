import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// The rows of a table stay readable through a sync: a new required list or
// JSON field gets [] / {}, a new generated default fills the rows, a renamed
// field takes its other changes in the same run, and a text field becomes a
// list only when its column holds JSON lists.

const DB = "atscript_p2_rows_readable";
const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: string) => space.getTable(fx[type]) as any;
const sync = (type: string) => new SchemaSync(space).run([fx[type]], { onError: "silent" });

describe.skipIf(!reachable)("[mssql live] rows stay readable", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/rows-readable.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  // WHY: a new required list or JSON field got '' in the rows that exist, which no read took.
  it("fills new required lists and objects with [] and {}, and generated defaults", async () => {
    expectSynced(await sync("RrItemV1"));
    await table("RrItemV1").insertMany([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    expectSynced(await sync("RrItemV2"));
    const rows = await table("RrItemV2").findMany({ controls: { $sort: { id: 1 } } });
    expect(rows).toEqual([
      expect.objectContaining({ id: 1, name: "a", tags: [], meta: {} }),
      expect.objectContaining({ id: 2, name: "b", tags: [], meta: {} }),
    ]);
    expect(Math.abs(Date.now() - rows[0].at)).toBeLessThan(600_000);
    expect(rows[0].ref).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[1].ref).not.toBe(rows[0].ref);
    await expectInSync(space, [fx.RrItemV2]);
  });

  // WHY: the empty value an added required column got was dropped as its default: a running
  // older version of the app, which does not write the column, could not insert any more.
  it("the previous model still inserts after a required field was added; that default is no drift", async () => {
    await table("RrItemV1").insertOne({ id: 3, name: "c" });
    expect(await table("RrItemV2").findById(3)).toEqual(
      expect.objectContaining({ id: 3, name: "c", tags: [], meta: {} }),
    );
    await expectInSync(space, [fx.RrItemV2]);
  });

  // WHY: the other changes of a renamed field were left out, and its hash stored.
  it("applies a renamed field's type and nullability in the same run", async () => {
    const { entries } = await sync("RrItemV3");
    expect(entries[0]!.errors).toEqual([]);
    expect(entries[0]!.columnsRenamed).toEqual(["title"]);
    const col = await driver.get<{ len: number; nullable: boolean }>(
      `SELECT max_length AS "len", is_nullable AS "nullable" FROM sys.columns WHERE object_id = OBJECT_ID(N'rr_items') AND name = N'title'`,
    );
    expect(col).toEqual({ len: 80, nullable: true });
    expect((await table("RrItemV3").findById(1)).title).toBe("a");
    await expectInSync(space, [fx.RrItemV3]);
  });

  // WHY: an object stored as JSON could not become columns: the adapter copied no JSON values.
  it("an object kept as JSON becomes columns once every value fits; a long text copies in full", async () => {
    expectSynced(await sync("RrPlaceJson"));
    const note = "n".repeat(5000);
    const rome = { city: "Rome", zip: "N-2", note, on: true, tags: ['say "hi"'] };
    await table("RrPlaceJson").insertMany([
      { id: 1, addr: rome },
      { id: 2, addr: { city: "Oslo", zip: "7", on: false } },
    ]);
    expect((await sync("RrPlace")).status).toBe("failed");
    expect((await table("RrPlaceJson").findById(1)).addr).toEqual(rome);
    await table("RrPlaceJson").updateOne({ id: 1, addr: { ...rome, zip: "22" } });
    expectSynced(await sync("RrPlace"));
    const rows = await table("RrPlace").findMany({ controls: { $sort: { id: 1 } } });
    expect(rows.map((r: any) => r.addr)).toEqual([
      { ...rome, zip: 22 },
      { city: "Oslo", zip: 7, note: null, on: false, tags: null },
    ]);
    await expectInSync(space, [fx.RrPlace]);
  });

  // WHY: text and JSON share NVARCHAR(MAX): the column stays, and its texts were read as JSON.
  it("turns a text field into a list only when its column holds JSON lists", async () => {
    expectSynced(await sync("RrNoteV1"));
    await table("RrNoteV1").insertMany([
      { id: 1, labels: '["a"]' },
      { id: 2, labels: "plain" },
      { id: 3 },
    ]);
    const refused = await sync("RrNoteV2");
    expect(refused.status).toBe("failed");
    expect(refused.entries[0]!.errors.join()).toMatch(/becomes a list or an object/);

    await driver.exec(`UPDATE "rr_notes" SET "labels" = N'["b"]' WHERE "id" = 2`);
    expectSynced(await sync("RrNoteV2"));
    const rows = await table("RrNoteV2").findMany({ controls: { $sort: { id: 1 } } });
    expect(rows.map((r: any) => r.labels)).toEqual([["a"], ["b"], null]);
  });
});

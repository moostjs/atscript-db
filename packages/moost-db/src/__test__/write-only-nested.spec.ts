import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import type { DbSpace } from "@atscript/db";

import { HttpError } from "@moostjs/event-http";

import { AsDbController } from "../as-db.controller";
import { createMockApp, errorsOf, prepareFixtures, transformed } from "./test-utils";

/**
 * A `@db.writeOnly` leaf of a nested object stays sealed when the client
 * selects the PARENT (`$select=secret`): the parent stands for its unsealed
 * leaves — on `/query`, `/pages`, `/one` and every `$with` level — on every
 * adapter.
 */

let WoNestedOwner: any;
let WoNestedChild: any;
let WoNestedGrandchild: any;
let WoMailSettings: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ WoNestedOwner, WoNestedChild, WoNestedGrandchild, WoMailSettings } =
    await import("./fixtures/write-only-nested.as"));
});

const SECRET = { hash: "H", salt: "S" };
const rowsOf = (res: unknown) => res as Array<Record<string, any>>;

describe.each([
  { name: "memory", create: () => createMemory(), sql: false },
  { name: "sqlite", create: () => createSqlite(":memory:"), sql: true },
])("write-only nested leaf seal — $name", ({ create, sql }) => {
  const spaces: DbSpace[] = [];
  afterAll(async () => {
    for (const space of spaces) await space.close();
  });

  async function boot() {
    const space = create();
    spaces.push(space);
    const owners = space.getTable(WoNestedOwner);
    const children = space.getTable(WoNestedChild);
    const grandchildren = space.getTable(WoNestedGrandchild);
    if (sql) {
      await space.getAdapter(WoNestedOwner).ensureTable();
      await space.getAdapter(WoNestedChild).ensureTable();
      await space.getAdapter(WoNestedGrandchild).ensureTable();
    }
    await owners.insertMany([{ id: 1, title: "t", secret: { ...SECRET } }] as never);
    await children.insertMany([{ id: 1, ownerId: 1 }] as never);
    await grandchildren.insertMany([{ id: 1, childId: 1 }] as never);
    return {
      owners: new AsDbController(createMockApp(), owners as any),
      children: new AsDbController(createMockApp(), children as any),
      grandchildren: new AsDbController(createMockApp(), grandchildren as any),
    };
  }

  it("/query: selecting the parent returns only its unsealed leaves", async () => {
    const { owners } = await boot();
    expect(rowsOf(await owners.query("?$select=secret"))[0].secret).toEqual({ salt: "S" });
    const mixed = rowsOf(await owners.query("?$select=title,secret"))[0];
    expect(mixed.secret).toEqual({ salt: "S" });
    expect(mixed.title).toBe("t");
    // the unsealed leaf alone, and no selection, were already correct
    expect(rowsOf(await owners.query("?$select=secret.salt"))[0].secret).toEqual({ salt: "S" });
    expect(rowsOf(await owners.query(""))[0].secret).toEqual({ salt: "S" });
  });

  it("/pages: selecting the parent returns only its unsealed leaves", async () => {
    const { owners } = await boot();
    const page: any = await owners.pages("?$select=secret&$page=1&$size=10");
    expect(page.data[0].secret).toEqual({ salt: "S" });
  });

  it("/one: selecting the parent returns only its unsealed leaves", async () => {
    const { owners } = await boot();
    const one: any = await owners.getOne("1", "?$select=secret");
    expect(one.secret).toEqual({ salt: "S" });
  });

  it("$with: selecting the parent in the sub-select keeps the leaf sealed", async () => {
    const { children } = await boot();
    const rows = rowsOf(await children.query("?$with=owner($select=secret)"));
    expect(rows[0].owner.secret).toEqual({ salt: "S" });
    const all = rowsOf(await children.query("?$with=owner"));
    expect(all[0].owner.secret).toEqual({ salt: "S" });
  });

  // Since 0.1.165 a dotted `$with` loads (as its nested form) — and is sealed
  // and vetoed per level exactly like the nested form.
  it("dotted $with: the leaf two hops away stays sealed; filtering on it is refused", async () => {
    const { grandchildren } = await boot();
    const rows = rowsOf(await grandchildren.query("?$with=child.owner"));
    expect(rows[0].child.owner.secret).toEqual({ salt: "S" });
    const sub = rowsOf(await grandchildren.query("?$with=child.owner($select=secret)"));
    expect(sub[0].child.owner.secret).toEqual({ salt: "S" });
    const probe = await grandchildren.query("?$with=child.owner(secret.hash=H)").catch((e) => e);
    expect(probe).toBeInstanceOf(HttpError);
    expect((probe as HttpError).body.statusCode).toBe(400);
  });

  it("dotted $with reaches the controller's overlays already nested (one level per relation)", async () => {
    const space = create();
    spaces.push(space);
    const seen: unknown[] = [];
    class Ctrl extends AsDbController {
      protected override validateControls(controls: Record<string, unknown>, type: any) {
        seen.push(JSON.parse(JSON.stringify(controls.$with ?? null)));
        return super.validateControls(controls, type);
      }
    }
    const ctrl = new Ctrl(createMockApp(), space.getTable(WoNestedGrandchild) as any);
    await ctrl.query("?$with=child.owner($select=title)").catch(() => undefined);
    expect(seen[0]).toEqual([
      {
        name: "child",
        controls: {
          $with: [{ name: "owner", filter: {}, controls: { $select: ["title"] }, insights: {} }],
        },
      },
    ]);
  });

  describe("PATCH of an object read without its write-only fields", () => {
    const STORED = { host: "a", port: 25, password: "P", token: "T" };

    async function mail() {
      const space = create();
      spaces.push(space);
      const table = space.getTable(WoMailSettings);
      if (sql) await space.getAdapter(WoMailSettings).ensureTable();
      await table.insertMany([
        { id: 1, smtp: { ...STORED }, servers: [{ name: "s", url: "u", key: "K" }] },
        { id: 2 },
      ] as never);
      const ctrl = new AsDbController(createMockApp(), table as any);
      const stored = async () => (await table.findById(1 as never)) as any;
      return { ctrl, stored };
    }

    it("keeps the write-only fields it leaves out; an omitted plain one is cleared", async () => {
      const { ctrl, stored } = await mail();
      const read = rowsOf(await ctrl.query("?id=1"))[0];
      expect(read.smtp).toEqual({ host: "a", port: 25 });
      await ctrl.update({ id: 1, smtp: { host: "b" } } as never);
      expect((await stored()).smtp).toEqual({ ...STORED, host: "b", port: null });
      await ctrl.update([{ id: 1, smtp: { host: "c", port: 1 } }] as never);
      expect((await stored()).smtp).toEqual({ ...STORED, host: "c", port: 1 });
    });

    it("an explicit null clears the field, a new value replaces it", async () => {
      const { ctrl, stored } = await mail();
      await ctrl.update({ id: 1, smtp: { host: "a", port: 25, password: null } } as never);
      expect((await stored()).smtp).toEqual({ ...STORED, password: null });
      await ctrl.update({ id: 1, smtp: { host: "a", port: 25, password: "N" } } as never);
      expect((await stored()).smtp).toEqual({ ...STORED, password: "N" });
    });

    it("a required one left out is refused when nothing is stored", async () => {
      const { ctrl } = await mail();
      const reply = await transformed(ctrl.update({ id: 2, smtp: { host: "b" } } as never));
      expect(reply.body.statusCode).toBe(400);
      expect(errorsOf(reply)[0]!.path).toBe("smtp.token");
    });

    it("an item of a keyed array keeps the field it leaves out", async () => {
      const { ctrl, stored } = await mail();
      await ctrl.update({ id: 1, servers: { $update: [{ name: "s", url: "v" }] } } as never);
      expect((await stored()).servers).toEqual([{ name: "s", url: "v", key: "K" }]);
    });
  });
});

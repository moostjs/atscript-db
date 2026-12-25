import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Fields that a sync adds to a table with rows: filled in a rebuild of the
// table ('recreate'), and changing their type in place later (as on
// PostgreSQL and MySQL).

const DB = "atscript_p2_recreate_added";
const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;

const table = (type: string) => space.getTable(fx[type]) as any;
const sync = (type: string) => new SchemaSync(space).run([fx[type]], { onError: "silent" });

describe.skipIf(!reachable)("[mssql live] fields a sync adds", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/recreate-added.as");
    ({ space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  // WHY: the copied rows had no value for the new column, which its NOT NULL refused.
  it("'recreate' fills the fields that the same sync adds", async () => {
    await sync("RaItems");
    await table("RaItems").insertMany([
      { id: 1, zip: "1000" },
      { id: 2, zip: "2000" },
    ]);
    const { status, entries } = await sync("RaItemsGrown");
    expect([status, entries[0]!.errors, entries[0]!.recreated]).toEqual(["synced", [], true]);
    expect(entries[0]!.columnsAdded).toEqual(
      expect.arrayContaining(["extra", "count", "tags", "token", "since", "state", "hint"]),
    );
    const rows = await table("RaItemsGrown").findMany({ controls: { $sort: { id: 1 } } });
    const added = { extra: "", count: 0, tags: [], state: "new" };
    expect(rows).toEqual([
      expect.objectContaining({ id: 1, zip: 1000, ...added }),
      expect.objectContaining({ id: 2, zip: 2000, ...added }),
    ]);
    expect(rows[0].token).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[1].token).not.toBe(rows[0].token);
    expect(Math.abs(Date.now() - rows[0].since)).toBeLessThan(600_000);

    const plan = await new SchemaSync(space).plan([fx.RaItemsGrown], { force: true });
    expect([plan.entries[0]!.status, plan.entries[0]!.defaultChanges]).toEqual(["in-sync", []]);
  });

  it("a required field that a sync added takes another type", async () => {
    await sync("RaPlain");
    await table("RaPlain").insertOne({ id: 1 });
    expect((await sync("RaPlainText")).status).toBe("synced");
    await table("RaPlainText").updateOne({ id: 1, qty: "12", n: 1 });
    const { status, entries } = await sync("RaPlainNumber");
    expect([status, entries[0]!.errors]).toEqual(["synced", []]);
    expect(await table("RaPlainNumber").findById(1)).toEqual({ id: 1, qty: 12, n: true });
    const plan = await new SchemaSync(space).plan([fx.RaPlainNumber], { force: true });
    expect(plan.entries[0]!.status).toBe("in-sync");
  });
});

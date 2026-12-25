import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it, vi } from "vite-plus/test";

import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000 });

const DB = "recreate_added";
const reachable = await pgReachable();

// WHY: the copied rows had no value for the new column, which its NOT NULL refused.
it.skipIf(!reachable)("[pg live] 'recreate' fills the fields that the same sync adds", async () => {
  await prepareFixtures();
  const fx = (await import("./fixtures/recreate-added.as")) as any;
  const driver = new PgDriver(await recreatePgDatabase(DB));
  const space = () => new DbSpace(() => new PostgresAdapter(driver));
  const table = (type: string) => space().getTable(fx[type]) as any;
  try {
    await new SchemaSync(space()).run([fx.RaItems], { onError: "silent" });
    await table("RaItems").insertMany([
      { id: 1, zip: "1000" },
      { id: 2, zip: "2000" },
    ]);
    const { status, entries } = await new SchemaSync(space()).run([fx.RaItemsGrown], {
      onError: "silent",
    });
    expect([status, entries[0].errors, entries[0].recreated]).toEqual(["synced", [], true]);
    expect(entries[0].columnsAdded).toEqual(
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

    const plan = await new SchemaSync(space()).plan([fx.RaItemsGrown], { force: true });
    expect([plan.entries[0].status, plan.entries[0].defaultChanges]).toEqual(["in-sync", []]);
  } finally {
    await driver.close();
    await dropPgDatabase(DB);
  }
});

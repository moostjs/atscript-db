import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it, vi } from "vite-plus/test";

import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000 });

const DB = "collation_change";
const reachable = await pgReachable();

// WHY: a `@db.column.collate` added to an existing column was never applied, and sync said
// `up-to-date`.
it.skipIf(!reachable)("[pg live] sync applies a changed collation under a view", async () => {
  await prepareFixtures();
  const fx = (await import("./fixtures/collation-change.as")) as any;
  const driver = new PgDriver(await recreatePgDatabase(DB));
  const space = () => new DbSpace(() => new PostgresAdapter(driver));
  const table = (type: string) => space().getTable(fx[type]) as any;
  const sync = async (types: string[], opts = {}) => {
    const models = types.map((type) => fx[type]);
    const result = await new SchemaSync(space()).run(models, { onError: "silent", ...opts });
    return { status: result.status, entry: result.entries.find((e) => e.name === "cc_vouchers")! };
  };
  const live = async () =>
    (
      await driver.get<{ c: string | null }>(
        "SELECT collation_name AS c FROM information_schema.columns WHERE table_name = 'cc_vouchers' AND column_name = 'code'",
      )
    )?.c;
  try {
    await sync(["CcPlain", "CcPlainCodes"]);
    await table("CcPlain").insertOne({ id: 1, code: "Ab", note: "n" });
    expect(await live()).toBeNull();

    const binary = ["CcBinary", "CcBinaryCodes"];
    const { status, entry } = await sync(binary);
    expect([status, entry.errors]).toEqual(["synced", []]);
    expect(entry.collationChanges).toEqual([{ column: "code", from: "default", to: "C" }]);
    expect(await live()).toBe("C");
    expect((await sync(binary)).status).toBe("up-to-date");
    expect((await sync(binary, { force: true })).entry.collationChanges).toEqual([]);

    expect((await sync(["CcUnicode"])).status).toBe("synced");
    expect(await live()).toBe("und-x-icu");
    expect(await table("CcUnicode").findById(1)).toEqual({ id: 1, code: "Ab", note: "n" });
    // (another type there: CITEXT)
    expect((await sync(["CcNocase"])).status).toBe("synced");
    expect((await sync(["CcNocase"], { force: true })).entry.typeChanges).toEqual([]);
    expect(await table("CcNocase").count({ filter: { code: "aB" } })).toBe(1);
    expect((await sync(["CcBinary"])).status).toBe("synced");
    expect(await live()).toBe("C");
  } finally {
    await driver.close();
    await dropPgDatabase(DB);
  }
});

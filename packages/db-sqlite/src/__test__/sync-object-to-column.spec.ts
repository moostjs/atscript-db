import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// WHY: the object's `__` columns are not in the new model, so sync dropped them with every value in
// them and answered "synced".

let fx: any;
let driver: BetterSqlite3Driver;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/sync-object-to-column.as");
});
beforeEach(() => {
  driver = new BetterSqlite3Driver(":memory:");
});
afterEach(() => driver.close());

const encryption = { keys: { k1: "0".repeat(64) }, defaultKeyId: "k1" };
const space = () => new DbSpace(() => new SqliteAdapter(driver), { encryption });
const sync = (type: unknown, opts = {}) => new SchemaSync(space()).run([type as never], opts);
const columns = () =>
  driver.all<{ name: string }>('PRAGMA table_info("oc_accounts")').map((c) => c.name);

describe.each(["OcEncrypted", "OcJson"])("an object that becomes one column: %s", (next) => {
  it("is refused while the table has rows, and the values stay", async () => {
    await sync(fx.OcPlain);
    const row = { id: 1, cred: { user: "u", pwd: "p" } };
    await space()
      .getTable(fx.OcPlain)
      .insertOne(row as never);

    const result = await sync(fx[next]);
    expect(result.status).not.toBe("synced");
    const entry = result.entries.find((e) => e.name === "oc_accounts")!;
    expect(entry.errors.join()).toContain('"cred" of oc_accounts moves from one column per');
    expect(
      await space()
        .getTable(fx.OcPlain)
        .findOne({ filter: {}, controls: {} } as never),
    ).toEqual(row);
  });

  it("--safe adds the column and keeps the old ones; the next sync drops them", async () => {
    await sync(fx.OcPlain);
    await space()
      .getTable(fx.OcPlain)
      .insertOne({ id: 1, cred: { user: "u", pwd: "p" } } as never);
    await sync(fx[next], { safe: true });
    expect(columns()).toEqual(["id", "cred__user", "cred__pwd", "cred"]);
    // WHY: the new column, still empty, took the place of the object the old model reads
    const old = space().getTable(fx.OcPlain) as any;
    expect(await old.findById(1)).toEqual({ id: 1, cred: { user: "u", pwd: "p" } });
    expect((await sync(fx[next])).status).toBe("synced");
    expect(columns()).toEqual(["id", "cred"]);
  });

  it("runs on an empty table", async () => {
    await sync(fx.OcPlain);
    expect((await sync(fx[next])).status).toBe("synced");
    expect(columns()).toEqual(["id", "cred"]);
  });
});

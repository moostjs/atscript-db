import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: any;
let driver: BetterSqlite3Driver;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/sync-rows-stay-readable.as");
});
beforeEach(() => {
  driver = new BetterSqlite3Driver(":memory:");
});
afterEach(() => driver.close());

const encryption = { keys: { k1: "0".repeat(64) }, defaultKeyId: "k1" };
const space = () => new DbSpace(() => new SqliteAdapter(driver), { encryption });
const table = (type: string) => space().getTable(fx[type]) as any;
const sync = (type: string, opts = {}) =>
  new SchemaSync(space()).run([fx[type]], { onError: "silent", ...opts });
const plan = (type: string, opts = {}) => new SchemaSync(space()).plan([fx[type]], opts);
const base = { id: 1, v: "x", amount: 1.5 };

// WHY: a removed `@db.writeOnly` field keeps its column under `--safe`, and nothing in the new model
// says that it is secret: `SELECT *` served it in every read, over HTTP too.
it("a column the model does not name is not read", async () => {
  await sync("SrSecret");
  await table("SrSecret").insertOne({ ...base, secret: "S", contact: { city: "Rome", pin: "42" } });
  await sync("SrBase", { safe: true });
  const all = { filter: {}, controls: {} };
  expect(await table("SrBase").findMany(all)).toEqual([base]);
  expect(await table("SrBase").findById(1)).toEqual(base);
  const without = { filter: {}, controls: { $select: { amount: 0 } } };
  expect(await table("SrBase").findMany(without)).toEqual([{ id: 1, v: "x" }]);
  expect(await table("SrContact").findOne(all)).toEqual({ ...base, contact: { city: "Rome" } });
});

// WHY: a required list or JSON column was filled with an empty text, which no read could parse.
it("rows stay readable when a required list or object is added", async () => {
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  expect((await sync("SrGrown")).status).toBe("synced");
  const row = { ...base, plan: "", tags: [], prefs: {} };
  expect(await table("SrGrown").findById(1)).toEqual(row);
  await table("SrGrown").updateOne({ id: 1, tags: { $insert: ["a"] } });
  expect(await table("SrGrown").findById(1)).toEqual({ ...row, tags: ["a"] });

  // WHY: the default those columns were added with came back as a change with every later one,
  // and in a safe run it stayed pending for ever.
  const entry = (await plan("SrGrownMore")).entries.find((e) => e.name === "sr_items")!;
  expect(entry.defaultChanges).toEqual([]);
  expect(entry.columnsToAdd.map((c) => c.physicalName)).toEqual(["note"]);
});

it("a required encrypted field is refused while rows have no value for it", async () => {
  await sync("SrBase");
  expect((await sync("SrEncrypted")).status).toBe("synced");
  driver.exec("DROP TABLE sr_items");
  await sync("SrBase", { force: true });
  await table("SrBase").insertOne(base);
  const result = await sync("SrEncrypted");
  expect(result.status).toBe("failed");
  expect(result.entries.find((e) => e.name === "sr_items")!.errors.join()).toContain(
    '"token" of sr_items is a required @db.encrypted field',
  );
  expect(await table("SrBase").findById(1)).toEqual(base);
});

// WHY: `--safe` runs a type change that keeps the rows, but its plan did not show it.
it("the plan of a safe run lists the type changes it makes", async () => {
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  const entry = (await plan("SrRetyped", { safe: true })).entries.find(
    (e) => e.name === "sr_items",
  )!;
  expect(entry.typeChanges).toEqual([
    expect.objectContaining({ column: "amount", toType: "string" }),
  ]);
  expect(entry.print("plan").join("\n")).toContain("amount: REAL → string — recreate");
  const result = await sync("SrRetyped", { safe: true });
  expect(result.entries.find((e) => e.name === "sr_items")!.typeChanges).toHaveLength(1);
});

// WHY: SQLite keeps a text in a number column, so the field read back as a text.
it("a text column becomes a number only when every value is one", async () => {
  await sync("SrBase");
  await table("SrBase").insertMany([base, { id: 2, v: "2.50", amount: 1 }]);
  const failed = await sync("SrNumeric");
  expect(failed.status).toBe("failed");
  expect(failed.entries.find((e) => e.name === "sr_items")!.errors.join()).toContain(
    'column "v" of "sr_items" becomes a number, but holds "x"',
  );
  expect(await table("SrBase").findById(1)).toEqual(base);
  await table("SrBase").updateOne({ id: 1, v: "-3" });
  expect((await sync("SrNumeric")).status).toBe("synced");
  expect((await table("SrNumeric").findMany({})).map((r: any) => r.v)).toEqual([-3, 2.5]);
});

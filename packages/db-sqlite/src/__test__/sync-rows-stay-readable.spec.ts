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

// WHY: only the rename ran, the run said "synced" and stored its hash: the column kept its old type
// or stayed nullable for good.
it("a rename takes the other changes of its field along", async () => {
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  expect((await sync("SrRenamed")).status).toBe("synced");
  expect(await table("SrRenamed").findById(1)).toEqual({ id: 1, v: "x", total: "1.5", note: null });
  expect((await sync("SrRenamed", { force: true })).status).toBe("synced");
  expect((await plan("SrRenamed", { force: true })).entries[0]!.typeChanges).toEqual([]);

  driver.exec("DROP TABLE sr_items");
  await sync("SrOptional", { force: true });
  await table("SrOptional").insertOne(base);
  expect((await sync("SrRequired")).status).toBe("synced");
  expect(await table("SrRequired").findById(1)).toEqual({ ...base, tip: "" });
  const column = driver.all<any>('PRAGMA table_info("sr_items")').find((c) => c.name === "tip");
  expect(column.notnull).toBe(1);
});

// WHY: both are TEXT on SQLite, so sync saw no change, and no read of the rows succeeded.
it("a text that becomes a list is refused while the table has rows", async () => {
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  const result = await sync("SrList");
  expect(result.status).toBe("failed");
  expect(result.entries.find((e) => e.name === "sr_items")!.errors.join()).toContain(
    '"v" of sr_items becomes a list or an object',
  );
  expect(await table("SrBase").findById(1)).toEqual(base);
  await table("SrBase").deleteOne(1);
  expect((await sync("SrList")).status).toBe("synced");
});

// WHY: the rows that exist got `0` and one empty text for all.
it("a new field with a generated default fills the rows that exist", async () => {
  await sync("SrBase");
  await table("SrBase").insertMany([base, { ...base, id: 2 }]);
  const before = Date.now();
  expect((await sync("SrStamped")).status).toBe("synced");
  const rows = await table("SrStamped").findMany({ filter: {}, controls: {} });
  for (const row of rows) {
    expect(row.at).toBeGreaterThanOrEqual(before);
    expect(row.token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
  expect(rows[0].token).not.toBe(rows[1].token);
  expect((await plan("SrStamped", { force: true })).entries[0]!.status).toBe("in-sync");
});

// WHY: a rebuild (here: optional → required) dropped them without a word.
it("a table that is built again keeps the indexes and triggers added by hand", async () => {
  await sync("SrOptional");
  driver.exec("CREATE INDEX own_v ON sr_items (v)");
  driver.exec(
    "CREATE TRIGGER own_t AFTER DELETE ON sr_items BEGIN UPDATE sr_items SET v = 'gone'; END",
  );
  const own = () =>
    driver
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'own_%' ORDER BY name")
      .map((o) => o.name);
  expect((await sync("SrRequired")).status).toBe("synced");
  expect(own()).toEqual(["own_t", "own_v"]);
});

// WHY: nothing was renamed or said, and sync forgot the old table with its rows.
it("a rename whose old and new table both exist is refused", async () => {
  const both = (types: string[]) =>
    new SchemaSync(space()).run(
      types.map((t) => fx[t]),
      { onError: "silent" },
    );
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  expect((await sync("SrMoved")).status).toBe("synced");
  expect(await table("SrMoved").findById(1)).toEqual(base);

  await both(["SrMoved", "SrBase"]);
  const result = await both(["SrMoved"]);
  expect(result.status).toBe("refused");
  expect(result.entries.flatMap((e) => e.errors).join()).toContain("and both exist");
});

// WHY: the check looked only for rows, so the advice of its own message never worked.
it("an optional encrypted field becomes required once every row has a value", async () => {
  await sync("SrEncryptedOptional");
  await table("SrEncryptedOptional").insertMany([
    { ...base, token: "t1" },
    { ...base, id: 2 },
  ]);
  expect((await sync("SrEncrypted")).status).toBe("failed");
  await table("SrEncryptedOptional").updateOne({ id: 2, token: "t2" });
  expect((await sync("SrEncrypted")).status).toBe("synced");
  expect(await table("SrEncrypted").findById(2)).toEqual({ ...base, id: 2, token: "t2" });
});

it("a text column becomes an object when its texts are JSON objects", async () => {
  await sync("SrBase");
  await table("SrBase").insertMany([
    { ...base, v: '{"a":"b"}' },
    { ...base, id: 2, v: "12" },
  ]);
  const refused = await sync("SrParsed");
  expect(refused.entries.flatMap((e) => e.errors).join()).toContain("holds plain text");
  await table("SrBase").updateOne({ id: 2, v: "{}" });
  expect((await sync("SrParsed")).status).toBe("synced");
  expect((await table("SrParsed").findMany({})).map((r: any) => r.v)).toEqual([{ a: "b" }, {}]);
});

// WHY: the value that filled the old rows came back as a changed default, which rebuilt the table.
it("a plain rename of a field that a sync added is only a rename", async () => {
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  await sync("SrGrown");
  await table("SrGrown").updateOne({ id: 1, plan: "gold" });
  const entry = (await plan("SrGrownRenamed", { safe: true })).entries.find(
    (e) => e.name === "sr_items",
  )!;
  expect([entry.defaultChanges, entry.skipped]).toEqual([[], []]);
  expect((await sync("SrGrownRenamed")).status).toBe("synced");
  expect(await table("SrGrownRenamed").findById(1)).toMatchObject({ tier: "gold" });
});

// WHY: the triggers of the old full-text index were taken for the user's own, made again, and every
// write failed at the column that is gone.
it("a renamed full-text table can be written after a rebuild", async () => {
  await sync("SrTexts");
  await table("SrTexts").insertOne({ id: 1, title: "red fox", body: "x", tip: "t" });
  expect((await sync("SrPages")).status).toBe("synced");
  expect((await sync("SrPagesShort")).status).toBe("synced");
  await table("SrPagesShort").insertOne({ id: 2, title: "red hen", tip: "t" });
  await table("SrPagesShort").updateOne({ id: 1, title: "blue fox" });
  const found = await table("SrPagesShort").search("red", { filter: {} });
  expect(found.map((r: any) => r.id)).toEqual([2]);
});

// WHY: the column stayed when filling it failed, and the next run took it as done: the old rows kept "".
it("a new field whose rows cannot be filled is not added", async () => {
  await sync("SrBase");
  await table("SrBase").insertOne(base);
  driver.exec(
    "CREATE TRIGGER keep BEFORE UPDATE ON sr_items BEGIN SELECT RAISE(ABORT, 'rows stay'); END",
  );
  expect((await sync("SrStamped")).status).toBe("failed");
  expect(await table("SrBase").findById(1)).toEqual(base);
  expect(driver.all<any>('PRAGMA table_info("sr_items")').map((c) => c.name)).toEqual([
    "id",
    "v",
    "amount",
  ]);
  driver.exec("DROP TRIGGER keep");
  expect((await sync("SrStamped")).status).toBe("synced");
  expect(await table("SrStamped").findById(1)).toMatchObject({ token: expect.stringMatching(/-/) });
});

// WHY: SQLite keeps 1.5 in an INTEGER column, so the `long` read back as "1.5".
it("a number column takes a whole-number type only when every value is whole", async () => {
  await sync("SrBase");
  await table("SrBase").insertMany([base, { id: 2, v: "y", amount: 2 }]);
  const failed = await sync("SrWhole");
  expect(failed.status).toBe("failed");
  expect(failed.entries.find((e) => e.name === "sr_items")!.errors.join()).toContain(
    'column "amount" of "sr_items" becomes a whole number, but holds 1.5',
  );
  expect(await table("SrBase").findById(1)).toEqual(base);
  await table("SrBase").updateOne({ id: 1, amount: 3 });
  expect((await sync("SrWhole")).status).toBe("synced");
  expect((await table("SrWhole").findMany({})).map((r: any) => r.amount)).toEqual(["3", "2"]);
});

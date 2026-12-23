import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Schema sync of a time series on a real server: what is changed in place,
// what needs `@db.sync.method`, and that no refusal or recreate loses a row.

const T0 = Date.UTC(2026, 0, 1);
const N = 50;
const rows = Array.from({ length: N }, (_, i) => ({
  at: T0 + i * 60_000,
  sensorId: i % 3,
  channel: i % 2 ? "b" : "a",
  value: i,
}));

let server: any;
let client: MongoClient;
let db: Db;
let fx: Record<string, any>;
let n = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/timeseries-sync.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
}, 60_000);
afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});
beforeEach(() => {
  db = client.db(`ts_sync_${++n}`);
});

const newSpace = () => new DbSpace(() => new MongoAdapter(db, client));
const table = (model: string) => newSpace().getTable(fx[model]) as any;

/** The table's entry of a plan and of the run after it: both must say the same. */
async function sync(model: string, opts: object = {}) {
  const space = newSpace();
  const own = (entries: any[]) => entries.find((e) => e.name.startsWith("ts_sync"));
  const planned = own((await new SchemaSync(space).plan([fx[model]], opts)).entries);
  const entry = own((await new SchemaSync(space).run([fx[model]], opts)).entries);
  expect(entry?.errors ?? []).toEqual(planned?.errors ?? []);
  return entry;
}
const stored = async (name = "ts_sync") => (await db.listCollections({ name }).toArray())[0] as any;
const all = (model: string) =>
  table(model).findMany({ filter: {}, controls: { $sort: { at: 1 } } }) as Promise<any[]>;
async function seeded(model: string) {
  await sync(model);
  await table(model).insertMany(rows.map((r, id) => (model === "TsPlain" ? { ...r, id } : r)));
}

describe("without a copy", () => {
  it("creates the series, and finds nothing to do the second time", async () => {
    expect((await sync("TsBase")).status).toBe("create");
    expect((await stored()).type).toBe("timeseries");
    const again = await sync("TsBase", { force: true });
    expect(again.status).toBe("in-sync");
    expect(again.indexChanges ?? []).toEqual([]);
    // the index MongoDB makes itself is still there
    const names = (await db.collection("ts_sync").listIndexes().toArray()).map((i) => i.name);
    expect(names).toContain("sensorId_1_at_1");
  });

  it("changes the expiry and a coarser granularity in place", async () => {
    await seeded("TsBase");
    await sync("TsExpires");
    expect(Number((await stored()).options.expireAfterSeconds)).toBe(18_000 * 86_400);
    await sync("TsCoarser");
    const { options } = await stored();
    expect(options.expireAfterSeconds).toBeUndefined();
    expect(options.timeseries.granularity).toBe("hours");
    expect(await all("TsCoarser")).toHaveLength(N);
  });

  it("takes a new optional field", async () => {
    await seeded("TsBase");
    expect((await sync("TsAdded")).errors ?? []).toEqual([]);
    expect(await all("TsAdded")).toHaveLength(N);
  });
});

describe("a change that needs a new collection", () => {
  it.each([
    ["TsBase", "TsFiner", /timeseries.granularity minutes → seconds/],
    ["TsBase", "TsOtherKey", /timeseries.key sensorId → channel/],
    ["TsPlain", "TsBase", /timeseries false → true/],
    ["TsBase", "TsColumns", /"value" renamed to "amount".*"channel" removed.*"rank" added/],
  ])("%s → %s is refused without @db.sync.method", async (from, to, message) => {
    await seeded(from);
    const before = await stored();
    const entry = await sync(to);
    expect(entry.status).toBe("error");
    expect(entry.errors[0]).toMatch(message);
    expect(entry.errors[0]).toContain('@db.sync.method "recreate"');
    expect(await stored()).toEqual(before);
    expect(await db.collection("ts_sync").countDocuments()).toBe(N);
  });

  it.each([
    ["TsBase", "TsFinerCopied", "sensorId", "seconds"],
    ["TsBase", "TsOtherKeyCopied", "channel", "minutes"],
    ["TsPlain", "TsFromPlain", "sensorId", "minutes"],
  ])("%s → %s copies the rows", async (from, to, metaField, granularity) => {
    await seeded(from);
    const entry = await sync(to);
    expect(entry.errors ?? []).toEqual([]);
    const { type, options } = await stored();
    expect(type).toBe("timeseries");
    expect(options.timeseries).toMatchObject({ metaField, granularity });
    expect(options.expireAfterSeconds !== undefined).toBe(to === "TsFinerCopied");
    expect(await all(to)).toMatchObject(rows);
    expect(await stored("ts_sync__recreate")).toBeUndefined();
    expect((await sync(to, { force: true })).status).toBe("in-sync");
  });

  it("renames, removes and fills columns in the copy", async () => {
    await seeded("TsBase");
    expect((await sync("TsColumnsCopied")).errors ?? []).toEqual([]);
    expect((await stored()).type).toBe("timeseries");
    const out = await all("TsColumnsCopied");
    expect(out).toMatchObject(rows.map(({ at, value }) => ({ at, amount: value, rank: 7 })));
    const raw = await db.collection("ts_sync").findOne();
    expect(Object.keys(raw!).toSorted()).toEqual(["_id", "amount", "at", "rank", "sensorId"]);
  });

  it("starts empty with @db.sync.method 'drop'", async () => {
    await seeded("TsBase");
    await sync("TsDropped");
    expect((await stored()).options.timeseries.metaField).toBe("channel");
    expect(await all("TsDropped")).toEqual([]);
  });

  it("keeps the rows when one of them has no time", async () => {
    await seeded("TsPlain");
    await db.collection("ts_sync").insertOne({ id: 999, sensorId: 1 });
    const entry = (await new SchemaSync(newSpace()).run([fx.TsFromPlain])).entries.find(
      (e) => e.name === "ts_sync",
    )!;
    expect(entry.status).toBe("error");
    expect((await stored()).type).toBe("collection");
    expect(await db.collection("ts_sync").countDocuments()).toBe(N + 1);
  });
});

describe("a recreate that stopped halfway", () => {
  const series = { timeField: "at", metaField: "sensorId", granularity: "minutes" };

  it("is finished by the next run; no write creates the collection meanwhile", async () => {
    await seeded("TsBase");
    await db
      .collection("ts_sync")
      .aggregate([{ $out: { db: db.databaseName, coll: "ts_sync__recreate", timeseries: series } }])
      .toArray();
    await db.collection("ts_sync").drop();
    await expect(table("TsBase").insertOne(rows[0])).rejects.toThrow(/being recreated/);
    expect(await stored()).toBeUndefined();
    await sync("TsBase", { force: true });
    expect(await all("TsBase")).toMatchObject(rows);
    expect(await stored("ts_sync__recreate")).toBeUndefined();
  });

  it("never overwrites the rows of an earlier copy", async () => {
    await seeded("TsBase");
    await db.createCollection("ts_sync__recreate", { timeseries: series } as object);
    const entry = (await new SchemaSync(newSpace()).run([fx.TsOtherKeyCopied])).entries.find(
      (e) => e.name === "ts_sync",
    )!;
    expect(entry.errors![0]).toContain("did not finish");
    expect(await all("TsBase")).toHaveLength(N);
  });
});

describe("never", () => {
  it("renames a series", async () => {
    await seeded("TsBase");
    const entry = await sync("TsRenamed");
    expect(entry.errors[0]).toContain("does not rename a time series");
    expect(await all("TsBase")).toHaveLength(N);
  });

  it("lets an ordinary model take over a series", async () => {
    await seeded("TsBase");
    const entry = await sync("TsPlain");
    expect(entry.errors[0]).toContain("is not @db.mongo.timeseries");
    expect(await all("TsBase")).toHaveLength(N);
  });
});

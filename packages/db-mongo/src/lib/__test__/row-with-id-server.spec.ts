import { DbSpace } from "@atscript/db";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import { afterAll, beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// WHY: a row of a model that does not declare `_id` is read with it, and could not be written back:
// `_id: Unexpected property`.
let server: MongoMemoryServer;
let client: MongoClient;
let fx: Record<string, any>;
let items: any;
let logs: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/row-with-id.as");
  server = await MongoMemoryServer.create();
  client = await new MongoClient(server.getUri()).connect();
}, 60_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

beforeEach(async () => {
  const db = client.db("row_with_id");
  await db.dropDatabase();
  const space = new DbSpace(() => new MongoAdapter(db, client));
  items = space.getTable(fx.RiItem);
  logs = space.getTable(fx.RiLog);
  await items.insertMany([
    { sku: "a", name: "A", note: "n" },
    { sku: "b", name: "B" },
  ]);
  await logs.insertMany([{ level: 1, note: "n" }, { level: 2 }]);
});

const one = { matchedCount: 1, modifiedCount: 1 };
const byLevel = async () => (await logs.findMany({ controls: { $sort: { level: 1 } } })) as any[];

it("a row with a key of its own is updated, replaced and deleted as it was read", async () => {
  const row = await items.findById("a");
  expect(row._id).toMatch(/^[0-9a-f]{24}$/);
  expect(await items.updateOne({ ...row, name: "A2" })).toEqual(one);
  expect(await items.findById("a")).toEqual({ ...row, name: "A2" });
  expect(await items.replaceOne({ _id: row._id, sku: "a", name: "A3" })).toEqual(one);
  expect(await items.findById("a")).toEqual({ _id: row._id, sku: "a", name: "A3" });
  await items.bulkUpdate([{ ...row, name: "A4" }]);
  await items.bulkReplace([{ ...row, name: "A5" }]);
  expect(await items.findById("a")).toEqual({ ...row, name: "A5" });
  // the key alone names no other row than `_id` does
  expect(await items.updateOne({ _id: row._id, name: "A6" })).toEqual(one);
  expect(await items.deleteOne(row)).toEqual({ deletedCount: 1 });
  expect(await items.count()).toBe(1);
});

it("_id identifies a row of a model without a key", async () => {
  const [row, other] = await byLevel();
  expect(await logs.updateOne({ ...row, note: "x" })).toEqual(one);
  expect(await logs.replaceOne({ _id: row._id, level: 1 })).toEqual(one);
  expect(await byLevel()).toEqual([{ _id: row._id, level: 1 }, other]);
  expect(await logs.deleteOne(row)).toEqual({ deletedCount: 1 });
  expect(await byLevel()).toEqual([other]);
});

it("the caller's row is not changed, another unknown field and an insert are refused", async () => {
  const row = await items.findById("a");
  const sent = { ...row, name: "z" };
  await items.updateOne(sent);
  await expect(items.updateOne({ _id: "zz", name: "q" })).rejects.toMatchObject({
    code: "INVALID_QUERY",
    errors: [{ message: '"zz" is no ObjectId' }],
  });
  expect(sent).toEqual({ ...row, name: "z" });
  for (const write of [
    () => items.updateOne({ ...row, nope: 1 }),
    () => items.insertOne({ ...row, sku: "c" }),
    () => items.updateMany({ sku: "a" }, { _id: row._id, name: "q" }),
  ]) {
    await expect(write(), String(write)).rejects.toMatchObject({
      errors: [{ message: "Unexpected property" }],
    });
  }
});

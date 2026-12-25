import { DbSpace } from "@atscript/db";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import { afterAll, beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// WHY: a filter value `undefined` means "is empty". A client with `ignoreUndefined` drops the
// condition instead, so a delete with one matched every document.
let server: MongoMemoryServer;
let client: MongoClient;
let fx: Record<string, any>;
let items: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/filter-edges.as");
  server = await MongoMemoryServer.create();
  client = await new MongoClient(server.getUri(), { ignoreUndefined: true }).connect();
}, 60_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

beforeEach(async () => {
  const db = client.db("undefined_filter");
  await db.dropDatabase();
  const space = new DbSpace(() => new MongoAdapter(db, client));
  items = space.getTable(fx.FeItem) as any;
  const teams = space.getTable(fx.FeTeam) as any;
  await teams.insertOne({ id: 1, name: "red" });
  await items.insertMany([
    { id: 1, name: "a", label: "x", qty: 1, teamId: 1 },
    { id: 2, name: "b", label: null, qty: null, teamId: 1 },
    { id: 3, name: "c", teamId: 1 },
  ]);
});

const EMPTY = [2, 3];
const all = [1, 2, 3];

it.each([
  ["a bare value", { qty: undefined }, EMPTY],
  ["$eq", { qty: { $eq: undefined } }, EMPTY],
  ["$ne", { qty: { $ne: undefined } }, [1]],
  ["$in", { qty: { $in: [undefined, 1] } }, all],
  ["$nin", { qty: { $nin: [undefined] } }, [1]],
  ["a range", { qty: { $gt: undefined } }, []],
  ["$not", { $not: { qty: undefined } }, [1]],
  ["$or", { $or: [{ qty: undefined }, { id: 1 }] }, all],
  ["a collated field", { label: undefined }, EMPTY],
  ["beside a relation", { qty: undefined, team: { $some: { name: "red" } } }, EMPTY],
  ["inside a relation", { team: { $some: { name: undefined } } }, []],
])("%s: undefined is empty, never no condition", async (_, filter, ids) => {
  const rows = await items.findMany({ filter, controls: { $sort: { id: 1 } } });
  expect(rows.map((r: any) => r.id)).toEqual(ids);
  expect(await items.count({ filter })).toBe(ids.length);
});

it("the writes and a grouped query read it the same way", async () => {
  const controls = {
    $select: [
      { $fn: "count", $field: "*", $as: "n" },
      { $fn: "count", $field: "*", $as: "empty", $where: { qty: undefined } },
    ],
  };
  expect(await items.aggregate({ filter: {}, controls })).toEqual([{ n: 3, empty: 2 }]);
  expect(await items.aggregate({ filter: { qty: undefined }, controls })).toEqual([
    { n: 2, empty: 2 },
  ]);
  const byLabel = { $groupBy: ["label"], $select: ["label"], $having: { label: undefined } };
  expect(await items.aggregate({ controls: byLabel })).toEqual([{ label: null }]);
  expect(await items.updateMany({ qty: undefined }, { name: "e" })).toMatchObject({
    matchedCount: 2,
  });
  expect(await items.deleteMany({ qty: undefined })).toEqual({ deletedCount: 2 });
  expect((await items.findMany({})).map((r: any) => r.id)).toEqual([1]);
});

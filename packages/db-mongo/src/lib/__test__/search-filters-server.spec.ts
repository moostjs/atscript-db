import { DbSpace } from "@atscript/db";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A classic text search (`$text`) and a geo search (`$geoNear`) filter, sort
// and count like the plain read of the same rows, collated fields included
// (mongodb-memory-server).

type Row = Record<string, any>;

let server: any;
let client: MongoClient;
let places: any;

beforeAll(async () => {
  await prepareFixtures();
  const fx: Record<string, any> = await import("./fixtures/search-filters.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("search_filters");
  const space = new DbSpace(() => new MongoAdapter(db, client));
  await (space.getTable(fx.SfMaker) as any).insertMany([
    { _id: "m1", name: "Core" },
    { _id: "M1", name: "Other" },
  ]);
  places = space.getTable(fx.SfPlace);
  await places.syncIndexes();
  await places.insertMany([
    {
      _id: "1",
      code: 701,
      body: "dry",
      color: "red",
      city: "Zurich",
      makerId: "m1",
      at: [0, 0.01],
    },
    {
      _id: "2",
      code: 702,
      body: "dry",
      color: "Red",
      city: "Zürich",
      makerId: "M1",
      at: [0, 0.02],
    },
    {
      _id: "3",
      code: 703,
      body: "dry",
      color: "RED",
      city: "zurich",
      makerId: "m1",
      at: [0, 0.03],
    },
    { _id: "4", code: 704, body: "dry", color: "blue", city: "Bern", makerId: "m1", at: [0, 0.04] },
    { _id: "5", code: 705, body: "dry", city: "bern", makerId: "m1", at: [0, 0.05] },
  ]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

const ids = (rows: Row[]) => rows.map((r) => String(r._id));
const sorted = (rows: Row[]) => ids(rows).toSorted();

const FILTERS: Array<[string, Row, string[]]> = [
  ["equality", { color: "red" }, ["1", "2", "3"]],
  ["$ne", { color: { $ne: "red" } }, ["4", "5"]],
  ["$in", { color: { $in: ["BLUE"] } }, ["4"]],
  ["a range", { color: { $gte: "BLUE", $lt: "RED" } }, ["4"]],
  ["a 'unicode' field", { city: "zurich" }, ["1", "2", "3"]],
];

describe("[mongo] filters beside $text and $geoNear", () => {
  it.each(FILTERS)("%s compares like the plain read", async (_label, filter, expected) => {
    expect(sorted(await places.findMany({ filter }))).toEqual(expected);
    expect(sorted(await places.search("dry", { filter }))).toEqual(expected);
    expect(ids(await places.geoSearch([0, 0], { filter }))).toEqual(expected);
    const controls = { $limit: 1 };
    const text = await places.searchWithCount("dry", { filter, controls });
    const geo = await places.geoSearchWithCount([0, 0], { filter, controls });
    expect([text.count, geo.count]).toEqual([expected.length, expected.length]);
  });

  it("the integer arm of a text search runs beside a collated filter", async () => {
    expect(ids(await places.search("702", { filter: { color: "RED" } }))).toEqual(["2"]);
    expect(await places.search("702", { filter: { color: "blue" } })).toEqual([]);
  });

  it("$sort orders like the plain read", async () => {
    const filter = { color: { $in: ["red", "blue"] } };
    const controls = { $sort: { color: 1, _id: -1 } };
    const expected = ["4", "3", "2", "1"];
    expect(ids(await places.findMany({ filter, controls }))).toEqual(expected);
    expect(ids(await places.search("dry", { filter, controls }))).toEqual(expected);
    const page = await places.searchWithCount("dry", { filter, controls });
    expect(ids(page.data)).toEqual(expected);
  });

  it("beside a relational predicate the join stays byte-wise", async () => {
    const filter = { color: "red", maker: { $some: { name: "CORE" } } };
    expect(sorted(await places.search("dry", { filter }))).toEqual(["1", "3"]);
    expect(ids(await places.geoSearch([0, 0], { filter }))).toEqual(["1", "3"]);
  });
});

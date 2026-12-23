import { DbError, DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { liveServer } from "../../../../db/test-kit/live-server";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Server-gated: `$search` / `$vectorSearch` run on Atlas or on the
// `mongodb/mongodb-atlas-local` image only. Set `ATSCRIPT_MONGO_ATLAS_TEST_URL`
// (e.g. `mongodb://127.0.0.1:<port>/?directConnection=true`); each run creates
// and drops a database of its own.

const ENV = "ATSCRIPT_MONGO_ATLAS_TEST_URL";
const atlas = liveServer([ENV], "");

type Row = Record<string, any>;

let client: MongoClient;
let db: Db;
let items: any;
let notes: any;
let makers: any;

/** A unit vector at `deg` degrees from {@link QUERY}. */
const at = (deg: number) => {
  const rad = (deg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad), 0];
};
const QUERY = [1, 0, 0];

// Angles 0–15 reach the model's threshold (0.97 ⇒ up to about 19.9 degrees).
const ITEMS: Row[] = [
  { _id: "1", body: "dry one", color: "red", city: "Zurich", brand: "acme", qty: 1, deg: 0 },
  { _id: "2", body: "dry two", color: "Red", city: "Zürich", brand: "Acme", qty: 2, deg: 5 },
  { _id: "3", body: "dry three", color: "RED", city: "zurich", brand: "acme", qty: 3, deg: 10 },
  { _id: "4", body: "dry four", color: "blue", city: "Bern", brand: "acme", qty: 4, deg: 15 },
  { _id: "5", body: "dry five", city: "bern", brand: "other", qty: 5, deg: 40 },
  { _id: "6", body: "wet six", color: "red", city: "Bern", brand: "acme", qty: 6, deg: 60 },
  { _id: "7", body: "wet seven", color: "Green", city: "Basel", brand: "acme", qty: 7, deg: 90 },
  { _id: "8", body: "wet eight", color: "RED", city: "Basel", brand: "acme", qty: 8, deg: 120 },
];
const DRY = ["1", "2", "3", "4", "5"];

const ids = (rows: Row[]) => rows.map((r) => String(r._id));
const sorted = (rows: Row[]) => ids(rows).toSorted();

/** Creates the search indexes once the rows are in, so a READY index holds every row. */
async function searchReady(collection: string, count: number): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const list = (await db.collection(collection).listSearchIndexes().toArray()) as Row[];
    if (list.length === count && list.every((i) => i.status === "READY" && i.queryable)) return;
    if (Date.now() > deadline) throw new Error(`search indexes of ${collection} never got ready`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe.skipIf(!process.env[ENV])("[atlas live] text and vector search", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx: Record<string, any> = await import("./fixtures/search-filters.as");
    const { MongoClient: MC } = await import("mongodb");
    client = new MC(atlas.url, { serverSelectionTimeoutMS: 10_000 });
    await client.connect().catch((error: unknown) => {
      throw atlas.error("MongoDB Atlas connection failed", error);
    });
    db = client.db(`atscript_search_${Date.now().toString(36)}`);
    const space = new DbSpace(() => new MongoAdapter(db, client));
    items = space.getTable(fx.SfItem);
    notes = space.getTable(fx.SfNote);
    makers = space.getTable(fx.SfMaker);
    await makers.insertMany([
      { _id: "m1", name: "Core" },
      { _id: "m2", name: "Other" },
    ]);
    await items.insertMany(
      ITEMS.map(({ deg, ...row }) => ({
        ...row,
        parts: [{ name: "gasket" }, { name: "valve" }],
        spec: { note: "a soft seal" },
        makerId: Number(row._id) % 2 ? "m1" : "m2",
        embedding: at(deg),
        second: at(120 - deg),
      })),
    );
    await notes.insertMany([
      { _id: "n1", body: "a dry cough", tags: ["dry"], parts: [{ name: "dry part" }] },
    ]);
    await syncSchema(space, [fx.SfMaker, fx.SfItem, fx.SfNote]);
    await Promise.all([searchReady("sf_items", 3), searchReady("sf_notes", 1)]);
  }, 180_000);

  afterAll(async () => {
    await db?.dropDatabase().catch(() => {});
    await client?.close();
  });

  const search = (filter: Row, controls: Row = {}, index?: string): Promise<Row[]> =>
    items.search("dry", { filter, controls }, index);
  const vector = (filter: Row, controls: Row = {}): Promise<Row[]> =>
    items.vectorSearch(QUERY, { filter, controls });

  /** The same request without the search, over the rows the search hits. */
  const plain = (filter: Row, controls: Row = {}, hits: readonly string[] = DRY): Promise<Row[]> =>
    items.findMany({ filter: { $and: [filter, { _id: { $in: hits } }] }, controls });

  describe("text search", () => {
    it("pages by $limit / $skip / $sort and counts every hit", async () => {
      expect(sorted(await search({}))).toEqual(DRY);
      expect(await search({}, { $limit: 2 })).toHaveLength(2);
      expect(ids(await search({}, { $sort: { qty: -1 }, $skip: 1, $limit: 2 }))).toEqual([
        "4",
        "3",
      ]);
      const page = await items.searchWithCount("dry", {
        filter: {},
        controls: { $sort: { qty: 1 }, $limit: 2 },
      });
      expect([ids(page.data), page.count]).toEqual([["1", "2"], 5]);
      const filtered = await items.searchWithCount("dry", {
        filter: { qty: { $gte: 3 } },
        controls: { $sort: { qty: 1 }, $limit: 1 },
      });
      expect([ids(filtered.data), filtered.count]).toEqual([["3"], 3]);
    });

    it("reaches a string inside a list of objects", async () => {
      expect(await items.search("gasket", { filter: {}, controls: {} })).toHaveLength(8);
    });

    it.each<[string, Row]>([
      ["equality", { color: "red" }],
      ["$ne", { color: { $ne: "red" } }],
      ["$in", { color: { $in: ["RED", "BLUE"] } }],
      ["$nin", { color: { $nin: ["RED"] } }],
      ["a range", { color: { $gte: "BLUE", $lt: "RED" } }],
      ["$or", { $or: [{ color: "BLUE" }, { qty: 1 }] }],
      ["$not", { $not: { color: "RED" } }],
      ["a 'unicode' field", { city: "ZURICH" }],
      ["both collated fields", { color: "RED", city: "zurich" }],
      ["beside a byte-wise one", { color: { $ne: "zzz" }, brand: "acme" }],
      ["beside a byte-wise $ne", { city: { $ne: "zzz" }, brand: { $ne: "acme" } }],
      ["a byte-wise field", { brand: "acme" }],
    ])("a filter beside it compares like the plain read: %s", async (_label, filter) => {
      const expected = sorted(await plain(filter));
      expect(sorted(await search(filter))).toEqual(expected);
      const page = await items.searchWithCount("dry", { filter, controls: { $limit: 1 } });
      expect(page.count).toBe(expected.length);
      const counted = await items.searchWithCount("dry", { filter, controls: { $limit: 0 } });
      expect([counted.data, counted.count]).toEqual([[], expected.length]);
      const snippets = await items.searchWithCount("dry", {
        filter,
        controls: { $snippet: "body" },
      });
      expect([sorted(snippets.data), snippets.count]).toEqual([expected, expected.length]);
    });

    it("a byte-wise field beside a collated one compares exactly", async () => {
      const [upper, lower] = ["Acme", "acme"].map((brand) => ({ color: { $ne: "zzz" }, brand }));
      expect(sorted(await search(upper!))).toEqual(["2"]);
      expect(sorted(await search(lower!))).toEqual(["1", "3", "4"]);
      expect(sorted(await vector(upper!, { $threshold: 0 }))).toEqual(["2"]);
      expect(sorted(await plain(lower!))).toEqual(["1", "3", "4"]);
    });

    it("'nocase' and 'unicode' values match whatever their case (and accents)", async () => {
      expect(sorted(await search({ color: "red" }))).toEqual(["1", "2", "3"]);
      expect(sorted(await search({ city: "zurich" }))).toEqual(["1", "2", "3"]);
    });

    it("$sort beside a collated filter orders like the plain read", async () => {
      for (const controls of [
        { $sort: { color: 1, _id: -1 } },
        { $sort: { color: -1, _id: 1 }, $skip: 1, $limit: 2 },
        { $sort: { city: 1, qty: 1 } },
      ]) {
        const filter = { color: { $in: ["red", "blue"] } };
        const expected = ids(await plain(filter, controls));
        expect(ids(await search(filter, controls))).toEqual(expected);
        const page = await items.searchWithCount("dry", { filter, controls });
        expect([ids(page.data), page.count]).toEqual([expected, 4]);
      }
    });

    it("a grouped query beside it counts the rows of the list", async () => {
      const controls = {
        $search: "dry",
        $groupBy: ["brand"],
        $select: ["brand", { $fn: "count", $field: "*", $as: "n" }],
        $sort: { brand: 1 },
      };
      const groups = await items.aggregate({ filter: { color: "red" }, controls });
      expect(groups).toEqual([
        { brand: "Acme", n: 1 },
        { brand: "acme", n: 2 },
      ]);
    });

    it("a relational predicate in the filter keeps the join byte-wise", async () => {
      const filter = { color: "red", maker: { $some: { name: "CORE" } } };
      expect(sorted(await search(filter))).toEqual(["1", "3"]);
    });
  });

  describe("$snippet", () => {
    it("marks the hits of a text field, at the top and inside an object", async () => {
      const [row] = await search({ _id: "1" }, { $snippet: "body" });
      expect(row!.$snippet).toEqual([{ text: "dry", hit: true }, { text: " one" }]);
      const [nested] = await items.search("seal", {
        filter: {},
        controls: { $snippet: "spec.note", $limit: 1 },
      });
      expect(nested.$snippet).toEqual([{ text: "a soft " }, { text: "seal", hit: true }]);
      const [dynamic] = await notes.search("dry", {
        filter: {},
        controls: { $snippet: "body" },
      });
      expect(dynamic.$snippet).toContainEqual({ text: "dry", hit: true });
    });

    it("refuses a string inside a list of objects", async () => {
      for (const table of [items, notes]) {
        const error = await table
          .search("gasket", { filter: {}, controls: { $snippet: "parts.name" } })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DbError);
        expect(error.code).toBe("INVALID_QUERY");
        expect(error.message).toContain('"parts.name" is not a text field of search index');
      }
    });
  });

  describe("vector search", () => {
    it("the model's threshold applies whether the index is named or not", async () => {
      const near = ["1", "2", "3", "4"];
      expect(ids(await vector({}))).toEqual(near);
      expect(ids(await items.vectorSearch("meaning", QUERY, { filter: {} }))).toEqual(near);
      const page = await items.vectorSearchWithCount(QUERY, {
        filter: {},
        controls: { $limit: 3 },
      });
      // (the top-k is $skip + $limit: the count covers it)
      expect([ids(page.data), page.count]).toEqual([["1", "2", "3"], 3]);
      const rows = await vector({});
      expect(rows.every((r) => r.$score >= 0.97)).toBe(true);
    });

    it("$threshold overrides it, and an index without one keeps every row", async () => {
      expect(await vector({}, { $threshold: 0 })).toHaveLength(8);
      expect(await items.vectorSearch("loose", QUERY, { filter: {} })).toHaveLength(8);
    });

    it("pages by $limit / $skip, closest first", async () => {
      expect(ids(await vector({}, { $skip: 1, $limit: 2 }))).toEqual(["2", "3"]);
      expect(ids(await vector({}, { $threshold: 0, $sort: { qty: -1 }, $limit: 3 }))).toEqual([
        "3",
        "2",
        "1",
      ]);
    });

    it("a condition on a byte-wise pre-filter field fills the page", async () => {
      const rows = await vector({ brand: "other" }, { $threshold: 0, $limit: 1 });
      expect(ids(rows)).toEqual(["5"]);
      expect(ids(await vector({ qty: { $gt: 5 } }, { $threshold: 0, $limit: 2 }))).toEqual([
        "6",
        "7",
      ]);
    });

    it.each<[string, Row]>([
      ["equality", { color: "red" }],
      ["$ne", { color: { $ne: "red" } }],
      ["$in", { color: { $in: ["RED", "BLUE"] } }],
      ["a range", { color: { $gte: "BLUE", $lt: "RED" } }],
      ["a 'unicode' field", { city: "ZURICH" }],
      ["beside a byte-wise one", { color: "RED", brand: "acme", qty: { $lt: 7 } }],
      ["beside a byte-wise $ne", { color: { $ne: "blue" }, brand: { $ne: "acme" } }],
    ])(
      "a filter on a collated pre-filter field compares like the plain read: %s",
      async (_l, f) => {
        const all = ITEMS.map((row) => row._id as string);
        const expected = sorted(await plain(f, {}, all));
        expect(sorted(await vector(f, { $threshold: 0 }))).toEqual(expected);
        const page = await items.vectorSearchWithCount(QUERY, {
          filter: f,
          controls: { $threshold: 0 },
        });
        expect([sorted(page.data), page.count]).toEqual([expected, expected.length]);
      },
    );

    it("a condition on a collated field runs after the top-k cut", async () => {
      expect(ids(await vector({ color: "blue" }, { $threshold: 0, $limit: 3 }))).toEqual([]);
      expect(ids(await vector({ color: "blue" }, { $threshold: 0, $limit: 4 }))).toEqual(["4"]);
    });

    it("beside a relational predicate a 'nocase' field compares the same way", async () => {
      const filter = { color: "red", maker: { $some: { name: "CORE" } } };
      expect(ids(await vector(filter, { $threshold: 0 }))).toEqual(["1", "3"]);
    });
  });
});

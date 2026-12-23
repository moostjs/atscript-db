import { DbError } from "@atscript/db";
import { BSONRegExp } from "mongodb";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import type { MongoAdapter } from "../mongo-adapter";
import { createTestSpace, prepareFixtures } from "./test-utils";

// A filter, sort and count beside a search compare like the same read without
// one: the aggregation runs with the collation a plain `find` passes, and a
// condition on a collated field stays out of `$vectorSearch.filter`, which
// compares exactly. Pipelines only — `atlas-search.live.spec.ts` runs them.

const mongo = createTestSpace();
const NOCASE = { locale: "en", strength: 2 };
const UNICODE = { locale: "en", strength: 1 };
const VEC = [1, 0, 0];

let fx: Record<string, any>;
let aggregate: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/search-filters.as");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function tableOf(name: string) {
  const table = mongo.getTable(fx[name]) as any;
  const adapter = mongo.getAdapter(fx[name]) as unknown as MongoAdapter;
  aggregate = vi.fn(() => ({ toArray: async () => [] }));
  vi.spyOn(adapter, "collection", "get").mockReturnValue({ aggregate } as never);
  return table;
}

type Stage = Record<string, any>;
const pipelines = (): Stage[][] => aggregate.mock.calls.map((call) => call[0] as Stage[]);
const collations = () => aggregate.mock.calls.map((call) => call[1]?.collation);

describe("[mongo] the collation of a search aggregation", () => {
  const reads: Array<[string, string, (table: any, q: unknown) => Promise<unknown>]> = [
    ["search", "SfItem", (t, q) => t.search("dry", q)],
    ["searchWithCount", "SfItem", (t, q) => t.searchWithCount("dry", q)],
    ["search (classic text index)", "SfPlace", (t, q) => t.search("dry", q)],
    ["vectorSearch", "SfItem", (t, q) => t.vectorSearch(VEC, q)],
    ["vectorSearchWithCount", "SfItem", (t, q) => t.vectorSearchWithCount(VEC, q)],
    ["geoSearch", "SfPlace", (t, q) => t.geoSearch([0, 0], q)],
    ["geoSearchWithCount", "SfPlace", (t, q) => t.geoSearchWithCount([0, 0], q)],
  ];

  it.each(reads)("%s runs with the one a plain read of its filter has", async (_l, name, read) => {
    for (const [filter, collation] of [
      [{ color: "red" }, NOCASE],
      [{ $or: [{ color: { $gt: "a" } }, { _id: "1" }] }, NOCASE],
      [{ city: "bern" }, UNICODE],
      [{ color: "red", city: "bern" }, UNICODE],
      [{ body: "x" }, undefined],
      [{}, undefined],
    ]) {
      const table = tableOf(name);
      await read(table, { filter, controls: { $limit: 5 } });
      expect(collations().length).toBeGreaterThan(0);
      for (const used of collations()) expect(used).toEqual(collation);
    }
  });

  it.each(reads)("%s has none beside a relational predicate", async (_l, name, read) => {
    const table = tableOf(name);
    await read(table, { filter: { color: "red", maker: { $some: { name: "x" } } } });
    expect(collations()).toEqual([undefined]);
    expect(JSON.stringify(pipelines()[0])).toContain('"$lookup"');
  });

  it("a $snippet page and its count run with the same one", async () => {
    const table = tableOf("SfItem");
    await table.searchWithCount("dry", {
      filter: { color: "red" },
      controls: { $snippet: "body" },
    });
    expect(collations()).toEqual([NOCASE, NOCASE]);
  });
});

describe("[mongo] the vector pre-filter and collated fields", () => {
  it("a condition on a collated field filters after the search, the others before it", async () => {
    const table = tableOf("SfItem");
    await table.vectorSearch(VEC, {
      filter: { color: "red", brand: "acme", $and: [{ qty: { $gt: 1 } }, { city: "bern" }] },
      controls: { $limit: 10 },
    });
    const [search, ...rest] = pipelines()[0]!;
    expect(search!.$vectorSearch.filter).toEqual({
      $and: [{ brand: { $eq: "acme" } }, { qty: { $gt: 1 } }],
    });
    expect(search!.$vectorSearch.limit).toBe(10);
    // (the 'nocase' field keeps its accents beside the 'unicode' one)
    const red = { $and: [{ colour: "red" }, { colour: new BSONRegExp("^red\\z", "i") }] };
    expect(rest).toContainEqual({ $match: { $and: [red, { city: "bern" }] } });
  });

  it("a filter on collated fields only leaves the stage without one", async () => {
    const table = tableOf("SfItem");
    await table.vectorSearch(VEC, { filter: { color: { $in: ["red", "blue"] } } });
    expect(pipelines()[0]![0]!.$vectorSearch).not.toHaveProperty("filter");
    expect(pipelines()[0]).toContainEqual({ $match: { colour: { $in: ["red", "blue"] } } });
  });
});

describe("[mongo] the threshold of a vector search", () => {
  const MEANING = { $match: { __atscript_score: { $gte: 0.97 } } };

  it("is the one of the index that answers, named or not", async () => {
    const table = tableOf("SfItem");
    await table.vectorSearch(VEC, { filter: {} });
    await table.vectorSearchWithCount(VEC, { filter: {} });
    await table.vectorSearch("meaning", VEC, { filter: {} });
    for (const pipeline of pipelines()) expect(pipeline).toContainEqual(MEANING);
  });

  it("none on an index that declares none; $threshold wins", async () => {
    const table = tableOf("SfItem");
    await table.vectorSearch("loose", VEC, { filter: {} });
    expect(JSON.stringify(pipelines()[0])).not.toContain("$gte");
    await table.vectorSearch(VEC, { filter: {}, controls: { $threshold: 0.5 } });
    expect(pipelines()[1]).toContainEqual({ $match: { __atscript_score: { $gte: 0.5 } } });
  });
});

describe("[mongo] $snippet of a field inside a list of objects", () => {
  it.each(["SfItem", "SfNote"])("is refused like any field that is no text (%s)", async (name) => {
    const table = tableOf(name);
    const error = await table
      .search("dry", { filter: {}, controls: { $snippet: "parts.name" } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect(error.code).toBe("INVALID_QUERY");
    expect(error.errors[0]).toMatchObject({ path: "$snippet" });
    expect(error.message).toContain('Field "parts.name" is not a text field of search index');
    expect(aggregate).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vite-plus/test";

import type { DbQuery } from "@atscript/db";
import { MongoAdapter } from "../mongo-adapter";
import { buildMongoFilter } from "../mongo-filter";
import { createTestSpace, prepareFixtures } from "./test-utils";

// Integer members of a fulltext index (since 0.1.150): never part of the text
// index; matched by exact number when the whole term is a whole number —
// classic `$or` next to `$text` (index-backed, `$type`-guarded), Atlas `equals`.

const mongo = createTestSpace();

beforeAll(prepareFixtures);

let aggregate: ReturnType<typeof vi.fn>;
const EMPTY_QUERY: DbQuery = { filter: {}, controls: {} };

async function adapterOf(name: string): Promise<MongoAdapter> {
  const fx = await import("./fixtures/numeric-search.as");
  return mongo.getAdapter((fx as Record<string, any>)[name]) as unknown as MongoAdapter;
}

function mockAggregate(adapter: MongoAdapter) {
  aggregate = vi.fn(() => ({ toArray: async () => [] }));
  vi.spyOn(adapter, "collection", "get").mockReturnValue({ aggregate } as never);
}

const firstStage = () => (aggregate.mock.calls.at(-1)![0] as Record<string, unknown>[])[0]!;
const pipeline = () => aggregate.mock.calls.at(-1)![0] as Record<string, unknown>[];

afterEach(() => vi.restoreAllMocks());

describe("[mongo] classic text index with integer members", () => {
  let adapter: MongoAdapter;
  beforeEach(async () => {
    adapter = await adapterOf("NsItem");
    mockAggregate(adapter);
  });

  it("a whole-number term adds an index-backed, $type-guarded equality next to $text", async () => {
    await adapter.search("2946", EMPTY_QUERY);
    expect(firstStage()).toEqual({
      $match: {
        $or: [
          { $text: { $search: "2946" } },
          { ref_no: { $eq: 2946, $type: "number" } },
          { alt_no: { $eq: 2946, $type: "number" } },
        ],
      },
    });
    // exact-number rows first (since 0.1.186, as on the SQL adapters), then textScore, then _id
    const score = {
      integer: { $or: [{ $eq: ["$ref_no", 2946] }, { $eq: ["$alt_no", 2946] }] },
      text: { $meta: "textScore" },
    };
    expect(pipeline().slice(2)).toEqual([
      { $addFields: { __atscript_score: score } },
      { $sort: { "__atscript_score.integer": -1, "__atscript_score.text": -1, _id: 1 } },
      { $limit: 1000 },
      { $project: { __atscript_score: 0 } },
    ]);
  });

  it("an explicit $sort or $rank: false computes no exact-number order", async () => {
    await adapter.search("2946", { filter: {}, controls: { $sort: { title: 1 } } });
    expect(pipeline().slice(2)).toEqual([{ $sort: { title: 1 } }, { $limit: 1000 }]);
    await adapter.search("2946", { filter: {}, controls: { $rank: false } });
    expect(pipeline().slice(2)).toEqual([{ $sort: { _id: 1 } }, { $limit: 1000 }]);
  });

  it("a non-integer term is the plain $text match", async () => {
    await adapter.search("quokka", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: "quokka" } } });
    expect(pipeline()).toContainEqual({ $sort: { __atscript_score: -1, _id: 1 } });
    await adapter.search("02946", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: "02946" } } });
  });

  it("searchWithCount and the grouped aggregate share the stage", async () => {
    await adapter.searchWithCount("7", EMPTY_QUERY);
    expect(JSON.stringify(firstStage())).toContain('"ref_no":{"$eq":7,"$type":"number"}');
    aggregate.mockClear();
    await adapter.aggregate({
      filter: {},
      controls: { $groupBy: ["title"], $count: true, $search: "7" },
    } as any);
    expect(JSON.stringify(firstStage())).toContain('"alt_no":{"$eq":7,"$type":"number"}');
  });

  it("the text index definition excludes integer members", async () => {
    const index = adapter.getMongoSearchIndex()!;
    expect(index.type).toBe("text");
    expect(Object.keys((index as any).fields)).toEqual(["title"]);
    expect(adapter.getIntegerSearchMembers(index).map((f) => f.name)).toEqual(["ref_no", "alt_no"]);
    // the logical field list (visibility gate) still names the integer members
    expect(adapter.getSearchIndexes()[0]!.fields).toEqual(["title", "ref_no", "alt_no"]);
  });

  it("syncs a text index over the text members only", async () => {
    const col = {
      listIndexes: () => ({ toArray: async () => [] }),
      createIndex: vi.fn(async () => "ok"),
      dropIndex: vi.fn(async () => undefined),
      listSearchIndexes: () => ({ toArray: async () => [] }),
    };
    vi.spyOn(adapter, "collection", "get").mockReturnValue(col as never);
    vi.spyOn(adapter, "ensureCollectionExists").mockResolvedValue(undefined);
    await adapter.syncIndexes();
    const text = (col.createIndex.mock.calls as unknown as Array<[any, any]>).find(
      (c) => c[0] && Object.values(c[0]).includes("text"),
    )!;
    expect(text[0]).toEqual({ title: "text" });
    expect(text[1].weights).toEqual({ title: 1 });
  });
});

describe("[mongo] prefix integer members (@db.column.searchable 'prefix')", () => {
  // Why: a prefix member's branch next to `$text` is an index-backed, `$type`-guarded range;
  // the exact member keeps its equality; both lead the relevance order.
  it("a digits-only term adds a range branch per prefix range next to $text, ranked first", async () => {
    const adapter = await adapterOf("NsPrefix");
    mockAggregate(adapter);
    await adapter.search("180", EMPTY_QUERY);
    expect(firstStage()).toEqual({
      $match: {
        $or: [
          { $text: { $search: "180" } },
          { code: { $gte: 18000, $lte: 18099, $type: "number" } },
          { ref_no: { $eq: 180, $type: "number" } },
        ],
      },
    });
    expect(pipeline()[2]).toEqual({
      $addFields: {
        __atscript_score: {
          integer: {
            $or: [
              { $and: [{ $gte: ["$code", 18000] }, { $lte: ["$code", 18099] }] },
              { $eq: ["$ref_no", 180] },
            ],
          },
          text: { $meta: "textScore" },
        },
      },
    });
  });

  it("a term that gives the prefix member no range keeps the exact member's branch", async () => {
    const adapter = await adapterOf("NsPrefix");
    mockAggregate(adapter);
    await adapter.search("-180", EMPTY_QUERY);
    expect(firstStage()).toEqual({
      $match: {
        $or: [{ $text: { $search: "-180" } }, { ref_no: { $eq: -180, $type: "number" } }],
      },
    });
  });

  // Why: an integer-only index has no `$text` — a term with no range matches nothing.
  it("an integer-only prefix index matches by ranges, and nothing for other terms", async () => {
    const adapter = await adapterOf("NsPrefixId");
    mockAggregate(adapter);
    await adapter.search("4", EMPTY_QUERY);
    const match = (firstStage() as { $match: { $or: unknown[] } }).$match;
    expect(match.$or.slice(0, 2)).toEqual([
      { no: { $eq: 4, $type: "number" } },
      { no: { $gte: 40, $lte: 49, $type: "number" } },
    ]);
    expect(match.$or).toHaveLength(16);
    expect(pipeline()).toContainEqual({ $sort: { _id: 1 } });
    await adapter.search("abc", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { _id: { $in: [] } } });
  });

  // Why: Atlas reaches the number-mapped member with a `range` clause instead of `equals`.
  it("Atlas: a range clause on the number-mapped member next to the text clauses", async () => {
    const adapter = await adapterOf("NsAtlasPrefix");
    mockAggregate(adapter);
    const index = adapter.getMongoSearchIndex("ns_atlas_prefix") as any;
    expect(index.definition.mappings.fields.code).toEqual({ type: "number" });
    await adapter.search("180", EMPTY_QUERY, "ns_atlas_prefix");
    const should = (firstStage() as any).$search.compound.should as unknown[];
    expect(should).toContainEqual({ range: { path: "code", gte: 18000, lte: 18099 } });
    expect(JSON.stringify(should)).not.toContain("equals");
    await adapter.search("40000", EMPTY_QUERY, "ns_atlas_prefix");
    expect(JSON.stringify(firstStage())).not.toContain('"range"');
  });
});

describe("[mongo] integer-only fulltext index", () => {
  let adapter: MongoAdapter;
  beforeEach(async () => {
    adapter = await adapterOf("NsCode");
    mockAggregate(adapter);
  });

  it("matches by number without $text (no textScore), in _id order, and nothing for other terms", async () => {
    expect(adapter.isSearchable()).toBe(true);
    await adapter.search("4", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { id: { $eq: 4, $type: "number" } } });
    expect(JSON.stringify(pipeline())).not.toContain("textScore");
    // the primary key orders the rows, as on the SQL adapters (since 0.1.186; before, no order)
    expect(pipeline()).toContainEqual({ $sort: { _id: 1 } });
    await adapter.search("abc", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { _id: { $in: [] } } });
  });

  it("creates no text index and drops a stale one", async () => {
    const stale = {
      name: "atscript__fulltext__ns_codes_ft",
      key: { _fts: "text", _ftsx: 1 },
      weights: { label: 1 },
    };
    const col = {
      listIndexes: () => ({ toArray: async () => [stale] }),
      createIndex: vi.fn(async () => "ok"),
      dropIndex: vi.fn(async () => undefined),
      listSearchIndexes: () => ({ toArray: async () => [] }),
    };
    vi.spyOn(adapter, "collection", "get").mockReturnValue(col as never);
    vi.spyOn(adapter, "ensureCollectionExists").mockResolvedValue(undefined);
    await adapter.syncIndexes();
    const created = (col.createIndex.mock.calls as unknown as Array<[any, any]>).filter(
      (c) => c[1]?.name === "atscript__fulltext__ns_codes_ft",
    );
    expect(created).toEqual([]);
    expect(col.dropIndex).toHaveBeenCalledWith("atscript__fulltext__ns_codes_ft");
  });
});

describe("[mongo] integer members are per index", () => {
  let adapter: MongoAdapter;
  beforeEach(async () => {
    adapter = await adapterOf("NsTwoIdx");
    mockAggregate(adapter);
  });

  it("searching the default index ORs only ITS integer members", async () => {
    await adapter.search("48151623", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: "48151623" } } });
    // the gate sees exactly what the stage matches
    const infos = adapter.getSearchIndexes();
    expect(infos.find((i) => i.isDefault)!.fields).toEqual(["title"]);
  });

  it("the integer-only index is addressable by $index and reports its own fields", async () => {
    await adapter.search("48151623", EMPTY_QUERY, "ns_ids");
    expect(firstStage()).toEqual({
      $match: { internal_no: { $eq: 48151623, $type: "number" } },
    });
    const ids = adapter.getSearchIndexes().find((i) => i.name === "ns_ids")!;
    expect(ids.fields).toEqual(["internal_no"]);
    expect(ids.isDefault).toBe(false);
  });

  it("an integer-only index declared first does not become the default", async () => {
    const first = await adapterOf("NsIdsFirst");
    mockAggregate(first);
    const def = first.getMongoSearchIndex()!;
    expect(Object.keys((def as any).fields)).toEqual(["title"]);
    await first.search("quokka", EMPTY_QUERY);
    expect(firstStage()).toEqual({ $match: { $text: { $search: "quokka" } } });
    expect(first.getSearchIndexes().find((i) => i.isDefault)!.fields).toEqual(["title"]);
  });
});

describe("[mongo] Atlas search with integer members", () => {
  it("a static index maps the member as a number and ORs an equals clause", async () => {
    const adapter = await adapterOf("NsAtlas");
    mockAggregate(adapter);
    const index = adapter.getMongoSearchIndex("ns_atlas") as any;
    expect(index.definition.mappings.fields.ref_no).toEqual({ type: "number" });
    expect(index.paths).toContain("ref_no");
    await adapter.search("2946", EMPTY_QUERY, "ns_atlas");
    expect(firstStage()).toEqual({
      $search: {
        index: "atscript__search_text__ns_atlas",
        compound: {
          should: [
            { text: { query: "2946", path: { wildcard: "*" } } },
            { equals: { path: "ref_no", value: 2946 } },
          ],
          minimumShouldMatch: 1,
        },
      },
    });
  });

  it("a text-only term keeps the lone text clause", async () => {
    const adapter = await adapterOf("NsAtlas");
    mockAggregate(adapter);
    await adapter.search("quokka", EMPTY_QUERY, "ns_atlas");
    expect(firstStage()).toEqual({
      $search: {
        index: "atscript__search_text__ns_atlas",
        text: { query: "quokka", path: { wildcard: "*" } },
      },
    });
  });

  it("a dynamic index adds the equals clause too", async () => {
    const adapter = await adapterOf("NsAtlasDynamic");
    mockAggregate(adapter);
    await adapter.search("12", EMPTY_QUERY);
    expect(JSON.stringify(firstStage())).toContain('{"equals":{"path":"ref_no","value":12}}');
  });
});

/** The `text` / `autocomplete` operators of a `$search` body, the `embeddedDocument`-wrapped ones included. */
function textOps(node: unknown): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap(textOps);
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([k, v]) =>
    k === "text" || k === "autocomplete" ? [v as Record<string, unknown>] : textOps(v),
  );
}

describe("[mongo] Atlas index fuzzy on a whole-number term", () => {
  // Why: one edit turns "180" into "10", so index-level fuzzy on a number term returns
  // text noise next to the integer hits; a whole number on an index with integer members
  // is a number search. A request `$fuzzy` still applies.
  async function shouldOf(
    name: string,
    index: string,
    term: string,
    controls: Record<string, unknown> = {},
  ): Promise<unknown[]> {
    const adapter = await adapterOf(name);
    mockAggregate(adapter);
    await adapter.search(term, { filter: {}, controls } as unknown as DbQuery, index);
    return (firstStage() as any).$search.compound.should;
  }

  const noFuzzy = (should: unknown[]) => {
    const ops = textOps(should);
    // wildcard text, `name` autocomplete, embedded `contacts.name` text + autocomplete
    expect(ops.length).toBe(4);
    for (const op of ops) expect(op).not.toHaveProperty("fuzzy");
  };
  const withFuzzy = (should: unknown[]) => {
    const ops = textOps(should);
    expect(ops.length).toBeGreaterThan(0);
    for (const op of ops) expect(op.fuzzy).toEqual({ maxEdits: 1 });
  };

  it("a whole-number term runs the text clauses without the index's fuzzy, next to the range", async () => {
    const should = await shouldOf("NsAtlasFuzzy", "ns_atlas_fuzzy", "180");
    noFuzzy(should);
    for (const op of [
      { text: { query: "180", path: "contacts.name" } },
      { autocomplete: { query: "180", path: "contacts.name" } },
    ]) {
      expect(should).toContainEqual({ embeddedDocument: { path: "contacts", operator: op } });
    }
    expect(should).toContainEqual({ range: { path: "code", gte: 18000, lte: 18099 } });
    expect(should).toContainEqual({ equals: { path: "ref_no", value: 180 } });
  });

  it("a request $fuzzy still applies to a whole-number term", async () => {
    const should = await shouldOf("NsAtlasFuzzy", "ns_atlas_fuzzy", "180", { $fuzzy: 1 });
    withFuzzy(should);
    expect(textOps(should)).toHaveLength(4);
    expect(should).toContainEqual({ range: { path: "code", gte: 18000, lte: 18099 } });
  });

  it("a text term keeps the index's fuzzy", async () => {
    const should = await shouldOf("NsAtlasFuzzy", "ns_atlas_fuzzy", "acme");
    withFuzzy(should);
    expect(JSON.stringify(should)).not.toMatch(/"range"|"equals"/);
  });

  it("an index without integer members keeps its fuzzy on a number term", async () => {
    withFuzzy(await shouldOf("NsAtlasFuzzyText", "ns_atlas_fuzzy_text", "180"));
  });

  it("a negative whole number drops the fuzzy; a term with a leading zero is no whole number", async () => {
    const negative = await shouldOf("NsAtlasFuzzy", "ns_atlas_fuzzy", "-12");
    noFuzzy(negative);
    expect(negative).toContainEqual({ equals: { path: "ref_no", value: -12 } });
    const padded = await shouldOf("NsAtlasFuzzy", "ns_atlas_fuzzy", "007");
    withFuzzy(padded);
    expect(JSON.stringify(padded)).not.toMatch(/"range"|"equals"/);
  });
});

describe("[mongo] $integerRegex filter", () => {
  it("renders a regex over the long-converted decimal text", () => {
    const f = buildMongoFilter({ ref_no: { $integerRegex: "^29" } } as never);
    expect(f).toEqual({
      $expr: {
        $regexMatch: {
          input: {
            $toString: {
              $convert: { input: "$ref_no", to: "long", onError: null, onNull: null },
            },
          },
          regex: "^29",
        },
      },
    });
  });

  it("keeps the i/m/s/x flags only", () => {
    const f = buildMongoFilter({ n: { $integerRegex: /a/gi } } as never) as any;
    expect(f.$expr.$regexMatch.options).toBe("i");
  });
});

describe("[mongo] one text-bearing fulltext index per collection", () => {
  it("refuses a second fulltext name with text members", async () => {
    const fx = (await import("./fixtures/numeric-search.as")) as Record<string, any>;
    const adapter = mongo.getAdapter(fx.NsTwoText) as unknown as MongoAdapter;
    expect(() => adapter.getMongoSearchIndexes()).toThrow(
      /one text index per collection.*"main_ft", "alt_ft"/,
    );
  });

  it("keeps an additional integer-only fulltext index addressable by name", async () => {
    const adapter = await adapterOf("NsTextPlusInt");
    const indexes = adapter.getMongoSearchIndexes();
    expect(indexes.has("int_ft")).toBe(true);
    expect(adapter.getMongoSearchIndex()?.name).toBe("main_ft");
  });
});

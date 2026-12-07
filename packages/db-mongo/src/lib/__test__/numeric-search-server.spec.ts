import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Integer fulltext members against a real MongoDB (mongodb-memory-server):
// `$or` of `$text` and an index-backed `$type`-guarded equality — including an
// OPTIONAL unique member (partial index) — plus `$regex` on integer fields.

let fx: Record<string, any>;
let space: DbSpace;
let server: any;
let client: MongoClient;

const t = (type: unknown): any => space.getTable(type as never);
const ids = (rows: Array<Record<string, unknown>>) =>
  rows.map((r) => r.id as number).toSorted((a, b) => a - b);
/** A column of the rows, in the order they came. */
const column = (rows: Array<Record<string, unknown>>, key = "id") => rows.map((r) => r[key]);
const byId = (rows: Array<Record<string, unknown>>) =>
  rows.toSorted((a, b) => (a.id as number) - (b.id as number));

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/numeric-search.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("numsearch");
  space = new DbSpace(() => new MongoAdapter(db, client));
  const result = await new SchemaSync(space).run(
    [fx.NsItem, fx.NsCode, fx.NsFallback, fx.NsTwoIdx, fx.NsPrefix, fx.NsPrefixId],
    {
      force: true,
    },
  );
  expect(result.status).toBe("synced");
  await t(fx.NsItem).insertMany([
    { id: 1, title: "quokka login", ref_no: 29461277, alt_no: 700 },
    { id: 2, title: "payment 2946 timeout", ref_no: 15, alt_no: 29460 },
    { id: 3, title: "settings", ref_no: 2946 },
    { id: 4, title: "export", ref_no: -2946, alt_no: 12 },
    { id: 5, title: "dashboard", ref_no: 0, alt_no: 101 },
    { id: 6, title: "quokka sync", ref_no: 4242, alt_no: 2946 },
    { id: 7, title: "no alt", ref_no: 9 },
  ]);
  await t(fx.NsCode).insertMany([
    { id: 4, label: "a" },
    { id: 44, label: "b" },
  ]);
  await t(fx.NsFallback).insertMany([
    { id: 1, title: "a", ref_no: 29461277 },
    { id: 2, title: "b", ref_no: 15 },
    { id: 3, title: "c", ref_no: -2946 },
    { id: 4, title: "d", ref_no: 0 },
    { id: 5, title: "e", ref_no: 10000000000000000 },
  ]);
});

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

describe("[mongo] integer fulltext members (real server)", () => {
  it("creates one text index over the text members only", async () => {
    const indexes = await client.db("numsearch").collection("ns_items").indexes();
    const text = indexes.find((i) => i.name === "atscript__fulltext__ns_ft")!;
    expect(Object.keys(text.weights as object)).toEqual(["title"]);
  });

  it("a whole-number term finds the text token and the exact members, not substrings", async () => {
    const rows = await t(fx.NsItem).search("2946", {});
    expect(ids(rows)).toEqual([2, 3, 6]); // title token, ref_no, alt_no — NOT 29461277
    expect(ids(await t(fx.NsItem).search("29461277", {}))).toEqual([1]);
    expect(ids(await t(fx.NsItem).search("0", {}))).toEqual([5]);
    expect(await t(fx.NsItem).search("02946", {})).toEqual([]);
  });

  it("a negative term hits the exact member (and `-` negation never drops it)", async () => {
    expect(ids(await t(fx.NsItem).search("-2946", {}))).toEqual([4]);
  });

  // Since 0.1.186, as on the SQL adapters (before, the text hit came first).
  it("exact-number rows come before the text hits; among them text relevance, then _id", async () => {
    const order = (rows: Array<Record<string, unknown>>) => rows.map((r) => r.id);
    expect(order(await t(fx.NsItem).search("2946", {}))).toEqual([3, 6, 2]);
    // a row the number AND the text matched leads the exact-number group
    await t(fx.NsItem).insertOne({ id: 8, title: "refund 2946", ref_no: 2946 });
    try {
      expect(order(await t(fx.NsItem).search("2946", {}))).toEqual([8, 3, 6, 2]);
      const paged = await t(fx.NsItem).searchWithCount("2946", {
        controls: { $skip: 2, $limit: 2 },
      });
      expect(order(paged.data)).toEqual([6, 2]);
      expect(paged.count).toBe(4);
    } finally {
      await t(fx.NsItem).deleteOne(8);
    }
  });

  it("searchWithCount and a grouped $count agree", async () => {
    const res = await t(fx.NsItem).searchWithCount("2946", {});
    expect(res.count).toBe(3);
    const agg = await t(fx.NsItem).aggregate({
      filter: {},
      controls: { $groupBy: ["title"], $count: true, $search: "2946" },
    });
    expect(agg[0].count).toBe(3);
  });

  // Since 0.1.185 a row carries no score field (before, rows carried `_score`).
  it.each([
    ["no $select", {}],
    ["an inclusion $select", { $select: ["id", "title"] }],
    ["an exclusion $select", { $select: { alt_no: 0 } }],
  ])("search rows are the rows findMany returns, with %s", async (_, controls) => {
    const stored = byId(
      await t(fx.NsItem).findMany({ filter: { id: { $in: [2, 3, 6] } }, controls }),
    );
    expect(stored).toHaveLength(3);
    expect(byId(await t(fx.NsItem).search("2946", { controls }))).toEqual(stored);
    expect(byId((await t(fx.NsItem).searchWithCount("2946", { controls })).data)).toEqual(stored);
  });

  // An empty `$sort` is no sort, as on the SQL adapters: the relevance order
  // stays (before 0.1.186 the server refused the empty `$sort` stage, error 15976).
  it("an empty $sort keeps the relevance order", async () => {
    const ranked = await t(fx.NsItem).search("2946", {});
    const controls = { $sort: {} };
    expect(await t(fx.NsItem).search("2946", { controls })).toEqual(ranked);
    const counted = await t(fx.NsItem).searchWithCount("2946", { controls });
    expect(counted).toEqual({ data: ranked, count: 3 });
    // a grouped read runs as a pipeline too
    const grouped = await t(fx.NsItem).aggregate({
      filter: {},
      controls: { $groupBy: ["title"], $select: ["title"], $sort: {} },
    });
    expect(grouped).toHaveLength(7);
  });

  it("an integer-only index matches by number and nothing else", async () => {
    expect(ids(await t(fx.NsCode).search("4", {}))).toEqual([4]);
    expect(await t(fx.NsCode).search("04", {})).toEqual([]);
    expect(await t(fx.NsCode).search("abc", {})).toEqual([]);
    expect((await t(fx.NsCode).searchWithCount("abc", {})).count).toBe(0);
  });
});

describe("[mongo] prefix integer members (real server)", () => {
  beforeAll(async () => {
    await t(fx.NsPrefix).insertMany([
      { id: 1, title: "code 180 notes", code: 21800, ref_no: 7 },
      { id: 2, title: "alpha", code: 18000, ref_no: 1 },
      { id: 3, title: "beta", code: 18099 },
      { id: 4, title: "gamma", code: 18100, ref_no: 180 },
      { id: 5, title: "delta", code: 18050 },
      { id: 6, title: "eps", code: 11800 },
      { id: 7, title: "no code" },
    ]);
    await t(fx.NsPrefixId).insertMany(
      [4, 40, 45, 400, 5, 14].map((no, i) => ({ id: i + 1, no, label: `l${no}` })),
    );
  });

  // Why: the range branches next to `$text` must be index-backed (else error 291) — an
  // optional member's partial unique index serves the `$type`-guarded range — and the
  // integer-arm rows rank first.
  it("a digits-only term: prefix range OR exact member OR text, integer-arm rows first", async () => {
    expect(column(await t(fx.NsPrefix).search("180", {}))).toEqual([2, 3, 4, 5, 1]);
    expect((await t(fx.NsPrefix).searchWithCount("180", {})).count).toBe(5);
    expect(ids(await t(fx.NsPrefix).search("18050", {}))).toEqual([5]);
  });

  it("an integer-only prefix index matches by prefix, and nothing for other terms", async () => {
    expect(column(await t(fx.NsPrefixId).search("4", {}), "no")).toEqual([4, 40, 45, 400]);
    expect(await t(fx.NsPrefixId).search("abc", {})).toEqual([]);
  });

  // Why: the fallback's ranges reach MAX_SAFE_INTEGER, and its match-nothing fragment is `$or: []`.
  it("the fallback's filters: bounds past the 32-bit range compare; an empty $or matches nothing", async () => {
    const filter = { ref_no: { $gte: 10, $lte: Number.MAX_SAFE_INTEGER } };
    expect(ids(await t(fx.NsFallback).findMany({ filter }))).toEqual([1, 2]); // not 10^16
    const none = { $and: [{ id: { $gt: 0 } }, { $or: [] }] };
    expect(await t(fx.NsFallback).findMany({ filter: none })).toEqual([]);
    expect(await t(fx.NsFallback).count({ filter: none })).toBe(0);
  });
});

describe("[mongo] integer members are per index (real server)", () => {
  beforeAll(async () => {
    await t(fx.NsTwoIdx).insertMany([
      { id: 1, title: "alpha", internal_no: 48151623 },
      { id: 2, title: "48151623 beta", internal_no: 7 },
    ]);
  });

  it("the default index does not match a hidden integer in the other index", async () => {
    // only the title token hits; internal_no (second index) is not matched
    expect(ids(await t(fx.NsTwoIdx).search("48151623", {}))).toEqual([2]);
  });

  it("the integer-only index answers by number when named", async () => {
    expect(ids(await t(fx.NsTwoIdx).search("48151623", {}, "ns_ids"))).toEqual([1]);
    expect(await t(fx.NsTwoIdx).search("alpha", {}, "ns_ids")).toEqual([]);
  });
});

describe("[mongo] $regex on integer fields (real server)", () => {
  const match = async (pattern: string) =>
    ids(await t(fx.NsFallback).findMany({ filter: { ref_no: { $regex: pattern } } }));

  it("matches the decimal text of the stored number", async () => {
    expect(await match("/2946/")).toEqual([1, 3]);
    expect(await match("/^29/")).toEqual([1]);
    expect(await match("/-29/")).toEqual([3]);
    expect(await match("/0/")).toEqual([4, 5]);
    // a 10^16 double prints as 10000000000000000, not 1e+16
    expect(await match("/^1000000000000000/")).toEqual([5]);
  });

  it("composes inside $or / $not", async () => {
    const rows = await t(fx.NsFallback).findMany({
      filter: { $or: [{ ref_no: /^15$/ }, { title: { $regex: "/^c$/" } }] },
    });
    expect(ids(rows)).toEqual([2, 3]);
    const none = await t(fx.NsFallback).findMany({ filter: { $not: { ref_no: /2946/ } } });
    expect(ids(none)).toEqual([2, 4, 5]);
  });
});

describe("[mongo] why every member needs an index backing", () => {
  it("an unindexed member next to $text is refused by MongoDB (error 291)", async () => {
    const col = client.db("numsearch").collection("ns_items");
    await expect(
      col
        .aggregate([{ $match: { $or: [{ $text: { $search: "x" } }, { title: "nope-no-index" }] } }])
        .toArray(),
    ).rejects.toThrow(/291|indexed/);
  });

  it("the $type-guarded equality uses the partial unique index of an optional member", async () => {
    const col = client.db("numsearch").collection("ns_items");
    const rows = await col
      .aggregate([
        {
          $match: {
            $or: [{ $text: { $search: "zzzz" } }, { alt_no: { $eq: 2946, $type: "number" } }],
          },
        },
      ])
      .toArray();
    expect(rows.map((r) => r.id)).toEqual([6]);
  });
});

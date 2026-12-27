import { DbError, DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { buildViewPipeline } from "../mongo-view-pipeline";
import { prepareFixtures } from "./test-utils";

// A grouped query and a read of a view take no operation-wide collation: they
// compare and group a collated field on its own, so they agree with a list of the
// table, and refuse what cannot be compared that way (mongodb-memory-server).

type Row = Record<string, any>;

let server: any;
let client: MongoClient;
let space: DbSpace;
let fx: Record<string, any>;
let items: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/collated-reads.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("collated_reads");
  space = new DbSpace(() => new MongoAdapter(db, client));
  await syncSchema(space, [
    fx.CrMaker,
    fx.CrItem,
    fx.CrRef,
    fx.CrOwn,
    fx.CrExtended,
    fx.CrChained,
    fx.CrTotal,
    fx.CrTone,
    fx.CrToneRange,
    fx.CrToneSize,
    fx.CrRed,
    fx.CrCoreItem,
    fx.CrSizeCount,
    fx.CrTopRed,
  ]);
  await (space.getTable(fx.CrMaker) as any).insertMany([
    { id: 1, name: "Core" },
    { id: 2, name: "Other" },
  ]);
  items = space.getTable(fx.CrItem);
  const row = (
    id: number,
    color: string | undefined,
    city: string,
    size: string,
    code: string,
  ) => ({
    id,
    body: "dry",
    ...(color ? { color } : {}),
    city,
    size,
    spec: { code },
    makerId: id % 2 ? 1 : 2,
  });
  await items.insertMany([
    row(1, "red", "Bern", "S", "x"),
    row(2, "Red", "bern", "s", "X"),
    row(3, "RED", "Basel", "S", "y"),
    row(4, "blue", "Basel", "L", "y"),
    row(5, undefined, "Basel", "L", "z"),
  ]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

const ids = (rows: Row[]) => rows.map((r) => Number(r.id)).toSorted((a, b) => a - b);
const view = (name: string) => space.getView(fx[name]) as any;
const COUNT = { $fn: "count", $field: "*", $as: "n" };
const total = (rows: Row[]) => rows.reduce((sum, r) => sum + r.n, 0);

async function refused(run: () => Promise<unknown>): Promise<DbError> {
  const error = await run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DbError);
  return error as DbError;
}

const FILTERS: Array<[string, Row]> = [
  ["equality", { color: "red" }],
  ["$ne", { color: { $ne: "red" } }],
  ["$in", { color: { $in: ["RED", "BLUE", null] } }],
  ["$nin", { color: { $nin: ["RED"] } }],
  ["$or / $not", { $or: [{ color: "BLUE" }, { $not: { color: { $ne: "RED" } } }] }],
  ["$regex", { color: { $regex: "^r" } }],
  ["a byte-wise field", { size: "S" }],
  ["a field inside an object", { "spec.code": "X" }],
];

describe("[mongo] a grouped query compares collated fields like a list", () => {
  it.each(FILTERS)("%s: the groups count the rows of the list", async (_label, filter) => {
    const rows = await items.findMany({ filter });
    const controls = { $groupBy: ["size"], $select: ["size", COUNT] };
    expect(total(await items.aggregate({ filter, controls }))).toBe(rows.length);
    const searched = { ...controls, $search: "dry" };
    expect(total(await items.aggregate({ filter, controls: searched }))).toBe(rows.length);
    const sizes = new Set(rows.map((r: Row) => r.size));
    const counted = await items.aggregate({
      filter,
      controls: { $groupBy: ["size"], $count: true },
    });
    expect(counted[0].count).toBe(sizes.size);
  });

  it("a 'nocase' key makes one group of its spellings, an exact one beside it does not", async () => {
    const grouped = (keys: string[], more: Row = {}) =>
      items.aggregate({
        filter: {},
        controls: { $groupBy: keys, $select: [...keys, COUNT], $sort: { n: -1 }, ...more },
      });
    expect(await grouped(["color"], { $sort: { n: -1, color: 1 } })).toEqual([
      { color: "RED", n: 3 },
      { color: null, n: 1 },
      { color: "blue", n: 1 },
    ]);
    expect(await grouped(["color"], { $sort: undefined, $count: true })).toEqual([{ count: 3 }]);
    expect(await grouped(["color"], { $having: { color: "red" } })).toEqual([
      { color: "RED", n: 3 },
    ]);
    expect(await grouped(["color", "size"], { $having: { color: "red" } })).toEqual([
      { color: "RED", size: "S", n: 2 },
      { color: "Red", size: "s", n: 1 },
    ]);
    expect(await grouped(["spec.code"], { $limit: 1, $sort: { "spec.code": 1 } })).toEqual([
      { spec: { code: "X" }, n: 2 },
    ]);
  });

  it("countDistinct counts what groups apart", async () => {
    const distinct = ($field: string | string[], $as: string) => ({
      $fn: "countDistinct",
      $field,
      $as,
    });
    const [row] = await items.aggregate({
      filter: {},
      controls: {
        $groupBy: [],
        $select: [
          distinct("color", "colors"),
          distinct("size", "sizes"),
          distinct(["color", "size"], "both"),
          { ...distinct("spec.code", "codes"), $where: { color: "red" } },
        ],
      },
    });
    expect(row).toEqual({ colors: 2, sizes: 3, both: 3, codes: 2 });
  });

  it("a group of a two-level aggregate, and of a view", async () => {
    const rows = await items.aggregate({
      filter: { color: "red" },
      controls: {
        $from: { $groupBy: ["color", "size"], $select: ["color", "size", COUNT] },
        $groupBy: ["color"],
        $select: [
          "color",
          { $fn: "sum", $field: "n", $as: "all" },
          { $fn: "count", $field: "*", $as: "groups" },
        ],
      },
    });
    expect(rows).toEqual([{ color: "RED", all: 3, groups: 2 }]);
    const tones = await view("CrTone").findMany({ controls: { $sort: { n: -1 } } });
    expect(tones).toEqual([
      { tone: "RED", n: 3, codes: 2, sizes: 2 },
      { tone: null, n: 1, codes: 1, sizes: 1 },
    ]);
  });

  it("conditions inside a view: filter, join, aggregates, having", async () => {
    expect(ids(await view("CrRed").findMany({}))).toEqual([1, 3]);
    const joined = await view("CrCoreItem").findMany({ controls: { $sort: { id: 1 } } });
    expect(joined.map((r: Row) => r.makerName)).toEqual(["Core", null, "Core", null, "Core"]);
    // (as in SQL, a row without a color is not "other")
    const counts = await view("CrSizeCount").findMany({ controls: { $sort: { size: 1 } } });
    expect(counts).toEqual([
      { size: "L", reds: 0, others: 1, listed: 1, codes: 0 },
      { size: "S", reds: 2, others: 0, listed: 2, codes: 2 },
      { size: "s", reds: 1, others: 0, listed: 1, codes: 1 },
    ]);
    const tops = await view("CrTopRed").findMany({ controls: { $sort: { size: 1 } } });
    expect(tops.map((r: Row) => r.size)).toEqual(["S", "s"]);
  });

  // Why: a pattern per text made a list of 200 texts 20 times slower.
  it("the texts of a list are one pattern", () => {
    const pipeline = JSON.stringify(buildViewPipeline(view("CrSizeCount")));
    expect(pipeline).toContain("(?:red|BLUE)");
  });

  it("a view condition by a range compares the shown text, as before", async () => {
    const rows = await view("CrToneRange").findMany({ controls: { $sort: { tone: 1 } } });
    expect(rows).toEqual([{ size: "L", tone: "blue", n: 1 }]);
  });

  it("a filter on another key of a grouped view uses an index", async () => {
    const db = client.db("collated_reads");
    await db.collection("cr_items").createIndex({ sz: 1 });
    const plan = await db.collection("cr_tone_sizes").find({ size: "S" }).explain("queryPlanner");
    await db.collection("cr_items").dropIndex("sz_1");
    expect(JSON.stringify(plan)).toContain("IXSCAN");
  });

  it("the revision of a view names the columns that ignore case", () => {
    const revision = (name: string) => view(name).dbAdapter.viewRenderRevision();
    expect(revision("CrTone")).toBe("5:tone,codes");
    expect(revision("CrToneSize")).toBe("5:tone");
    expect(revision("CrRed")).toBe("5:cr_items.color");
    expect(revision("CrCoreItem")).toBe("5:cr_makers.name");
    expect(revision("CrSizeCount")).toBe("5:codes,cr_items.color");
    expect(revision("CrTopRed")).toBe("5:top");
    expect([revision("CrTotal"), revision("CrRef")]).toEqual(["4", "4"]);
  });

  it("letters beyond a to z: each group has as many rows as its own filter finds", async () => {
    const colors = ["Москва", "МОСКВА", "москва", "Élan", "élan", "elan", "ΟΔΟΣ", "οδος", "$x", ""];
    await items.insertMany(
      colors.map((color, i) => ({
        id: 200 + i,
        body: "far",
        color,
        city: "",
        size: "",
        spec: { code: "" },
      })),
    );
    try {
      const own = { id: { $gte: 200 } };
      const rows = await items.aggregate({
        filter: own,
        controls: { $groupBy: ["color"], $select: ["color", COUNT], $sort: { color: 1 } },
      });
      expect(rows.map((r: Row) => r.n).toSorted()).toEqual([1, 1, 1, 2, 2, 3]);
      for (const { color, n } of rows) {
        expect(colors).toContain(color);
        expect(await items.count({ filter: { ...own, color } }), color).toBe(n);
      }
    } finally {
      await items.deleteMany({ id: { $gte: 200 } });
    }
  });

  it("$where counts the rows the same filter lists", async () => {
    for (const [, filter] of FILTERS) {
      const [row] = await items.aggregate({
        filter: {},
        controls: { $groupBy: [], $select: [{ ...COUNT, $where: filter }] },
      });
      expect(row.n, JSON.stringify(filter)).toBe(await items.count({ filter }));
    }
  });

  it("$having compares a group key and a min / max by its field's collation", async () => {
    const byColor = await items.aggregate({
      filter: {},
      controls: { $groupBy: ["color"], $select: ["color", COUNT], $having: { color: "RED" } },
    });
    expect(total(byColor)).toBe(3);
    const top = { $fn: "max", $field: "color", $as: "top" };
    const bySize = await items.aggregate({
      filter: {},
      controls: { $groupBy: ["size"], $select: ["size", top], $having: { top: "RED" } },
    });
    expect(bySize.map((r: Row) => r.size).toSorted()).toEqual(["S", "s"]);
  });

  it("both levels of a two-level aggregate", async () => {
    const rows = await items.aggregate({
      filter: { color: { $in: ["RED", "blue"] } },
      controls: {
        $from: { $groupBy: ["color", "size"], $select: ["color", "size", COUNT] },
        $groupBy: [],
        $select: [
          { $fn: "sum", $field: "n", $as: "all" },
          { $fn: "sum", $field: "n", $as: "red", $where: { color: "RED" } },
        ],
      },
    });
    expect(rows).toEqual([{ all: 4, red: 3 }]);
  });

  it("refuses what cannot be compared per field, naming no relational predicate", async () => {
    const grouped = (filter: Row, extra: Row = {}) =>
      items.aggregate({
        filter,
        controls: { $groupBy: ["size"], $select: ["size", COUNT], ...extra },
      });
    for (const [run, path] of [
      [() => grouped({ color: { $gt: "a" } }), "color"],
      [() => grouped({ city: "bern" }), "city"],
      [() => grouped({}, { $select: ["size", { ...COUNT, $where: { city: "bern" } }] }), "city"],
    ] as const) {
      const error = await refused(run);
      expect(error.code).toBe("NOT_SUPPORTED");
      expect(error.errors[0]!.path).toBe(path);
      expect(error.message).not.toMatch(/relational|\$lookup/);
    }
    const beside = await refused(() =>
      grouped({ color: { $gt: "a" }, maker: { $some: { name: "core" } } }),
    );
    const inside = await refused(() =>
      (space.getTable(fx.CrMaker) as any).findMany({
        filter: { items: { $some: { color: { $gt: "a" } } } },
      }),
    );
    for (const error of [beside, inside]) {
      expect(error.code).toBe("REL_FILTER_NOT_SUPPORTED");
      expect(error.errors[0]!.path).toBe("color");
      expect(error.message).not.toContain("colour");
    }
  });
});

/** Rows whose strings differ by case and accent, and a reference comparison of each field. */
const MIXED = Array.from({ length: 12 }, (_, i) => ({
  id: 100 + i,
  body: "mixed",
  city: ["Zürich", "zurich", "Bern"][i % 3]!,
  color: ["red", "RED", "réd", "blue"][i % 4]!,
  size: ["acme", "ACME", "Acme"][i % 3]!,
  spec: { code: ["x", "X"][i % 2]!, ...(i % 4 ? { kind: ["k", "K", "k|K"][i % 3]! } : {}) },
  tags: [["a", "b"], ["A"], [], ["é"]][i % 4]!,
  marks: [
    ["a", "b"],
    ["A", "B"],
    ["A", "b"],
  ][i % 3]!,
  note: [{ text: "a", parts: ["b", "C"] }, { text: "A", parts: ["b", "C"] }, { text: "A" }, "a"][
    i % 4
  ]!,
  makerId: 1,
  at: [0, i / 100] as [number, number],
}));
const collator = (sensitivity: "accent" | "base") => {
  const { compare } = new Intl.Collator("en", { sensitivity });
  return (a: unknown, b: unknown) =>
    typeof a === "string" && typeof b === "string" ? compare(a, b) === 0 : a === b;
};
const SAME: Record<string, (a: unknown, b: unknown) => boolean> = {
  city: collator("base"),
  color: collator("accent"),
  tags: collator("accent"),
  "spec.code": collator("accent"),
};
const equal = (field: string, stored: unknown, value: unknown): boolean => {
  const same = SAME[field] ?? Object.is;
  if (value === null) return stored === undefined;
  if (field === "note") return JSON.stringify(stored) === JSON.stringify(value);
  return Array.isArray(stored) ? stored.some((v) => same(v, value)) : same(stored, value);
};
function matches(row: Row, filter: Row): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (key === "$and") return value.every((f: Row) => matches(row, f));
    if (key === "$or") return value.some((f: Row) => matches(row, f));
    if (key === "$not") return !matches(row, value);
    const stored = key.split(".").reduce<any>((at, part) => at?.[part], row);
    const [first] = Object.entries((value ?? {}) as Row);
    const [op, operand] = first?.[0].startsWith("$") ? first : ["$eq", value];
    const hit = (op === "$in" || op === "$nin" ? operand : [operand]).some((v: unknown) =>
      equal(key, stored, v),
    );
    return op === "$ne" || op === "$nin" ? !hit : hit;
  });
}

describe("[mongo] every field compares by its own collation, whatever else is in the filter", () => {
  beforeAll(async () => {
    await items.syncIndexes();
    await items.insertMany(MIXED);
  });
  afterAll(async () => {
    await items.deleteMany({ id: { $gte: 100 } });
  });

  const COLLATED: Row[] = [
    { color: "RED" },
    { color: { $ne: "zzz" } },
    { city: "ZURICH" },
    { city: { $ne: "zzz" }, color: { $in: ["RED", "BLUE"] } },
    { tags: "A" },
  ];
  const EXACT: Row[] = [
    { size: "acme" },
    { size: { $ne: "acme" } },
    { size: { $in: ["acme", "Acme", "x"] } },
    { size: { $nin: ["ACME", null] } },
    { "spec.kind": "k" },
    { "spec.kind": { $in: ["K", null] } },
    { "spec.kind": { $nin: ["k|K"] } },
    { marks: "a" },
    { marks: { $ne: "a" } },
    { marks: { $in: ["a", "B"] } },
    { marks: { $nin: ["A", "x"] } },
    { note: { $eq: { text: "a", parts: ["b", "C"] } } },
    { note: { $ne: { text: "a", parts: ["b", "C"] } } },
    { note: { $in: [{ text: "A" }, "a", null] } },
    { $or: [{ size: "ACME" }, { "spec.kind": "k" }] },
    { $not: { size: "ACME" } },
    { "spec.code": "X", size: "Acme" },
    { color: "red" },
    { tags: { $in: ["B", "É"] } },
    { tags: { $nin: ["B", "É"] } },
  ];

  it("find, count, pages, text and geo search", async () => {
    for (const collated of COLLATED) {
      for (const exact of EXACT) {
        const filter = { $and: [{ id: { $gte: 100 } }, collated, exact] };
        const label = JSON.stringify(filter);
        const expected = MIXED.filter((row) => matches(row, { $and: [collated, exact] })).map(
          (row) => row.id,
        );
        expect(ids(await items.findMany({ filter })), label).toEqual(expected);
        expect(await items.count({ filter }), label).toBe(expected.length);
        const page = await items.findManyWithCount({ filter, controls: { $limit: 1 } });
        expect(page.count, label).toBe(expected.length);
        expect(ids(await items.search("mixed", { filter })), label).toEqual(expected);
        const found = await items.searchWithCount("mixed", { filter, controls: { $limit: 1 } });
        expect(found.count, label).toBe(expected.length);
        expect(ids(await items.geoSearch([0, 0], { filter })), label).toEqual(expected);
      }
    }
  });

  it("a grouped total and a view agree with the list", async () => {
    const collated = { color: { $in: ["RED", "BLUE"] }, id: { $gte: 100 } };
    for (const exact of EXACT) {
      const filter = { $and: [collated, exact] };
      const expected = MIXED.filter((row) =>
        matches(row, { $and: [{ color: collated.color }, exact] }),
      );
      const [row] = await items.aggregate({ filter, controls: { $groupBy: [], $select: [COUNT] } });
      expect(row.n, JSON.stringify(exact)).toBe(expected.length);
      const [where] = await items.aggregate({
        filter: {},
        controls: { $groupBy: [], $select: [{ ...COUNT, $where: filter }] },
      });
      expect(where.n, JSON.stringify(exact)).toBe(expected.length);
      const viewed = await view("CrExtended").findMany({ filter });
      expect(ids(viewed), JSON.stringify(exact)).toEqual(expected.map((r) => r.id));
    }
  });

  it("a $with relation read by finds of its own", async () => {
    const makers = space.getTable(fx.CrMaker) as any;
    const [maker] = await makers.findMany({
      filter: { id: 1 },
      controls: {
        $with: [
          { name: "items", filter: { color: { $ne: "zzz" }, size: "acme", id: { $gte: 100 } } },
        ],
      },
    });
    expect(ids(maker.items)).toEqual(MIXED.filter((r) => r.size === "acme").map((r) => r.id));
  });

  it("a filter without a mix is sent as it is", async () => {
    const adapter = items.getAdapter() as MongoAdapter;
    const find = vi.spyOn(adapter.collection, "find");
    try {
      for (const [filter, sent] of [
        [
          { color: "red", id: { $gt: 1 } },
          { colour: "red", id: { $gt: 1 } },
        ],
        [{ size: "S" }, { sz: "S" }],
        [
          { city: "bern", color: { $regex: "^r" } },
          { city: "bern", colour: { $regex: "^r" } },
        ],
      ]) {
        await items.findMany({ filter });
        const command = find.mock.lastCall![0] as Row;
        expect(command.$and ? Object.assign({}, ...command.$and) : command).toEqual(sent);
      }
      // the value stays beside its exact pattern: an index is searched by it
      await items.findMany({ filter: { color: "red", size: "S" } });
      expect(JSON.stringify(find.mock.lastCall![0])).toContain('{"sz":"S"}');
    } finally {
      find.mockRestore();
    }
  });

  it("a long list is a few patterns, not one per value", async () => {
    const values = Array.from({ length: 3000 }, (_, i) => `value ${i}`);
    const filter = { color: { $in: [...values, "RED"] }, id: { $gte: 100 } };
    const adapter = items.getAdapter() as MongoAdapter;
    const spy = vi.spyOn(adapter, "aggregatePipeline");
    try {
      const [row] = await items.aggregate({ filter, controls: { $groupBy: [], $select: [COUNT] } });
      expect(row.n).toBe(await items.count({ filter }));
      const { $in } = JSON.parse(JSON.stringify(spy.mock.lastCall![0])).flatMap((s: Row) =>
        s.$match ? s.$match.$and : [],
      )[0].colour;
      expect($in.length).toBeLessThan(10);
    } finally {
      spy.mockRestore();
    }
  });

  it("the pattern of a list is no reason to walk the index of its field", async () => {
    const { collection } = items.getAdapter();
    await collection.createIndex({ sz: 1 }, { name: "by_size" });
    const find = vi.spyOn(collection, "find");
    await items.findMany({ filter: { color: "RED", size: { $in: ["acme", "x"] } } });
    const [filter, options] = find.mock.calls.at(-1)! as [Row, Row];
    find.mockRestore();
    const plan = await collection.find(filter, options).explain("queryPlanner");
    await collection.dropIndex("by_size");
    expect(JSON.stringify(plan.queryPlanner)).not.toContain("by_size");
  });
});

describe("[mongo] a view compares collated columns like its table", () => {
  /** Every read of `name` with `filter`, each answering the same rows. */
  async function reads(name: string, filter: Row): Promise<number[]> {
    const v = view(name);
    const rows = ids(await v.findMany({ filter }));
    expect(await v.count({ filter })).toBe(rows.length);
    expect((await v.findOne({ filter }))?.id ?? undefined).toBe(rows[0]);
    const page = await v.findManyWithCount({ filter, controls: { $limit: 1 } });
    expect([page.data.length, page.count]).toEqual([Math.min(1, rows.length), rows.length]);
    // a join the read does not need is left out, or kept: the same rows
    const [narrow, whole] = [["id"], undefined].map(($select) =>
      v.findMany({ filter, controls: { $select, $sort: { id: 1 } } }),
    );
    expect(ids(await narrow!)).toEqual(rows);
    expect(ids(await whole!)).toEqual(rows);
    const grouped = await v.aggregate({
      filter,
      controls: { $groupBy: ["id"], $select: ["id", COUNT] },
    });
    expect(ids(grouped)).toEqual(rows);
    return rows;
  }

  it("a column referring to a collated table field", async () => {
    expect(await reads("CrRef", { tone: "RED" })).toEqual([1, 2, 3]);
    expect(await reads("CrRef", { tone: { $nin: ["red"] } })).toEqual([4, 5]);
    expect(await reads("CrRef", { code: "X" })).toEqual([1, 2]);
    expect(await reads("CrRef", { makerName: "CORE" })).toEqual([1, 3, 5]);
    expect(await reads("CrRef", { size: "S" })).toEqual([1, 3]);
    expect(await reads("CrChained", { tone: "RED" })).toEqual([1, 2, 3]);
  });

  it("a collation declared on the view field wins", async () => {
    expect(await reads("CrOwn", { size: "s" })).toEqual([1, 2, 3]);
    expect(await reads("CrOwn", { color: "red" })).toEqual([1]);
  });

  it("fields inherited from the entry", async () => {
    expect(await reads("CrExtended", { color: "RED" })).toEqual([1, 2, 3]);
    expect(await reads("CrExtended", { color: "RED", maker: { $some: { name: "CORE" } } })).toEqual(
      [1, 3],
    );
  });

  it("a min / max column holds values of its field", async () => {
    const rows = await view("CrTotal").findMany({ filter: { top: "RED" } });
    expect(rows.map((r: Row) => r.size).toSorted()).toEqual(["S", "s"]);
  });

  it("$nulls sorting and a $sort run beside a collated filter", async () => {
    const rows = await view("CrRef").findMany({
      filter: { tone: { $ne: "blue" } },
      controls: { $sort: { tone: 1, id: 1 }, $nulls: { tone: "last" } },
    });
    expect(rows.map((r: Row) => r.id)).toEqual([3, 2, 1, 5]);
  });

  it("refuses what cannot be compared per field", async () => {
    for (const [name, filter, path] of [
      ["CrRef", { tone: { $gt: "a" } }, "tone"],
      ["CrRef", { city: "bern" }, "city"],
      ["CrExtended", { color: { $lte: "a" } }, "color"],
    ] as const) {
      const error = await refused(() => view(name).findMany({ filter }));
      expect(error.code).toBe("NOT_SUPPORTED");
      expect(error.errors[0]!.path).toBe(path);
      expect(error.message).not.toMatch(/relational|\$lookup/);
    }
    expect(await reads("CrRef", { city: { $regex: "^B" } })).toEqual([1, 3, 4, 5]);
  });
});

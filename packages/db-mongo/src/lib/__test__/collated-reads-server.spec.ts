import { DbError, DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A grouped query and a read of a view take no operation-wide collation: they
// compare a collated field on its own, so they agree with a list of the table,
// and refuse what cannot be compared that way (mongodb-memory-server).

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

  it("group keys stay byte-wise", async () => {
    const rows = await items.aggregate({
      filter: { color: "RED" },
      controls: { $groupBy: ["color"], $select: ["color", COUNT], $sort: { color: 1 } },
    });
    expect(rows).toEqual([
      { color: "RED", n: 1 },
      { color: "Red", n: 1 },
      { color: "red", n: 1 },
    ]);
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
      [() => grouped({ color: { $gt: "a" } }), "colour"],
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
    expect(beside.code).toBe("REL_FILTER_NOT_SUPPORTED");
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
      ["CrExtended", { color: { $lte: "a" } }, "colour"],
    ] as const) {
      const error = await refused(() => view(name).findMany({ filter }));
      expect(error.code).toBe("NOT_SUPPORTED");
      expect(error.errors[0]!.path).toBe(path);
      expect(error.message).not.toMatch(/relational|\$lookup/);
    }
    expect(await reads("CrRef", { city: { $regex: "^B" } })).toEqual([1, 3, 4, 5]);
  });
});

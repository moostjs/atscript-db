import { DbError, DbSpace } from "@atscript/db";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// An accepted comparand is made a value of its field's kind before SQLite
// compares it. Memory's half: db-memory's `comparand-kinds.spec`.

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let space: DbSpace;

const AT = Date.UTC(2026, 0, 2);
const ROWS = [
  { id: 1, code: "123", kind: "5", active: true, note: "true", at: AT, n: 5, big: "5", either: AT },
  { id: 2, code: "1.0", kind: "a", active: false, at: AT + 1000, n: 6, big: "6" },
];

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/comparand-kinds.as");
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  for (const type of [fx.CkItem, fx.CkChain, fx.CkSwap, fx.CkParent, fx.CkChild]) {
    await space.getTable(type).ensureTable();
  }
  await space.getTable(fx.CkItem).insertMany(ROWS);
});

afterAll(() => driver.close());

const ids = async (filter: unknown) =>
  (
    await space.getTable(fx.CkItem).findMany({ filter, controls: { $sort: { id: 1 } } } as never)
  ).map((r) => (r as { id: number }).id);

describe("[sqlite] comparands by the field's kind", () => {
  it("text, boolean and number fields", async () => {
    expect(await ids({ code: 123 })).toEqual([1]);
    expect(await ids({ code: 1 })).toEqual([]);
    expect(await ids({ code: { $in: [123, 5] } })).toEqual([1]);
    expect(await ids({ code: { $nin: [123] } })).toEqual([2]);
    expect(await ids({ note: true })).toEqual([1]);
    expect(await ids({ kind: 5 })).toEqual([1]);
    expect(await ids({ active: 1 })).toEqual([1]);
    expect(await ids({ active: { $in: [0] } })).toEqual([2]);
    expect(await ids({ at: new Date(AT) })).toEqual([1]);
    expect(await ids({ at: { $gte: new Date(AT + 1) } })).toEqual([2]);
  });

  it("a bigint on a number field, a Date on a union with a number member", async () => {
    expect(await ids({ n: 5n })).toEqual([1]);
    expect(await ids({ n: { $in: [6n] } })).toEqual([2]);
    expect(await ids({ either: new Date(AT) })).toEqual([1]);
    expect(await ids({ either: { $gte: new Date(AT) } })).toEqual([1]);
  });

  it("$not: undefined is no condition", async () => {
    expect(await ids({ $not: undefined })).toEqual([1, 2]);
    expect(await ids({ $not: undefined, code: "123" })).toEqual([1]);
    expect(await ids({ $and: [{ $not: undefined }, { n: 6 }] })).toEqual([2]);
  });

  it("an $and of more than 1000 conditions", async () => {
    const $and = Array.from({ length: 1500 }, (_, i) => ({ n: { $ne: i + 100 } }));
    expect(await ids({ $and: [...$and, { code: "123" }] })).toEqual([1]);
  });

  it("RegExp: bare, $eq, $ne; refused in a list", async () => {
    expect(await ids({ code: /^12/ })).toEqual([1]);
    expect(await ids({ code: { $eq: /^12/g } })).toEqual([1]);
    expect(await ids({ code: { $ne: /^12/ } })).toEqual([2]);
    await expect(ids({ code: { $in: [/a/] } })).rejects.toBeInstanceOf(DbError);
  });

  it("$where and $having", async () => {
    const rows = await space.getTable(fx.CkItem).aggregate({
      filter: {},
      controls: {
        $groupBy: ["active"],
        $select: [
          "active",
          { $fn: "count", $field: "*", $as: "n", $where: { code: 123 } },
          { $fn: "max", $field: "code", $as: "top" },
        ],
        $having: { active: 1, top: 123 },
      },
    } as never);
    expect(rows).toEqual([{ active: true, n: 1, top: "123" }]);
  });

  it("two levels: an inner text column compares as text", async () => {
    const rows = await space.getTable(fx.CkItem).aggregate({
      filter: {},
      controls: {
        $from: {
          $groupBy: ["active"],
          $select: ["active", { $fn: "max", $field: "code", $as: "top" }],
        },
        $groupBy: ["active"],
        $select: ["active", { $fn: "count", $field: "*", $as: "n", $where: { top: 123 } }],
        $sort: { active: 1 },
      },
    } as never);
    expect(rows).toEqual([
      { active: false, n: 0 },
      { active: true, n: 1 },
    ]);
  });

  it("$having with $geoWithin is refused, not empty", async () => {
    await expect(
      space.getTable(fx.CkItem).aggregate({
        filter: {},
        controls: {
          $groupBy: ["code"],
          $having: { code: { $geoWithin: { center: [0, 0], radius: 1 } } },
        },
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
  });
});

describe("[sqlite] @db.column names that are other fields' names", () => {
  it("a chain and a swap keep every value", async () => {
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [fx.CkChain, { id: 1, title: "T", name: "N", plain: "p" }],
      [fx.CkSwap, { id: 1, a: "A", b: "B" }],
    ];
    for (const [type, row] of cases) {
      const table = space.getTable(type as never) as any;
      await table.insertOne(row);
      expect(await table.findById(1)).toEqual(row);
      const next = Object.fromEntries(
        Object.entries(row).map(([k, v]) => [k, k === "id" ? v : `${String(v)}2`]),
      );
      await table.replaceOne(next);
      expect(await table.findMany({ filter: next, controls: {} })).toEqual([next]);
    }
  });
});

describe("[sqlite] more than 1000 composite conditions", () => {
  it("$with over a composite key, both directions, and a user $or", async () => {
    const parents = space.getTable(fx.CkParent) as any;
    const children = space.getTable(fx.CkChild) as any;
    const N = 1500;
    await parents.insertMany(Array.from({ length: N }, (_, i) => ({ x: i, y: i % 7 })));
    await children.insertMany(
      Array.from({ length: N }, (_, i) => ({ id: i + 1, px: i, py: i % 7 })),
    );
    const from = await parents.findMany({
      filter: {},
      controls: { $with: [{ name: "children", filter: {}, controls: {} }] },
    });
    expect(from).toHaveLength(N);
    expect(from.every((p: any) => p.children.length === 1 && p.children[0].px === p.x)).toBe(true);
    const to = await children.findMany({
      filter: {},
      controls: { $with: [{ name: "parent", filter: {}, controls: {} }] },
    });
    expect(to.every((c: any) => c.parent.x === c.px)).toBe(true);
    const $or = Array.from({ length: N }, (_, i) => ({ px: i, py: i % 7 }));
    expect(await children.count({ filter: { $or } })).toBe(N);
    expect(await children.count({ filter: { $not: { $or } } })).toBe(0);
  });
});

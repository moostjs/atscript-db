import { DbError } from "@atscript/db";
import { serializeMetaType } from "@atscript/db/meta";
import { RowsModel } from "@atscript/db/rows";
import { deserializeAnnotatedType } from "@atscript/typescript/utils";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createAdapter } from "../index";
import { prepareFixtures } from "./test-utils";

// `RowsModel` answers a client that has the rows of a table, but no database:
// each query here must give what the table itself gives. The model is the one
// that `/meta` serves, after JSON.

let table: any;
let model: RowsModel;
let servedType: ConstructorParameters<typeof RowsModel>[0];
let rows: Record<string, unknown>[];

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 30);

beforeAll(async () => {
  await prepareFixtures();
  const { RmProduct } = await import("./fixtures/rows-model.as");
  table = createAdapter().getTable(RmProduct);
  for (let id = 1; id <= 12; id++) {
    await table.insertOne({
      id,
      name: ["Tea", "coffee", "Cup", "tea pot", "Éclair"][id % 5],
      status: id % 3 ? "new" : "old",
      price: ["9.90", "10.5", "9.9", "100"][id % 4],
      big: id % 2 ? "9007199254740993" : "12",
      stock: id % 4 ? id * 10 : undefined,
      weight: id % 5 ? id / 4 : undefined,
      active: id % 2 === 0,
      code: `C${id % 6}`,
      address:
        id % 3
          ? { city: id % 2 ? "Rome" : "Bonn", zip: id % 4 ? `${id}00` : undefined }
          : undefined,
      tags: id % 2 ? ["a", "b"] : [],
      createdAt: START + id * DAY,
      rank: id % 4 ? 5 - (id % 4) : undefined,
    });
  }
  const served = JSON.parse(JSON.stringify(serializeMetaType(RmProduct)));
  servedType = deserializeAnnotatedType(served);
  model = new RowsModel(servedType, ["id"]);
  rows = JSON.parse(JSON.stringify(await table.findMany({})));
});

const FILTERS: object[] = [
  { status: "new" },
  { status: { $ne: "new" } },
  { name: "Tea" },
  { name: { $regex: "/tea/i" } },
  { name: { $regex: "^T" } },
  { name: { $in: ["Tea", "Cup"] } },
  { name: { $nin: ["Tea", "Cup"] } },
  { price: "9.9" },
  { price: 9.9 },
  { price: { $gt: "9.90" } },
  { price: { $lte: 10.5 } },
  { price: { $in: [100, "10.50"] } },
  { big: "9007199254740993" },
  { big: { $lt: "9007199254740993" } },
  { stock: 20 },
  { stock: "20" },
  { stock: { $gte: 50, $lt: 100 } },
  { stock: null },
  { stock: { $ne: null } },
  { stock: { $exists: false } },
  { stock: { $ne: 20 } },
  { stock: { $regex: "^1" } },
  { weight: { $gt: 1.25 } },
  { active: true },
  { active: 1 },
  { code: "C3" },
  { code: { $in: ["C1", "c2"] } },
  { "address.city": "Rome" },
  { address: null },
  { address: { $ne: null } },
  { "address.zip": { $exists: true } },
  { tags: "a" },
  { tags: { $size: 0 } },
  { createdAt: { $gte: START + 5 * DAY } },
  { $or: [{ status: "old" }, { stock: { $gt: 90 } }] },
  { $and: [{ status: "new" }, { $not: { active: true } }] },
  { $not: { "address.city": "Rome" } },
  { id: { $in: [] } },
];

describe("RowsModel.find", () => {
  it.each(FILTERS)("filter %j", async (filter) => {
    const online = await table.findManyWithCount({ filter, controls: { $sort: { id: 1 } } });
    const own = model.find(rows, { filter: filter as never, controls: { $sort: { id: 1 } } });
    expect(own.data).toEqual(JSON.parse(JSON.stringify(online.data)));
    expect(own.count).toBe(online.count);
    expect(model.count(rows, filter as never)).toBe(online.count);
  });

  it.each([
    { $sort: { name: 1 } },
    { $sort: { status: -1, price: 1 } },
    { $sort: { price: -1 }, $skip: 2, $limit: 5 },
    { $sort: { big: 1 }, $limit: 3 },
    { $sort: { stock: 1 } },
    { $sort: { stock: 1 }, $nulls: { stock: "last" } },
    { $sort: { rank: -1 } },
    { $sort: { rank: 1 }, $nulls: { rank: "first" } },
    { $sort: { "address.city": 1, active: -1 } },
    { $skip: 10 },
  ])("controls %j", async (controls) => {
    const online = await table.findMany({ controls });
    expect(model.find(rows, { controls }).data).toEqual(JSON.parse(JSON.stringify(online)));
  });

  it.each([
    ["id", "name"],
    ["id", "address"],
    ["id", "address.city", "stock"],
    { id: 1, tags: 1 },
    { price: 0, address: 0 },
    { "address.zip": 0 },
  ])("$select %j", async ($select) => {
    const online = await table.findMany({ controls: { $select } });
    expect(rows.map(model.projector($select))).toEqual(JSON.parse(JSON.stringify(online)));
  });
});

describe("RowsModel.aggregate", () => {
  const by = (key: string) => ({ $fn: "sum", $field: key, $as: key });
  it.each<object>([
    {
      $groupBy: ["status"],
      $select: ["status", { $fn: "count", $field: "*", $as: "n" }],
      $sort: { status: 1 },
    },
    {
      $groupBy: ["status"],
      $select: ["status", by("price"), by("stock"), by("weight")],
      $sort: { price: -1 },
    },
    {
      $groupBy: ["price"],
      $select: ["price", { $fn: "count", $field: "*", $as: "n" }],
      $sort: { price: 1 },
    },
    {
      $groupBy: ["address.city"],
      $select: ["address.city", { $fn: "avg", $field: "price", $as: "avg" }],
      $sort: { "address.city": 1 },
    },
    {
      $groupBy: [],
      $select: [
        by("price"),
        { $fn: "min", $field: "createdAt", $as: "first" },
        { $fn: "max", $field: "price", $as: "top" },
      ],
    },
    { $groupBy: [], $select: [{ $fn: "countDistinct", $field: "code", $as: "codes" }] },
    {
      $groupBy: [],
      $select: [{ $fn: "count", $field: "*", $as: "n", $where: { price: { $gt: 10 } } }],
    },
    {
      $groupBy: ["month"],
      $select: [
        { $bucket: "month", $field: "createdAt", $tz: "Europe/Berlin", $as: "month" },
        by("stock"),
      ],
      $sort: { month: 1 },
    },
    { $groupBy: ["status"], $select: ["status", by("stock")], $having: { stock: { $gt: "90" } } },
    {
      $groupBy: ["status"],
      $select: ["status", { $fn: "first", $field: "name", $as: "name" }],
      $rowOrder: { createdAt: -1 },
      $sort: { status: 1 },
    },
    {
      $groupBy: ["status"],
      $select: [
        "status",
        { $fn: "sum", $expr: { $op: "*", $args: ["stock", "weight"] }, $as: "mass" },
      ],
      $sort: { status: 1 },
    },
    { $groupBy: ["status"], $count: true },
    { $groupBy: ["name"], $sort: { name: -1 }, $skip: 1, $limit: 2 },
  ])("%j", async (controls) => {
    const filter = { active: true };
    const online = await table.aggregate({ filter, controls });
    const own = model.aggregate(rows, { filter, controls: controls as never });
    expect(own).toEqual(JSON.parse(JSON.stringify(online)));
    expect(own.length).toBeGreaterThan(0);
  });
});

describe("RowsModel refuses what it cannot answer for sure", () => {
  it.each<object>([
    { unknown: 1 },
    { "tags.0": "a" },
    { name: { $geoWithin: {} } },
    { stock: "many" },
    { active: "yes" },
    { owner: { $some: { id: 1 } } },
  ])("filter %j", (filter) => {
    expect(() => model.find(rows, { filter: filter as never })).toThrow(DbError);
  });

  it.each<object>([
    { $sort: { unknown: 1 } },
    { $sort: { tags: 1 } },
    { $sort: { address: 1 } },
    { $vector: "x" },
    { $search: "x" },
  ])("controls %j", (controls) => {
    expect(() => model.find(rows, { controls: controls as never })).toThrow(DbError);
  });

  it("a two-level aggregate, and totals of a text", () => {
    const $select = [{ $fn: "sum", $field: "name", $as: "x" }];
    expect(() => model.aggregate(rows, { controls: { $select } })).toThrow(DbError);
    expect(() => model.aggregate(rows, { controls: { $from: {}, $select } })).toThrow(DbError);
  });
});

// Why: SQL knows a third answer, and a copy of a table must leave out the rows that the database does.
describe("the empty values of a SQL database", () => {
  const few = [
    { id: 1, status: "new", stock: 10 },
    { id: 2, status: "new", stock: null },
    { id: 3, status: "old", stock: 30 },
  ];
  const sqlModel = (emptyValues: "unknown" | "unknown-last") =>
    new RowsModel(servedType, ["id"], emptyValues);
  const idsOf = (found: Record<string, unknown>[]) => found.map((row) => row.id);

  it.each<[object, number[]]>([
    [{ stock: { $ne: 10 } }, [3]],
    [{ stock: { $nin: [10] } }, [3]],
    [{ stock: { $nin: [10, null] } }, []],
    [{ stock: { $in: [10, null] } }, [1]],
    [{ $not: { stock: { $in: [10, null] } } }, []],
    [{ $not: { stock: { $nin: [10, null] } } }, [1]],
    [{ $not: { stock: 10 } }, [3]],
    [{ $not: { stock: { $gt: 10 } } }, [1]],
    [{ $not: { stock: { $gte: 10, $lt: 30 } } }, [3]],
    [{ $not: { $not: { stock: 10 } } }, [1]],
    [{ $not: { stock: null } }, [1, 3]],
    [{ $not: { stock: { $exists: true } } }, [2]],
    // false for "old" whatever the stock is; unknown for 2, as its status fits
    [{ $not: { status: "new", stock: 10 } }, [3]],
    [{ $not: { $or: [{ status: "old" }, { stock: 10 }] } }, []],
    [{ $or: [{ stock: { $ne: 10 } }, { status: "new" }] }, [1, 2, 3]],
    [{ stock: { $gt: 5 } }, [1, 3]],
    [{}, [1, 2, 3]],
  ])("%j finds %j", (filter, ids) => {
    expect(idsOf(sqlModel("unknown").find(few, { filter: filter as never }).data)).toEqual(ids);
  });

  it("a field of an object that is null brings the null", () => {
    const read = sqlModel("unknown").projector(["id", "address.city"]);
    expect(read({ id: 1, name: "a", address: null })).toEqual({ id: 1, address: null });
    expect(read({ id: 1, address: { city: "Rome", zip: "1" } })).toEqual({
      id: 1,
      address: { city: "Rome" },
    });
    expect(read({ id: 1 })).toEqual({ id: 1 });
  });

  it("an empty value is sorted first, or last as in PostgreSQL", () => {
    const sorted = (last: boolean, controls: Record<string, unknown>) =>
      idsOf(sqlModel(last ? "unknown-last" : "unknown").find(few, { controls }).data);
    expect(sorted(false, { $sort: { stock: 1 } })).toEqual([2, 1, 3]);
    expect(sorted(true, { $sort: { stock: 1 } })).toEqual([1, 3, 2]);
    expect(sorted(true, { $sort: { stock: -1 } })).toEqual([2, 3, 1]);
    expect(sorted(true, { $sort: { stock: 1 }, $nulls: { stock: "first" } })).toEqual([2, 1, 3]);
  });
});

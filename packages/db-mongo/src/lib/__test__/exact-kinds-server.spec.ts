import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { DbError, DbSpace } from "@atscript/db";
import dbPlugin from "@atscript/db/plugin";
import { SchemaSync } from "@atscript/db/sync";
import { Decimal128, Long, type Db, type MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";

import MongoPlugin from "../../plugin/index";
import { MongoAdapter } from "../mongo-adapter";
import { exactLiteral, exactToStorage, toDecimal128, toLong } from "../mongo-exact";
import { prepareFixtures } from "./test-utils";

// MongoDB stores a `decimal` as a Decimal128 and a `long` as an Int64 (since
// 0.1.209): the server compares, sorts, groups, indexes and aggregates them
// by value; reads return the engine's text — against a real MongoDB
// (mongodb-memory-server).

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";
const P53_1 = "9007199254740993"; // 2^53 + 1: no double holds it

const ITEMS = [
  {
    id: 1,
    grp: "a",
    amount: "9.99",
    big: P53_1,
    score: 5,
    nested: { price: "1.10", count: P53_1, deeper: { cost: "0.00000005" } },
  },
  { id: 2, grp: "a", amount: "10.00", big: "1", score: 7 },
  { id: 3, grp: "b", amount: "100", big: MAX },
  { id: 4, grp: "b", amount: "0.5", big: MIN },
  { id: 5, grp: "c", amount: "0.1", big: "9007199254740992" },
  { id: 6, grp: "e" },
  { id: 7, grp: "d", amount: "19.99", big: "2" },
  // a sum past int64 (MongoDB's own `$sum` of Int64s overflows to a double) and an
  // average no double holds
  { id: 8, grp: "o", big: "9223372036854775806" },
  { id: 9, grp: "o", big: "3" },
];

const items = () => space.getTable(fx.XkItem);
const raw = (collection: string) => db.collection(collection);
const ids = (rows: unknown[]) => (rows as Array<Record<string, any>>).map((row) => row.id);
const groups = (rows: Array<Record<string, any>>) => rows.map((row) => row.grp);
const find = async (filter: Record<string, unknown>, sort: Record<string, 1 | -1> = { id: 1 }) =>
  ids(
    await items().findMany({
      filter: { id: { $lt: 10 }, ...filter },
      controls: { $sort: sort },
    } as never),
  );

async function invalidOf(fn: () => Promise<unknown>): Promise<DbError> {
  const error = await fn().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DbError);
  expect((error as DbError).code).toBe("INVALID_QUERY");
  return error as DbError;
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/exact-kinds.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("exact_kinds");
  space = new DbSpace(() => new MongoAdapter(db, client));
  const result = await new SchemaSync(space).run(
    [fx.XkItem, fx.XkTicket, fx.XkTotals, fx.XkRich, fx.XkJsonPreds],
    { force: true },
  );
  expect(result.status).toBe("synced");
  await items().insertMany(ITEMS as never);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

describe("MongoDB exact-kind codec", () => {
  // Why: a filter may carry lenient numeric text; storage keeps the written scale.
  it("reads decimal text as written, lenient forms by value", () => {
    expect(toDecimal128("12.50", "x").toString()).toBe("12.50");
    expect(toDecimal128(" 5 ", "x").toString()).toBe("5");
    expect(toDecimal128(".5", "x").toString()).toBe("0.5");
    expect(toDecimal128("1e3", "x").toString()).toBe("1000");
  });

  // Why: Decimal128 holds 34 significant digits — more is a 400, never the driver's rounding error.
  it("refuses a decimal beyond 34 significant digits and text that is no number", () => {
    expect(toDecimal128("1234567890123456789012345678901234", "x").toString()).toBe(
      "1234567890123456789012345678901234",
    );
    for (const text of ["12345678901234567890123456789012345", "abc", ""]) {
      expect(() => toDecimal128(text, "x")).toThrow(DbError);
    }
    expect(() => toDecimal128("12345678901234567890123456789012345", "x")).toThrow(
      /more than 34 significant digits/,
    );
    // One significant digit, an exponent past Decimal128's range
    expect(() => toDecimal128(`0.${"0".repeat(6200)}1`, "x")).toThrow(/beyond the exponent range/);
  });

  // Why: `Long.fromString` wraps 2^63 to -2^63 and reads "1.5" as 1 — the codec refuses both.
  it("encodes a long exactly at the int64 bounds and refuses one beyond", () => {
    expect(toLong(MAX, "x").toString()).toBe(MAX);
    expect(toLong(MIN, "x").toString()).toBe(MIN);
    expect(toLong(P53_1, "x").toString()).toBe(P53_1);
    for (const value of ["9223372036854775808", "-9223372036854775809", "1.5", 2 ** 53]) {
      expect(() => toLong(value, "x")).toThrow(DbError);
    }
  });

  // Why: operator payloads ($exists) and null pass the formatter untouched.
  it("passes non-text values through the field formatter", () => {
    expect(exactToStorage("decimal", "x")(true)).toBe(true);
    expect(exactToStorage("long", "x")({ $exists: true })).toEqual({ $exists: true });
    expect(exactLiteral([1, "2.50", null], "x")).toEqual([
      Decimal128.fromString("1"),
      Decimal128.fromString("2.50"),
      null,
    ]);
  });
});

describe("MongoDB stores decimal as Decimal128 and long as Int64", () => {
  // Why: native storage is the point — the server can compare by value only what it stores as a number.
  it("writes Decimal128 / Long, top-level and inside plain nested objects", async () => {
    const doc = (await raw("xk_items").findOne({ id: 1 }, { promoteLongs: false }))!;
    expect(doc.amount).toBeInstanceOf(Decimal128);
    expect(doc.amount.toString()).toBe("9.99");
    expect(doc.big).toBeInstanceOf(Long);
    expect(doc.big.toString()).toBe(P53_1);
    expect(doc.nested.price).toBeInstanceOf(Decimal128);
    expect(doc.nested.count).toBeInstanceOf(Long);
    expect(doc.nested.deeper.cost).toBeInstanceOf(Decimal128);
  });

  // Why: Q1 — reads return Decimal128.toString() (scale kept, an exponent written out), longs exact.
  it("reads the exact text back: scale as written, no exponent, int64 bounds", async () => {
    const rows = await items().findMany({
      filter: { id: { $in: [1, 2, 3, 4] } },
      controls: { $sort: { id: 1 } },
    } as never);
    expect(rows.map((row: any) => [row.amount, row.big])).toEqual([
      ["9.99", P53_1],
      ["10.00", "1"],
      ["100", MAX],
      ["0.5", MIN],
    ]);
    expect((rows[0] as any).nested).toEqual({
      price: "1.10",
      count: P53_1,
      deeper: { cost: "0.00000005" },
    });
  });

  // Why: 34 significant digits round-trip; one more is a 400 on writes and filters alike.
  it("round-trips 34 significant digits and refuses 35", async () => {
    const digits34 = "1234567890123456789012.345678901234";
    await items().insertOne({ id: 40, grp: "wide", amount: digits34 } as never);
    expect(((await items().findOne({ filter: { id: 40 } } as never)) as any)?.amount).toBe(
      digits34,
    );
    const error = await invalidOf(() =>
      items().insertOne({
        id: 41,
        grp: "wide",
        amount: "1234567890123456789012.3456789012345",
      } as never),
    );
    expect(error.errors[0]?.path).toBe("amount");
    await invalidOf(() =>
      items().findMany({ filter: { amount: "12345678901234567890123456789012345" } } as never),
    );
  });

  // Why: inside an array or a JSON value a decimal is that value's text, on every adapter.
  it("keeps decimals inside arrays and @db.json values as written text", async () => {
    await items().insertOne({
      id: 42,
      grp: "json",
      lines: [{ price: "5.50" }],
      blob: { price: "6.60" },
    } as never);
    const doc = (await raw("xk_items").findOne({ id: 42 }))!;
    expect(doc.lines[0].price).toBe("5.50");
    expect(doc.blob.price).toBe("6.60");
    const row = (await items().findOne({ filter: { id: 42 } } as never)) as any;
    expect(row.lines).toEqual([{ price: "5.50" }]);
    expect(row.blob).toEqual({ price: "6.60" });
    // a filter on the leaf compares the stored text
    expect(ids(await items().findMany({ filter: { "lines.price": "5.50" } } as never))).toEqual([
      42,
    ]);
  });

  // Why: `T[] | null` is an array too (core's JSON-value rule) — its leaves are stored as written
  // and filtered as text; a Decimal128 comparand against that text matched nothing.
  it("keeps decimals inside a nullable array as written text", async () => {
    await items().insertOne({ id: 143, grp: "json", ulines: [{ price: "3.50" }] } as never);
    const doc = (await raw("xk_items").findOne({ id: 143 }))!;
    expect(doc.ulines[0].price).toBe("3.50");
    const filter = { "ulines.price": "3.50" };
    expect(ids(await items().findMany({ filter } as never))).toEqual([143]);
    expect(await items().count({ filter } as never)).toBe(1);
  });

  // Why: replace, patch (replace and merge strategy) and decomposed paths route nested leaves through the codec.
  it("encodes nested leaves on replace and patch", async () => {
    await items().insertOne({ id: 43, grp: "w" } as never);
    await items().replaceOne({
      id: 43,
      grp: "w",
      nested: { price: "2.20", count: MAX, deeper: { cost: "3.30" } },
    } as never);
    let doc = (await raw("xk_items").findOne({ id: 43 }, { promoteLongs: false }))!;
    expect(doc.nested.price).toEqual(Decimal128.fromString("2.20"));
    expect(doc.nested.count).toEqual(Long.fromString(MAX));
    expect(doc.nested.deeper.cost).toEqual(Decimal128.fromString("3.30"));

    await items().updateOne({
      id: 43,
      nested: { price: "4.40", deeper: { cost: "5.50" } },
    } as never);
    await items().updateOne({ id: 43, merged: { price: "6.60" } } as never);
    await items().updateOne({ id: 43, merged: { note: "kept" } } as never);
    doc = (await raw("xk_items").findOne({ id: 43 }))!;
    expect(doc.nested.price).toEqual(Decimal128.fromString("4.40"));
    expect(doc.nested.deeper.cost).toEqual(Decimal128.fromString("5.50"));
    expect(doc.merged.price).toEqual(Decimal128.fromString("6.60"));
    const row = (await items().findOne({ filter: { id: 43 } } as never)) as any;
    // (a replace-strategy object patch nulls the optional leaves it omits)
    expect(row.nested).toEqual({ price: "4.40", count: null, deeper: { cost: "5.50" } });
    expect(row.merged).toEqual({ price: "6.60", note: "kept" });
    // a filter on a nested leaf compares by value
    expect(
      ids(
        await items().findMany({ filter: { "nested.price": { $gt: "4.4", $lte: 4.4 } } } as never),
      ),
    ).toEqual([]);
    expect(ids(await items().findMany({ filter: { "nested.price": "4.4" } } as never))).toEqual([
      43,
    ]);
  });
});

describe("MongoDB compares decimals and longs by value", () => {
  // Why: round-22 text compare had "100" < "9" and "9.99" > "9".
  it("range filters and sort order by value", async () => {
    expect(await find({ amount: { $gt: "9" } })).toEqual([1, 2, 3, 7]);
    expect(await find({ amount: { $gt: 9, $lt: "19.99" } })).toEqual([1, 2]);
    expect(await find({ amount: { $exists: true } }, { amount: 1 })).toEqual([5, 4, 1, 2, 7, 3]);
    expect(await find({}, { amount: -1, id: 1 })).toEqual([3, 7, 2, 1, 4, 5, 6, 8, 9]);
  });

  // Why: equality and $in take numbers, numeric text and other scales of the same value.
  it("equality and $in by value", async () => {
    expect(await find({ amount: "10" })).toEqual([2]);
    expect(await find({ amount: { $in: [10, "0.50", "100.0"] } })).toEqual([2, 3, 4]);
    expect(await find({ amount: { $ne: "10.0" }, grp: "a" })).toEqual([1]);
  });

  // Why: long comparands may be canonical text or a safe integer, and stay exact past 2^53.
  it("long filters with text and safe-number comparands", async () => {
    expect(await find({ big: P53_1 })).toEqual([1]);
    expect(await find({ big: { $gt: "9007199254740992" } })).toEqual([1, 3, 8]);
    expect(await find({ big: { $gt: 1, $lt: 3 } })).toEqual([7]);
    expect(await find({ big: { $in: ["1", 2] } })).toEqual([2, 7]);
    expect(await find({ big: { $lt: "-9223372036854775807" } })).toEqual([4]);
    expect(await find({ big: { $exists: true } }, { big: -1 })).toEqual([3, 8, 1, 5, 9, 7, 2, 4]);
  });

  // Why: E3 — a numeric string on a number field matches (MongoDB compares by type).
  it("a numeric string comparand on a number field matches", async () => {
    expect(await find({ score: "5" })).toEqual([1]);
    expect(await find({ score: { $in: ["7"] } })).toEqual([2]);
    expect(await find({ score: { $gte: "5" } })).toEqual([1, 2]);
  });

  // Why: "1.0" and "1.00" are one value — one group, one distinct value.
  it("groups and counts distinct by value", async () => {
    await items().insertMany([
      { id: 50, grp: "z", amount: "1.0" },
      { id: 51, grp: "z", amount: "1.00" },
      { id: 52, grp: "z", amount: "2" },
    ] as never);
    const rows = await items().aggregate({
      filter: { grp: "z" },
      controls: {
        $groupBy: ["amount"],
        $select: ["amount", { $fn: "count", $field: "*", $as: "n" }],
        $sort: { amount: 1 },
      },
    } as never);
    expect(rows.map((row: any) => [Number(row.amount), row.n])).toEqual([
      [1, 2],
      [2, 1],
    ]);
    const [distinct] = await items().aggregate({
      filter: { grp: "z" },
      controls: { $select: [{ $fn: "countDistinct", $field: "amount", $as: "d" }] },
    } as never);
    expect(distinct).toEqual({ d: 2 });
  });
});

describe("MongoDB aggregates over decimals and longs", () => {
  const byGrp = (select: unknown[], having?: Record<string, unknown>) =>
    items().aggregate({
      filter: { id: { $lt: 10 } },
      controls: {
        $groupBy: ["grp"],
        $rowOrder: { id: 1 },
        $select: ["grp", ...select],
        ...(having && { $having: having }),
        $sort: { grp: 1 },
      },
    } as never) as Promise<Array<Record<string, any>>>;
  // Why: sum of a long is exact past 2^53 and at the int64 bounds (MongoDB's own $sum
  // overflows to a double); avg of a long is a decimal; count stays a number.
  it("sum exact, avg a decimal, min / max / first / last by value, count a number", async () => {
    const rows = await byGrp([
      { $fn: "sum", $field: "big", $as: "bigSum" },
      { $fn: "avg", $field: "big", $as: "bigAvg" },
      { $fn: "min", $field: "big", $as: "lo" },
      { $fn: "max", $field: "big", $as: "hi" },
      { $fn: "first", $field: "big", $as: "firstBig" },
      { $fn: "sum", $field: "amount", $as: "total" },
      { $fn: "max", $field: "amount", $as: "high" },
      { $fn: "last", $field: "amount", $as: "closing" },
      { $fn: "count", $field: "*", $as: "n" },
    ]);
    expect(rows).toEqual([
      {
        grp: "a",
        bigSum: "9007199254740994",
        bigAvg: "4503599627370497",
        lo: "1",
        hi: P53_1,
        firstBig: P53_1,
        total: "19.99",
        high: "10.00",
        closing: "10.00",
        n: 2,
      },
      {
        grp: "b",
        bigSum: "-1",
        bigAvg: "-0.5",
        lo: MIN,
        hi: MAX,
        firstBig: MAX,
        total: "100.5",
        high: "100",
        closing: "0.5",
        n: 2,
      },
      {
        grp: "c",
        bigSum: "9007199254740992",
        bigAvg: "9007199254740992",
        lo: "9007199254740992",
        hi: "9007199254740992",
        firstBig: "9007199254740992",
        total: "0.1",
        high: "0.1",
        closing: "0.1",
        n: 1,
      },
      {
        grp: "d",
        bigSum: "2",
        bigAvg: "2",
        lo: "2",
        hi: "2",
        firstBig: "2",
        total: "19.99",
        high: "19.99",
        closing: "19.99",
        n: 1,
      },
      {
        grp: "e",
        bigSum: null,
        bigAvg: null,
        lo: null,
        hi: null,
        firstBig: null,
        total: null,
        high: null,
        closing: null,
        n: 1,
      },
      {
        grp: "o",
        bigSum: "9223372036854775809",
        bigAvg: "4611686018427387904.5",
        lo: "3",
        hi: "9223372036854775806",
        firstBig: "9223372036854775806",
        total: null,
        high: null,
        closing: null,
        n: 2,
      },
    ]);
  });

  // Why: exact comparands reach the pipeline as Decimal128 (the `exactComparand` hook) —
  // a 2^53+1 long sum or a 19.99 decimal sum would never equal a double.
  it("$having compares exact aliases by value", async () => {
    const sums = [
      { $fn: "sum", $field: "big", $as: "bigSum" },
      { $fn: "sum", $field: "amount", $as: "total" },
      { $fn: "max", $field: "big", $as: "hi" },
      { $fn: "first", $field: "amount", $as: "opening" },
    ];
    expect(groups(await byGrp(sums, { bigSum: "9007199254740994" }))).toEqual(["a"]);
    expect(groups(await byGrp(sums, { total: "19.99" }))).toEqual(["a", "d"]);
    expect(groups(await byGrp(sums, { total: { $in: ["19.990", 100.5] } }))).toEqual([
      "a",
      "b",
      "d",
    ]);
    expect(groups(await byGrp(sums, { hi: { $gt: "9007199254740992" } }))).toEqual(["a", "b", "o"]);
    expect(groups(await byGrp(sums, { opening: { $gt: "9.5", $lt: 100 } }))).toEqual(["a", "d"]);
  });

  // Why: an inner exact column read at the outer level compares by value (Decimal128 vs Long).
  it("two-level: conditions on inner exact columns compare by value", async () => {
    const [row] = await items().aggregate({
      filter: { id: { $lt: 10 } },
      controls: {
        $from: {
          $groupBy: ["grp"],
          $select: [
            "grp",
            { $fn: "sum", $field: "big", $as: "bigSum" },
            { $fn: "max", $field: "big", $as: "hi" },
          ],
        },
        $groupBy: [],
        $select: [
          { $fn: "count", $field: "*", $where: { bigSum: { $gt: P53_1 } }, $as: "huge" },
          { $fn: "count", $field: "*", $where: { hi: { $in: [MAX, "2"] } }, $as: "picked" },
          { $fn: "max", $field: "bigSum", $as: "top" },
        ],
      },
    } as never);
    expect(row).toEqual({ huge: 2, picked: 2, top: "9223372036854775809" });
  });
});

describe("MongoDB aggregation views over decimals and longs", () => {
  // Why: views keep Decimal128 / Long (read as text by the view's formatters), a long sum
  // is exact, a `number` column over a decimal is a double, a sum over no value is null.
  it("answers exact text, numbers for number columns, null for empty sums", async () => {
    const rows = await space
      .getView(fx.XkTotals)
      .findMany({ filter: {}, controls: { $sort: { grp: 1 } } } as never);
    expect(rows.filter((row: any) => ["a", "b", "c", "d", "e", "o"].includes(row.grp))).toEqual([
      {
        grp: "a",
        total: "19.99",
        bigSum: "9007199254740994",
        bigAvg: "4503599627370497",
        bigMax: P53_1,
        totalNum: 19.99,
        scoreSum: 12,
        n: 2,
      },
      {
        grp: "b",
        total: "100.5",
        bigSum: "-1",
        bigAvg: "-0.5",
        bigMax: MAX,
        totalNum: 100.5,
        scoreSum: null,
        n: 2,
      },
      {
        grp: "c",
        total: "0.1",
        bigSum: "9007199254740992",
        bigAvg: "9007199254740992",
        bigMax: "9007199254740992",
        totalNum: 0.1,
        scoreSum: null,
        n: 1,
      },
      {
        grp: "d",
        total: "19.99",
        bigSum: "2",
        bigAvg: "2",
        bigMax: "2",
        totalNum: 19.99,
        scoreSum: null,
        n: 1,
      },
      {
        grp: "e",
        total: null,
        bigSum: null,
        bigAvg: null,
        bigMax: null,
        totalNum: null,
        scoreSum: null,
        n: 1,
      },
      {
        grp: "o",
        total: null,
        bigSum: "9223372036854775809",
        bigAvg: "4611686018427387904.5",
        bigMax: "9223372036854775806",
        totalNum: null,
        scoreSum: null,
        n: 2,
      },
    ]);
    const stored = (await raw("xk_totals").findOne({ grp: "a" }, { promoteLongs: false }))!;
    expect(stored.total).toBeInstanceOf(Decimal128);
    expect(stored.bigMax).toBeInstanceOf(Long);
    expect(typeof stored.totalNum).toBe("number");
  });

  // Why: a filter on a view's exact column compares by value (round-22: text).
  it("filters a view's decimal and long columns by value", async () => {
    const view = space.getView(fx.XkTotals);
    const grps = async (filter: Record<string, unknown>) =>
      (
        await view.findMany({
          filter: { grp: { $in: ["a", "b", "c", "d", "e"] }, ...filter },
          controls: { $sort: { grp: 1 } },
        } as never)
      ).map((row: any) => row.grp);
    expect(await grps({ total: { $gte: "19.99" } })).toEqual(["a", "b", "d"]);
    expect(await grps({ bigSum: { $lt: 0 } })).toEqual(["b"]);
    expect(await grps({ bigSum: "9007199254740994" })).toEqual(["a"]);
  });

  // Why: predicate literals (filter, conditional aggregate, having) compared with a decimal /
  // long are Decimal128 — the doubles 0.1 and 19.99 lie off the decimals, and a 2^53+1 text
  // literal is no rounded number.
  // Why: a literal compared with a decimal / long inside a @db.json value or an array is
  // compared with stored text — a Decimal128 literal there dropped every row.
  it("keeps view predicate literals on JSON-value leaves as text", async () => {
    await items().insertMany([
      { id: 160, grp: "preds", blob: { price: "6.60" } },
      { id: 161, grp: "preds", lines: [{ price: "1.10" }] },
      { id: 162, grp: "preds", blob: { price: "0", big: "5" } },
      { id: 163, grp: "preds", blob: { price: "6.6" } },
    ] as never);
    const rows = await space
      .getView(fx.XkJsonPreds)
      .findMany({ filter: { id: { $gte: 160 } }, controls: { $sort: { id: 1 } } } as never);
    expect(ids(rows)).toEqual([160, 161, 162]);
  });

  it("encodes view predicate literals by the source's kind", async () => {
    const rows = await space
      .getView(fx.XkRich)
      .findMany({ filter: {}, controls: { $sort: { grp: 1 } } } as never);
    expect(rows.filter((row: any) => ["a", "b", "c", "d"].includes(row.grp))).toEqual([
      { grp: "a", total: "10.00", tenths: "0" },
      { grp: "c", total: "0.1", tenths: "0.1" },
      { grp: "d", total: "19.99", tenths: "0" },
    ]);
  });
});

describe("MongoDB unique decimal keys by value", () => {
  // Why: a unique Decimal128 index holds one value — onConflict "ignore" keys a decimal by
  // value, in the batch and against stored rows (by text it sent the duplicate and the
  // server's E11000 failed the whole batch with CONFLICT).
  it("onConflict ignore skips value-equal decimal keys", async () => {
    await items().insertOne({ id: 170, grp: "codes", code: "1001.5" } as never);
    const result = await items().insertMany(
      [
        { id: 171, grp: "codes", code: "1001.500" },
        { id: 172, grp: "codes", code: "1002" },
        { id: 173, grp: "codes", code: "1008.0" },
        { id: 174, grp: "codes", code: "1008.00" },
      ] as never,
      { onConflict: "ignore" } as never,
    );
    expect((result as any).conflicts).toEqual([0, 3]);
    const rows = await items().findMany({
      filter: { grp: "codes" },
      controls: { $sort: { id: 1 } },
    } as never);
    expect(ids(rows)).toEqual([170, 172, 173]);
  });
});

describe("MongoDB long keys and increments", () => {
  // Why: Q3 — an increment on a long key allocates Int64 values and returns text ids.
  it("fills a long @meta.id from the counter, returns and finds it as text", async () => {
    const tickets = space.getTable(fx.XkTicket);
    const first = await tickets.insertOne({ label: "a" } as never);
    const many = await tickets.insertMany([{ label: "b" }, { label: "c" }] as never);
    expect(first.insertedId).toBe("1");
    expect(many.insertedIds).toEqual(["2", "3"]);
    const doc = (await raw("xk_tickets").findOne({ label: "b" }, { promoteLongs: false }))!;
    expect(doc.id).toBeInstanceOf(Long);
    expect(((await tickets.findById("2")) as any)?.label).toBe("b");
    expect(((await tickets.findOne({ filter: { id: { $gt: "2" } } } as never)) as any)?.id).toBe(
      "3",
    );
  });

  // Why: a stored maximum beyond 2^53 cannot seed the JS-number counter — refused, never rounded.
  it("refuses to seed a fresh counter from a maximum beyond 2^53", async () => {
    await raw("xk_tickets").insertOne({ label: "huge", id: Long.fromString(MAX) });
    await raw("__atscript_counters").deleteOne({ _id: "xk_tickets.id" } as never);
    const error = await space
      .getTable(fx.XkTicket)
      .insertOne({ label: "d" } as never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect((error as DbError).code).toBe("NOT_SUPPORTED");
  });

  // Why: MongoDB's _id is a string, number or ObjectId — a long _id is refused with a clear message.
  it("refuses a long _id at runtime and at compile time", async () => {
    expect(() => space.getTable(fx.XkLongId).fieldDescriptors).toThrow(/_id can't be a long/);

    const rootDir = mkdtempSync(join(tmpdir(), "mongo-long-id-"));
    writeFileSync(
      join(rootDir, "fixture.as"),
      `@db.table 'li_t'\n@db.mongo.collection\nexport interface LiT {\n    _id: long\n    label: string\n}\n`,
    );
    const repo = await build({
      rootDir,
      entries: ["fixture.as"],
      plugins: [tsPlugin(), dbPlugin(), MongoPlugin()],
    });
    const messages = [...(await repo.diagnostics()).values()].flat().map((m) => m.message);
    expect(messages).toContainEqual(
      expect.stringMatching(
        /_id must be of type string, number or mongo\.objectId — a long key is another @meta\.id field/,
      ),
    );
  });
});

describe("MongoDB schema sync of decimals and longs", () => {
  // Why: an optional unique decimal / long index keeps the rows holding a number (Decimal128 / Int64).
  it("filters optional unique indexes on numbers", async () => {
    const indexes = await raw("xk_items").indexes();
    const filterOf = (suffix: string) =>
      indexes.find((i) => i.name?.endsWith(suffix))?.partialFilterExpression;
    expect(filterOf("xk_code")).toEqual({ code: { $type: "number" } });
    expect(filterOf("xk_ref")).toEqual({ ref: { $type: "number" } });
  });
});

describe("MongoDB decimals stored as text by an earlier version (no migration)", () => {
  // Why: the upgrade note — old text stays text (reads fine, sums still read it, ranges skip
  // it) until the documented `$toDecimal` conversion turns it into a Decimal128.
  it("reads legacy text, and the manual conversion makes it compare by value", async () => {
    await raw("xk_items").insertMany([
      { id: 60, grp: "legacy", amount: "7.50" },
      { id: 61, grp: "legacy", amount: "2.5" },
    ]);
    const legacy = { grp: "legacy" };
    const amountsOver = async (n: string) =>
      ids(await items().findMany({ filter: { ...legacy, amount: { $gt: n } } } as never));
    expect(((await items().findOne({ filter: { id: 60 } } as never)) as any)?.amount).toBe("7.50");
    expect(await amountsOver("1")).toEqual([]);
    const [sum] = await items().aggregate({
      filter: legacy,
      controls: { $select: [{ $fn: "sum", $field: "amount", $as: "total" }] },
    } as never);
    expect(sum).toEqual({ total: "10.00" });

    await raw("xk_items").updateMany({ amount: { $type: "string" } }, [
      { $set: { amount: { $toDecimal: "$amount" } } },
    ]);
    expect(await amountsOver("1")).toEqual([60, 61]);
    expect(((await items().findOne({ filter: { id: 60 } } as never)) as any)?.amount).toBe("7.50");
  });
});

describe("MongoDB nested db.geoPoint (nested formatters, since 0.1.209)", () => {
  // Why: nested plain-object paths now run the geo formatter — new points are GeoJSON,
  // points stored as coordinate pairs before still read, match and update.
  it("stores GeoJSON, reads legacy pairs, matches and patches both", async () => {
    await items().insertOne({
      id: 70,
      grp: "geo",
      spot: [1, 2],
      address: { location: [2.35, 48.85] },
    } as never);
    await raw("xk_items").insertOne({ id: 71, grp: "geo", address: { location: [2.36, 48.86] } });
    expect((await raw("xk_items").findOne({ id: 70 }))!.address.location).toEqual({
      type: "Point",
      coordinates: [2.35, 48.85],
    });
    const read = async () =>
      (
        await items().findMany({ filter: { grp: "geo" }, controls: { $sort: { id: 1 } } } as never)
      ).map((row: any) => row.address.location);
    expect(await read()).toEqual([
      [2.35, 48.85],
      [2.36, 48.86],
    ]);
    const near = await items().findMany({
      filter: { "address.location": { $geoWithin: { center: [2.355, 48.855], radius: 5000 } } },
      controls: { $sort: { id: 1 } },
    } as never);
    expect(ids(near)).toEqual([70, 71]);

    await items().updateOne({ id: 71, address: { location: [2.37, 48.87] } } as never);
    expect((await raw("xk_items").findOne({ id: 71 }))!.address.location).toEqual({
      type: "Point",
      coordinates: [2.37, 48.87],
    });
    expect(await read()).toEqual([
      [2.35, 48.85],
      [2.37, 48.87],
    ]);
  });

  // Why: a patched point (top-level or nested) is one GeoJSON value, never an array
  // patch — until 0.1.209 a top-level point's patch wrote nothing.
  it("patches a top-level point", async () => {
    await items().updateOne({ id: 70, spot: [3, 4] } as never);
    expect((await raw("xk_items").findOne({ id: 70 }))!.spot).toEqual({
      type: "Point",
      coordinates: [3, 4],
    });
    expect(((await items().findOne({ filter: { id: 70 } } as never)) as any)?.spot).toEqual([3, 4]);
  });
});

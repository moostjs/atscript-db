import { beforeEach, describe, expect, it } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MemoryAdapter } from "../memory-adapter";
import { prepareFixtures } from "./test-utils";

// The memory adapter keeps `decimal` and `long` as the text written and
// compares, sorts, keys, groups and aggregates them BY VALUE (since 0.1.209):
// `"1.0"` equals `"1.00"`, `"9"` is less than `"10"`, at any number of digits.

let fx: Record<string, any>;
let space: DbSpace;

const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";
const items = () => space.getTable(fx.MekItem) as any;

/** The `field` of the rows `filter` matches, in `sort` order (insertion order without one). */
async function pluck(
  field: "big" | "price",
  filter: Record<string, unknown>,
  sort?: Record<string, 1 | -1>,
) {
  const rows = await items().findMany({ filter, controls: sort ? { $sort: sort } : {} });
  return rows.map((r: Record<string, unknown>) => r[field]);
}
const bigs = (filter: Record<string, unknown>, sort?: Record<string, 1 | -1>) =>
  pluck("big", filter, sort);
const prices = (filter: Record<string, unknown>, sort?: Record<string, 1 | -1>) =>
  pluck("price", filter, sort);

beforeEach(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/exact-kinds.as");
  space = new DbSpace(() => new MemoryAdapter());
  const result = await new SchemaSync(space).run([fx.MekItem, fx.MekCode], { force: true });
  expect(result.status).toBe("synced");
});

describe("round trip — the text as written", () => {
  // Why: Q1 — no canonical text: a decimal reads exactly as written (trailing zeros, > 15 digits);
  // a long keeps every digit at the int64 bounds and past 2^53.
  it("reads decimals and longs back exactly", async () => {
    const values = [
      { big: MAX, price: "12345678901234567.89" },
      { big: MIN, price: "0.000000000000000001" },
      { big: "9007199254740993", price: "12.50" },
    ];
    await items().insertMany(values);
    const rows = await items().findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    expect(rows.map((r: any) => [r.big, r.price])).toEqual(values.map((v) => [v.big, v.price]));
  });

  // Why: Q3 — an increment on a long key generates its integer text, and the inserted id is
  // that text too.
  it("a long increment key is generated as text", async () => {
    const first = await items().insertOne({ grp: "a" });
    expect(first.insertedId).toBe("1");
    await items().insertOne({ id: "100", grp: "b" });
    const next = await items().insertOne({ grp: "c" });
    expect(next.insertedId).toBe("101");
    expect((await items().findById("101"))?.grp).toBe("c");
    expect((await items().findById(MAX))?.grp).toBeUndefined();
  });
});

describe("filters by value", () => {
  beforeEach(async () => {
    await items().insertMany([
      { big: "9", price: "9", score: 9, grp: "a" },
      { big: "10", price: "10.0", score: 10, grp: "a" },
      { big: "9007199254740993", price: "12345678901234567.89", score: 1, grp: "b" },
      { big: MIN, price: "-0.5", score: 5, grp: "b" },
    ]);
  });

  // Why: stored text compared as text would put "10" before "9" — ranges compare by value.
  it("ranges compare by value, past 2^53 and 15 digits", async () => {
    expect(await bigs({ big: { $gt: "9" } }, { big: 1 })).toEqual(["10", "9007199254740993"]);
    expect(await bigs({ big: { $gt: 9007199254740992 - 1, $lt: MAX } })).toEqual([
      "9007199254740993",
    ]);
    expect(await prices({ price: { $gt: "12345678901234567.88" } })).toEqual([
      "12345678901234567.89",
    ]);
    expect(await prices({ price: { $lt: 0 } })).toEqual(["-0.5"]);
  });

  // Why: "10" and "10.0" are one value — equality and $in by value, whatever the text.
  it("equality and $in by value", async () => {
    expect(await prices({ price: "10" })).toEqual(["10.0"]);
    expect(await prices({ price: { $in: [9, "10.00", "7"] } })).toEqual(["9", "10.0"]);
    expect(await prices({ price: { $ne: "9.000" } })).toEqual([
      "10.0",
      "12345678901234567.89",
      "-0.5",
    ]);
    expect(await bigs({ big: { $in: [9, " +010", MIN] } })).toEqual(["9", "10", MIN]);
  });

  // Why: E3 — a numeric-string comparand of a number field matches the stored number.
  it("a numeric string matches a number field", async () => {
    const rows = await items().findMany({ filter: { score: "5" } });
    expect(rows.map((r: any) => r.big)).toEqual([MIN]);
    const listed = await items().findMany({ filter: { score: { $in: ["9", "10"] } } });
    expect(listed).toHaveLength(2);
  });
});

describe("sort, unique and groups by value", () => {
  // Why: $sort on stored text would order "10" < "9" and "-1" after "-0.5".
  it("$sort orders decimals and longs by value", async () => {
    await items().insertMany(
      ["10", "9", "9.5", "-1", "-0.5", "12345678901234567.89"].map((price) => ({ price })),
    );
    expect(await prices({}, { price: 1 })).toEqual([
      "-1",
      "-0.5",
      "9",
      "9.5",
      "10",
      "12345678901234567.89",
    ]);
    await items().deleteMany({});
    await items().insertMany([MAX, "9", MIN, "10"].map((big) => ({ big })));
    expect(await bigs({}, { big: -1 })).toEqual([MAX, "10", "9", MIN]);
  });

  // Why: a JS-number counter rounds past 2^53 — an explicit long id there made the next auto
  // value collide with it (CONFLICT on every later insert); the counter is a bigint.
  it("a long increment counts exactly past 2^53", async () => {
    await items().insertOne({ id: "9007199254740995", grp: "a" });
    const next = await items().insertMany([{ grp: "b" }, { grp: "c" }]);
    expect(next.insertedIds).toEqual(["9007199254740996", "9007199254740997"]);
    // a lower explicit id leaves the counter where it is
    await items().insertOne({ id: "5", grp: "d" });
    expect((await items().insertOne({ grp: "e" })).insertedId).toBe("9007199254740998");
  });

  // Why: SQL's DECIMAL unique index sees one value — so does memory's.
  it("a unique decimal rejects the same value written with other text", async () => {
    const codes = space.getTable(fx.MekCode) as any;
    await codes.insertOne({ id: 1, rate: "1.0" });
    await expect(codes.insertOne({ id: 2, rate: "1.00" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await codes.insertOne({ id: 3, rate: "1.01" });
  });

  // Why: the core's in-batch dedupe keys a decimal by value — "8.0" then "8.00" in one ignore
  // batch skips the second (it used to reach the store and fail the whole batch with CONFLICT).
  it("onConflict ignore skips a value-equal decimal key, in the batch and against stored rows", async () => {
    const codes = space.getTable(fx.MekCode) as any;
    await codes.insertOne({ id: 1, rate: "1.5" });
    await codes.dbAdapter.withTransaction(async () => {
      const result = await codes.insertMany(
        [
          { id: 2, rate: "8.0" },
          { id: 3, rate: "8.00" },
          { id: 4, rate: "1.500" },
          { id: 5, rate: "2" },
        ],
        { onConflict: "ignore" },
      );
      expect(result.conflicts).toEqual([1, 2]);
      expect(result.inserted).toEqual([0, 3]);
    });
    const rows = await codes.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    expect(rows.map((r: any) => r.id)).toEqual([1, 2, 5]);
  });

  // Why: group identity and countDistinct are value identities — "1.0" and "1.00" are one group.
  it("groups and counts distinct by value", async () => {
    await items().insertMany([
      { price: "1.0", grp: "a" },
      { price: "1.00", grp: "b" },
      { price: "2", grp: "a" },
    ]);
    const groups = await items().aggregate({
      controls: {
        $groupBy: ["price"],
        $select: ["price", { $fn: "count", $field: "*", $as: "n" }],
        $sort: { price: 1 },
      },
    });
    expect(groups.map((g: any) => g.n)).toEqual([2, 1]);
    const [row] = await items().aggregate({
      controls: { $groupBy: [], $select: [{ $fn: "countDistinct", $field: "price", $as: "d" }] },
    });
    expect(row.d).toBe(2);
  });
});

describe("aggregates over exact kinds", () => {
  beforeEach(async () => {
    await items().insertMany([
      { big: MAX, price: "0.10", grp: "a" },
      { big: MAX, price: "0.20", grp: "a" },
      { big: "1", price: "9", grp: "b" },
      { big: "2", price: "10", grp: "b" },
    ]);
  });

  const run = (controls: Record<string, unknown>) => items().aggregate({ controls });
  const sum = { $fn: "sum", $field: "big", $as: "total" };

  // Why: a long sum is exact past int64 (no double), its avg a decimal; min / max by value.
  it("sum is exact, avg a decimal, min / max by value", async () => {
    const rows = await run({
      $groupBy: ["grp"],
      $select: [
        "grp",
        sum,
        { $fn: "avg", $field: "big", $as: "mean" },
        { $fn: "max", $field: "price", $as: "high" },
        { $fn: "sum", $field: "price", $as: "prices" },
      ],
      $sort: { grp: 1 },
    });
    expect(rows).toEqual([
      {
        grp: "a",
        total: "18446744073709551614",
        mean: "9223372036854780000",
        high: "0.20",
        prices: "0.30",
      },
      { grp: "b", total: "3", mean: "1.5", high: "10", prices: "19" },
    ]);
  });

  // Why: $having comparands of exact aliases reach memory as text — compared by value.
  it("$having and $sort on exact aliases by value", async () => {
    const groups = async ($having: Record<string, unknown>) =>
      (
        await run({
          $groupBy: ["grp"],
          $select: ["grp", sum, { $fn: "max", $field: "price", $as: "high" }],
          $having,
          $sort: { grp: 1 },
        })
      ).map((r: any) => r.grp);
    expect(await groups({ total: { $gt: "9223372036854775807" } })).toEqual(["a"]);
    expect(await groups({ total: 3 })).toEqual(["b"]);
    expect(await groups({ high: "0.2" })).toEqual(["a"]);
    expect(await groups({ high: { $in: ["10.0"] } })).toEqual(["b"]);
    const sorted = await run({ $groupBy: ["grp"], $select: ["grp", sum], $sort: { total: -1 } });
    expect(sorted.map((r: any) => r.grp)).toEqual(["a", "b"]);
  });

  // Why: first / last pick their row by `$rowOrder` — a decimal order key orders by value.
  it("first / last order their rows by value", async () => {
    const [row] = await run({
      $groupBy: [],
      $rowOrder: { price: 1 },
      $select: [
        { $fn: "first", $field: "price", $as: "lowest" },
        { $fn: "last", $field: "price", $as: "highest" },
      ],
      $having: { highest: "10.0" },
    });
    expect(row).toEqual({ lowest: "0.10", highest: "10" });
  });

  // Why: an inner decimal column at the outer level is still compared by value.
  it("two-level: an inner exact column compares by value", async () => {
    const [row] = await run({
      $from: { $groupBy: ["grp"], $select: ["grp", { $fn: "max", $field: "price", $as: "high" }] },
      $groupBy: [],
      $select: [
        { $fn: "count", $field: "*", $where: { high: "0.2" }, $as: "eq" },
        { $fn: "max", $field: "high", $as: "top" },
      ],
    });
    expect(row).toEqual({ eq: 1, top: "10" });
  });
});

describe("nested decimals", () => {
  // Why: a decimal under a plain nested object is a field like any other — compared by value.
  it("a nested decimal path compares by value", async () => {
    await items().insertMany([{ parts: { amount: "1.50" } }, { parts: { amount: "15" } }]);
    const rows = await items().findMany({ filter: { "parts.amount": { $gt: "2" } } });
    expect(rows.map((r: any) => r.parts.amount)).toEqual(["15"]);
    const eq = await items().findMany({ filter: { "parts.amount": "1.5" } });
    expect(eq.map((r: any) => r.parts.amount)).toEqual(["1.50"]);
  });
});

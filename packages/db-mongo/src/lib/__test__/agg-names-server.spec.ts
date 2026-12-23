import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The rows of a grouped read (mongodb-memory-server): only what `$select`
// names, results over a nested field under their dotted name, and a division
// by a constant zero as null — like the SQL adapters.

let server: any;
let client: MongoClient;
let db: Db;
let table: any;
let docs: any;

const agg = (controls: Record<string, unknown>, filter: object = {}) =>
  table.aggregate({ filter, controls }) as Promise<Array<Record<string, unknown>>>;
const fn = ($fn: string, $field: string, $as?: string) => ({ $fn, $field, ...($as && { $as }) });
const n = fn("count", "*", "n");

beforeAll(async () => {
  await prepareFixtures();
  const { AnSale, AnDoc } = await import("./fixtures/agg-names.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("agg_names");
  const space = new DbSpace(() => new MongoAdapter(db, client));
  table = space.getTable(AnSale as never);
  docs = space.getTable(AnDoc as never);
  const day = 86_400_000;
  await table.insertMany([
    {
      id: 1,
      region: "n",
      channel: "web",
      address: { zip: "2", city: "x" },
      meta: { a: 1, due: "0.10" },
      soldAt: day,
      extra: { tag: "k" },
      qty: 2,
    },
    {
      id: 2,
      region: "n",
      channel: "web",
      address: { zip: "1", city: "y" },
      meta: { a: 2, due: "0.20" },
      soldAt: day,
      extra: { tag: "k" },
      qty: 3,
    },
    {
      id: 3,
      region: "s",
      channel: "shop",
      address: { zip: "3" },
      meta: { a: 10, due: "5" },
      soldAt: 2 * day,
      qty: 0,
    },
  ]);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

describe("a group key $select does not name", () => {
  it("is not in the rows, but orders and filters the groups", async () => {
    expect(await agg({ $groupBy: ["region"], $select: [n], $sort: { region: 1 } })).toEqual([
      { n: 2 },
      { n: 1 },
    ]);
    expect(await agg({ $groupBy: ["region"], $select: [n], $having: { region: "s" } })).toEqual([
      { n: 1 },
    ]);
    expect(
      await agg({
        $groupBy: ["region", "channel"],
        $select: ["channel", n],
        $sort: { region: -1 },
        $nulls: { region: "last" },
        $limit: 1,
      }),
    ).toEqual([{ channel: "shop", n: 1 }]);
  });

  it("leaves nothing of a nested key", async () => {
    expect(
      await agg({ $groupBy: ["address.zip"], $select: [n], $sort: { "address.zip": 1 } }),
    ).toEqual([{ n: 1 }, { n: 1 }, { n: 1 }]);
    expect(
      await agg({
        $groupBy: ["address.zip", "address.city"],
        $select: ["address.zip", n],
        $sort: { "address.city": -1 },
        $limit: 1,
      }),
    ).toEqual([{ address: { zip: "1" }, n: 1 }]);
  });

  it("the `_id` of the documents is a key like any other", async () => {
    await docs.insertMany([
      { _id: "1", kind: "a" },
      { _id: "2", kind: "a" },
    ]);
    const read = ($groupBy: string[], $select: unknown[]) =>
      docs.aggregate({ filter: {}, controls: { $groupBy, $select, $sort: { _id: 1 } } });
    expect(await read(["_id"], [n])).toEqual([{ n: 1 }, { n: 1 }]);
    expect(await read(["_id", "kind"], ["kind", n])).toEqual([
      { kind: "a", n: 1 },
      { kind: "a", n: 1 },
    ]);
    expect(await read(["_id", "kind"], ["_id", n])).toEqual([
      { _id: "1", n: 1 },
      { _id: "2", n: 1 },
    ]);
  });

  it("a derived key neither", async () => {
    expect(await agg({ $groupBy: ["tag"], $select: [n], $sort: { tag: -1 } })).toStrictEqual([
      { n: 2 },
      { n: 1 },
    ]);
    expect(await agg({ $groupBy: ["tag"], $select: ["tag", n], $sort: { tag: -1 } })).toEqual([
      { tag: "k", n: 2 },
      { tag: null, n: 1 },
    ]);
  });

  it("of a two-level aggregate, at the outer level", async () => {
    const $from = { $groupBy: ["region", "channel"], $select: [fn("sum", "qty", "q")] };
    expect(
      await agg({
        $from,
        $groupBy: ["region"],
        $select: [fn("max", "q", "top")],
        $sort: { region: 1 },
        $having: { region: { $ne: "x" } },
      }),
    ).toEqual([{ top: 5 }, { top: 0 }]);
  });

  it("without $select the rows are the keys", async () => {
    expect(await agg({ $groupBy: ["region"], $sort: { region: 1 } })).toEqual([
      { region: "n" },
      { region: "s" },
    ]);
  });
});

describe("a result over a nested field", () => {
  it("answers under its dotted name", async () => {
    expect(await agg({ $select: [fn("min", "address.zip"), fn("sum", "meta.a")] })).toEqual([
      { "min_address.zip": "1", "sum_meta.a": 13 },
    ]);
    expect(await agg({ $select: [fn("sum", "meta.due")] })).toEqual([{ "sum_meta.due": "5.30" }]);
    expect(await agg({ $select: [fn("countDistinct", "address.city")] })).toEqual([
      { "countDistinct_address.city": 2 },
    ]);
  });

  it("next to a key inside the same object", async () => {
    expect(
      await agg({
        $groupBy: ["address.zip"],
        $select: ["address.zip", fn("min", "address.zip"), fn("max", "address.city")],
        $sort: { "address.zip": 1 },
        $limit: 1,
      }),
    ).toEqual([{ address: { zip: "1" }, "min_address.zip": "1", "max_address.city": "y" }]);
  });

  it("in $sort (with $nulls), $having and an expression", async () => {
    expect(
      await agg({
        $groupBy: ["region"],
        $select: ["region", fn("sum", "meta.a")],
        $sort: { "sum_meta.a": -1 },
      }),
    ).toEqual([
      { region: "s", "sum_meta.a": 10 },
      { region: "n", "sum_meta.a": 3 },
    ]);
    expect(
      await agg({
        $groupBy: ["region"],
        $select: [fn("max", "address.city")],
        $sort: { "max_address.city": 1 },
        $nulls: { "max_address.city": "last" },
      }),
    ).toEqual([{ "max_address.city": "y" }, { "max_address.city": null }]);
    expect(
      await agg({
        $groupBy: ["region"],
        $select: ["region", fn("sum", "meta.a")],
        $having: { $or: [{ "sum_meta.a": { $gt: 5 } }, { $not: { "sum_meta.a": { $gt: 0 } } }] },
      }),
    ).toEqual([{ region: "s", "sum_meta.a": 10 }]);
    expect(
      await agg({
        $select: [
          fn("sum", "meta.a"),
          { $expr: { $op: "*", $args: ["sum_meta.a", 2] }, $as: "twice" },
        ],
      }),
    ).toEqual([{ "sum_meta.a": 13, twice: 26 }]);
  });

  it("over no rows, and counted", async () => {
    const $select = [fn("sum", "meta.a"), n];
    expect(await agg({ $select }, { id: -1 })).toEqual([{ "sum_meta.a": null, n: 0 }]);
    expect(await agg({ $select, $having: { "sum_meta.a": null } }, { id: -1 })).toEqual([
      { "sum_meta.a": null, n: 0 },
    ]);
    expect(
      await agg({
        $groupBy: ["region"],
        $select: [fn("sum", "meta.a")],
        $having: { "sum_meta.a": { $gt: 5 } },
        $count: true,
      }),
    ).toEqual([{ count: 1 }]);
  });

  it("read, filtered and grouped by the outer level of a two-level aggregate", async () => {
    const $from = { $groupBy: ["region"], $select: ["region", fn("sum", "meta.a")] };
    expect(await agg({ $from, $select: [fn("max", "sum_meta.a")] })).toEqual([
      { "max_sum_meta.a": 10 },
    ]);
    expect(
      await agg({
        $from,
        $select: [{ ...fn("count", "*", "big"), $where: { "sum_meta.a": { $gt: 5 } } }],
      }),
    ).toEqual([{ big: 1 }]);
    expect(
      await agg({
        $from,
        $groupBy: ["sum_meta.a"],
        $select: ["sum_meta.a", n],
        $sort: { "sum_meta.a": 1 },
      }),
    ).toEqual([
      { "sum_meta.a": 3, n: 1 },
      { "sum_meta.a": 10, n: 1 },
    ]);
  });
});

describe("a division by a constant zero", () => {
  const op = ($op: string, ...$args: unknown[]) => ({ $op, $args });

  it("is null, inside coalesce, an aggregate and an expression over the groups", async () => {
    expect(
      await agg({
        $select: [
          { $fn: "sum", $expr: op("coalesce", op("/", 0, 0), "qty"), $as: "a" },
          { $fn: "sum", $expr: op("/", "qty", 0), $as: "b" },
          { $fn: "sum", $expr: op("/", "qty", op("/", 1, op("-", 1, 1))), $as: "c" },
          fn("sum", "qty", "s"),
          { $expr: op("coalesce", op("/", 1, op("-", 2, 2)), "s"), $as: "d" },
          { $expr: op("/", "s", 2), $as: "e" },
        ],
      }),
    ).toEqual([{ a: 5, b: null, c: null, s: 5, d: 5, e: 2.5 }]);
  });
});

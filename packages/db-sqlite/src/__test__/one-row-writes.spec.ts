import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { prepareFixtures, RecordingDriver } from "./test-utils";

// WHY: a single-row write (updateOne / replaceOne / deleteOne) whose filter is
// exactly the primary key — alone or beside other conditions, as the owner of
// a bound table — runs with that filter as its WHERE; any other filter
// is narrowed to its first row through `rowid = (SELECT rowid … LIMIT 1)`. The
// key is unique, so both must touch the same row: each case runs on two
// identical databases, once by the exact key and once by the same key wrapped
// in `$or` (the subquery), and compares results and the stored rows.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/one-row-writes.as");
});

async function seeded() {
  const driver = new RecordingDriver(new BetterSqlite3Driver(":memory:"));
  const space = new DbSpace(() => new SqliteAdapter(driver));
  const single = space.getTable(fx.OwSingle) as any;
  const pair = space.getTable(fx.OwPair) as any;
  const nocase = space.getTable(fx.OwNocase) as any;
  for (const t of [single, pair, nocase]) await t.ensureTable();
  await single.insertMany([
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);
  await pair.insertMany([
    { a: 1, b: "x", label: "1x" },
    { a: 1, b: "y", label: "1y" },
    { a: 2, b: "x", label: "2x" },
  ]);
  await nocase.insertMany([
    { code: "abc", label: "lower" },
    { code: "XYZ", label: "upper" },
  ]);
  driver.statements.length = 0;
  const adapter = (type: unknown) => space.getAdapter(type as never) as unknown as SqliteAdapter;
  const rows = async () => ({
    single: await single.findMany({ filter: {}, controls: { $sort: { id: 1 } } }),
    pair: await pair.findMany({ filter: {}, controls: { $sort: { a: 1, b: 1 } } }),
    nocase: await nocase.findMany({ filter: {}, controls: { $sort: { label: 1 } } }),
  });
  return { driver, adapter, rows };
}

type TWrite = (a: SqliteAdapter, filter: Record<string, unknown>) => Promise<unknown>;

const cases: Array<[string, string, Record<string, unknown>, TWrite]> = [
  ["update hit", "OwSingle", { id: 2 }, (a, f) => a.updateOne(f, { name: "B" })],
  ["update $eq", "OwSingle", { id: { $eq: 1 } }, (a, f) => a.updateOne(f, { name: "A" })],
  ["update miss", "OwSingle", { id: 9 }, (a, f) => a.updateOne(f, { name: "Z" })],
  ["update CAS hit", "OwSingle", { id: 1 }, (a, f) => a.updateOne(f, { name: "C" }, undefined, 0)],
  ["update CAS miss", "OwSingle", { id: 1 }, (a, f) => a.updateOne(f, { name: "C" }, undefined, 4)],
  ["update composite", "OwPair", { a: 1, b_key: "y" }, (a, f) => a.updateOne(f, { label: "L" })],
  ["update nocase", "OwNocase", { code: "ABC" }, (a, f) => a.updateOne(f, { label: "hit" })],
  [
    "replace hit",
    "OwSingle",
    { id: 2 },
    (a, f) => a.replaceOne(f, { id: 2, name: "R", version: 0 }),
  ],
  ["replace CAS", "OwSingle", { id: 2 }, (a, f) => a.replaceOne(f, { id: 2, name: "R" }, 0)],
  [
    "replace composite",
    "OwPair",
    { a: 2, b_key: "x" },
    (a, f) => a.replaceOne(f, { a: 2, b_key: "x", label: "R" }),
  ],
  ["delete hit", "OwSingle", { id: 1 }, (a, f) => a.deleteOne(f)],
  ["delete miss", "OwSingle", { id: 7 }, (a, f) => a.deleteOne(f)],
  ["delete composite", "OwPair", { a: 1, b_key: "x" }, (a, f) => a.deleteOne(f)],
  ["delete nocase", "OwNocase", { code: "xyz" }, (a, f) => a.deleteOne(f)],
];

describe("single-row writes by an exact primary key", () => {
  it.each(cases)("%s: same result and rows as through the rowid subquery", async (...c) => {
    const [, type, filter, write] = c;
    const exact = await seeded();
    const wrapped = await seeded();
    const exactResult = await write(exact.adapter(fx[type]), filter);
    const wrappedResult = await write(wrapped.adapter(fx[type]), { $or: [filter] });
    expect(exactResult).toEqual(wrappedResult);
    expect(await exact.rows()).toEqual(await wrapped.rows());
    // the exact key took the plain WHERE, the wrapped one the subquery
    expect(exact.driver.statements[0]).not.toContain("SELECT rowid");
    expect(wrapped.driver.statements[0]).toContain("SELECT rowid");
  });

  // The condition beside the key holds for some rows only
  it.each([
    { id: { $gte: 2 } },
    { id: { $lt: 2 } },
    { name: "a" },
    { $or: [{ name: "b" }, { name: "x" }] },
  ])("beside %j: same result and rows as through the rowid subquery", async (other) => {
    for (const [, type, filter, write] of cases.filter(([, name]) => name === "OwSingle")) {
      const exact = await seeded();
      const wrapped = await seeded();
      const beside = { ...other, $and: [filter] };
      const exactResult = await write(exact.adapter(fx[type]), beside);
      const wrappedResult = await write(wrapped.adapter(fx[type]), {
        $and: [other, { $or: [filter] }],
      });
      expect(exactResult).toEqual(wrappedResult);
      expect(await exact.rows()).toEqual(await wrapped.rows());
      expect(exact.driver.statements[0]).not.toContain("SELECT rowid");
      expect(wrapped.driver.statements[0]).toContain("SELECT rowid");
    }
  });
});

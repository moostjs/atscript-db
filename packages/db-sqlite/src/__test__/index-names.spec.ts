import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// Index names are unique per database on SQLite: the physical name holds the
// table. And what a sync detects as a changed index.

let vectorAvailable = true;
try {
  new BetterSqlite3Driver(":memory:", { vector: true }).close();
} catch {
  vectorAvailable = false;
}

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/index-names.as");
});

const connect = (options?: { vector: boolean }) => {
  driver = new BetterSqlite3Driver(":memory:", options);
  space = new DbSpace(() => new SqliteAdapter(driver));
};
beforeEach(() => connect());
afterEach(() => driver.close());

const sync = async (types: any[], opts?: { force: boolean }) => {
  const result = await new SchemaSync(space).run(types, opts);
  expect(result.entries.flatMap((e) => e.errors)).toEqual([]);
  return result.entries.flatMap((e) => e.indexChanges ?? []);
};
const names = (like: string) =>
  driver
    .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE name LIKE '${like}' ORDER BY name`)
    .map((r) => r.name);

describe("physical index names", () => {
  it("two tables with the same index names both get their indexes", async () => {
    await sync([fx.InUserA, fx.InUserB]);
    expect(names("atscript__%")).toEqual(
      [
        "atscript__plain__users_a__city",
        "atscript__plain__users_b__city",
        "atscript__unique__users_a__email",
        "atscript__unique__users_b__customer_billing_address_pr_21aa2a2e",
        "atscript__unique__users_b__email",
      ].toSorted(),
    );
    for (const type of [fx.InUserA, fx.InUserB]) {
      const table = space.getTable(type) as any;
      await table.insertOne({ id: 1, email: "a@x" });
      await expect(table.insertOne({ id: 2, email: "a@x" })).rejects.toMatchObject({
        code: "CONFLICT",
        errors: [{ path: "email" }],
      });
    }
    expect(await sync([fx.InUserA, fx.InUserB], { force: true })).toEqual([]);
  });

  it("an index under its old name is replaced once; the table without one gets it", async () => {
    await sync([fx.InUserA, fx.InUserB]);
    for (const name of names("atscript__%")) driver.exec(`DROP INDEX "${name}"`);
    driver.exec(`CREATE UNIQUE INDEX "atscript__unique__email" ON "users_a" ("email" ASC)`);
    driver.exec(`CREATE INDEX "atscript__plain__city" ON "users_a" ("city" ASC)`);

    const changes = await sync([fx.InUserA, fx.InUserB], { force: true });
    expect(changes.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "atscript__plain__users_a__city", action: "rebuild" },
      { name: "atscript__plain__users_b__city", action: "add" },
      { name: "atscript__unique__users_a__email", action: "rebuild" },
      { name: expect.stringMatching(/^atscript__unique__users_b__customer/), action: "add" },
      { name: "atscript__unique__users_b__email", action: "add" },
    ]);
    expect(names("atscript__%")).toHaveLength(5);
    expect(await sync([fx.InUserA, fx.InUserB], { force: true })).toEqual([]);
  });

  it("a changed sort direction rebuilds the index", async () => {
    await sync([fx.InUserA]);
    const name = "atscript__plain__users_a__city";
    expect(await sync([fx.InUserADesc])).toEqual([{ name, action: "rebuild" }]);
    expect(
      driver.get<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE name = ?`, [name])!.sql,
    ).toContain('"city" DESC');
    expect(await sync([fx.InUserADesc], { force: true })).toEqual([]);
  });
});

it("a table does not touch the search tables of one its name matches as a LIKE pattern", async () => {
  await sync([fx.InNoteLetter, fx.InNoteUnderscore]);
  const before = names("in_axb__fts__title");
  expect(before).toEqual(["in_axb__fts__title"]);
  await space.getTable(fx.InNoteUnderscore).syncIndexes();
  await space.getTable(fx.InNoteUnderscore).dbAdapter.dropTable!();
  expect(names("in_axb__fts__title")).toEqual(before);
});

describe("recreating a table with an increment key", () => {
  const recreated = async (rows: number, deleted: number) => {
    const table = space.getTable(fx.InCounter) as any;
    await sync([fx.InCounter]);
    for (let i = 0; i < rows; i++) await table.insertOne({ label: "x" });
    await table.deleteMany({ id: { $gte: 1000 + rows - deleted } });
    await table.dbAdapter.recreateTable();
    return (await table.insertOne({ label: "next" })).insertedId;
  };

  it("keeps the start value of an empty table", async () => {
    expect(await recreated(0, 0)).toBe(1000);
  });

  it("does not give the ids of deleted newest rows again", async () => {
    expect(await recreated(3, 2)).toBe(1003);
    expect(await recreated(0, 0)).toBe(1004);
  });

  it("a composite key has no sequence to keep", async () => {
    await sync([fx.InLine]);
    const table = space.getTable(fx.InLine) as any;
    await table.insertOne({ orderId: 1, line: 1 });
    await table.dbAdapter.recreateTable();
    expect(await table.count({ filter: {} })).toBe(1);
  });

  it("a second process does not seed the start value twice", async () => {
    await sync([fx.InCounter]);
    const other = new DbSpace(() => new SqliteAdapter(driver));
    await other.getTable(fx.InCounter).ensureTable();
    expect(driver.all(`SELECT name, seq FROM sqlite_sequence WHERE name = 'in_counters'`)).toEqual([
      { name: "in_counters", seq: 999 },
    ]);
  });
});

describe.skipIf(!vectorAvailable)("vector index (sqlite-vec)", () => {
  beforeEach(() => {
    driver.close();
    connect({ vector: true });
  });

  const VEC = "in_docs__vec__emb";
  const liveSql = () =>
    driver.get<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE name = ?`, [VEC])!.sql;
  const docs = (type = fx.InDoc) => space.getTable(type) as any;
  const seed = async () => {
    await sync([fx.InDoc]);
    await docs().insertMany([
      { id: "a", tenant: 1, active: true, lang: "en", embedding: [1, 0, 0] },
      { id: "b", tenant: 2, active: false, lang: "en", embedding: [1, 1, 0] },
      { id: "c", tenant: 2, active: true, lang: "de", embedding: [0, 1, 0] },
      { id: "d", tenant: 1, active: true, lang: "en" },
    ]);
  };
  const near = async (filter: object, controls: object = {}, type = fx.InDoc, v = [1, 0, 0]) =>
    (await docs(type).vectorSearch(v, { filter, controls })).map((r: any) => r.id);

  it("a number filter field is no partition key; a boolean and a string one are", async () => {
    await seed();
    expect(liveSql()).toContain(
      "USING vec0(active INTEGER partition key, lang TEXT partition key,",
    );
    expect(await near({ tenant: 2 })).toEqual(["b", "c"]);
    expect(await near({ active: true })).toEqual(["a", "c"]);
    expect(await near({ active: false, lang: "en" })).toEqual(["b"]);
    expect(await near({ active: { $ne: true } })).toEqual(["b"]);
  });

  it("pages to 4096 rows with a filter or without, and refuses more", async () => {
    await seed();
    for (const filter of [{}, { tenant: 2 }]) {
      expect(await near(filter, { $skip: 4076, $limit: 20 })).toEqual([]);
      await expect(near(filter, { $skip: 4077, $limit: 20 })).rejects.toMatchObject({
        code: "INVALID_QUERY",
        errors: [{ path: "$limit" }],
      });
    }
    expect(await near({ tenant: 2 }, { $limit: 4096 })).toEqual(["b", "c"]);
  });

  it("$limit: 0 is no rows", async () => {
    await seed();
    expect(await near({}, { $limit: 0 })).toEqual([]);
  });

  it("a changed metric rebuilds it from the stored rows", async () => {
    await seed();
    expect(await sync([fx.InDocMetric])).toEqual([{ name: VEC, action: "rebuild" }]);
    expect(liveSql()).toContain("distance_metric=l2");
    expect(await near({}, {}, fx.InDocMetric)).toEqual(["a", "b", "c"]);
    expect(await sync([fx.InDocMetric], { force: true })).toEqual([]);
  });

  it("a new filter field whose column vec0 cannot name is the table's sync error, planned or run", async () => {
    await seed();
    const schemaSync = () => new SchemaSync(space);
    const planned = await schemaSync().plan([fx.InDocUnsafe]);
    expect(planned.entries[0]).toMatchObject({
      errors: [],
      indexChanges: [{ name: VEC, action: "rebuild" }],
    });
    const { entries } = await schemaSync().run([fx.InDocUnsafe]);
    expect(entries[0]!.errors.join()).toContain('"my zone" is not a safe identifier');
    expect(await near({})).toEqual(["a", "b", "c"]); // the old index still serves
  });

  it("changed dimensions rebuild it; a row is found again once its vector is written", async () => {
    await seed();
    const warn = vi.spyOn(space.getTable(fx.InDocDims).dbAdapter["logger"], "warn");
    expect(await sync([fx.InDocDims])).toEqual([{ name: VEC, action: "rebuild" }]);
    expect(warn.mock.calls.join()).toContain("3 rows");
    const table = docs(fx.InDocDims);
    const found = () => near({}, {}, fx.InDocDims, [1, 0, 0, 0]);
    expect(await found()).toEqual([]);
    // other fields of an old row stay writable
    await table.updateOne({ id: "a", title: "t" });
    await table.updateOne({ id: "b", embedding: [1, 0, 0, 1] });
    await table.insertOne({
      id: "e",
      tenant: 1,
      active: true,
      lang: "en",
      embedding: [1, 0, 0, 0],
    });
    expect(await found()).toEqual(["e", "b"]);
  });
});

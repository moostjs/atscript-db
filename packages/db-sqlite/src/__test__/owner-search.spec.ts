import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// Text, vector and geo search of a table with an owner: the owner narrows the
// search itself, so a page of `$limit` rows is full while the owner has them.

/** A driver with vector search; without it where the extension cannot load. */
function openDriver(): { driver: BetterSqlite3Driver; vectors: boolean } {
  try {
    return { driver: new BetterSqlite3Driver(":memory:", { vector: true }), vectors: true };
  } catch {
    return { driver: new BetterSqlite3Driver(":memory:"), vectors: false };
  }
}

const { driver, vectors } = openDriver();
let space: DbSpace;
let mine: any;

beforeAll(async () => {
  await prepareFixtures();
  const fx = await import("./fixtures/owned-search.as");
  space = new DbSpace(() => new SqliteAdapter(driver), { onClose: () => driver.close() });
  expect((await new SchemaSync(space).run([fx.OwDoc])).status).not.toBe("error");
  // b holds the better match of every kind, many times
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: `b${i}`,
    tenantId: "b",
    title: "red red red",
    embedding: [1, 0, 0],
    place: [0, 0],
  }));
  await (space.getTable(fx.OwDoc) as any).ofAll().insertMany([
    ...rows,
    {
      id: "a1",
      tenantId: "a",
      title: "a red thing among others",
      embedding: [0.5, 0.5, 0],
      place: [1, 1],
    },
    {
      id: "a2",
      tenantId: "a",
      title: "one more long text with red in it",
      embedding: [0.1, 0.9, 0],
      place: [2, 2],
    },
    { id: "a3", tenantId: "a", title: "blue", embedding: [0, 0, 1], place: [3, 3] },
  ]);
  mine = (space.getTable(fx.OwDoc) as any).of("a");
});

afterAll(() => space?.close());

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

describe("[sqlite] searches of a table with an owner", () => {
  it("text: a full page of the owner's rows", async () => {
    expect(ids(await mine.search("red", { controls: { $limit: 2 } })).toSorted()).toEqual([
      "a1",
      "a2",
    ]);
    const page = await mine.searchWithCount("red", { controls: { $limit: 1 } });
    expect([page.data.length, page.count]).toEqual([1, 2]);
    const totals = await mine.aggregate({
      filter: {},
      controls: { $search: "red", $select: [{ $fn: "count", $field: "*", $as: "n" }] },
    });
    expect(totals).toEqual([{ n: 2 }]);
  });

  it("place: the owner's nearest", async () => {
    expect(ids(await mine.geoSearch([0, 0], { controls: { $limit: 2 } }))).toEqual(["a1", "a2"]);
    expect((await mine.geoSearchWithCount([0, 0], { controls: { $limit: 1 } })).count).toBe(3);
  });

  it.skipIf(!vectors)("vector: the owner goes into the search itself", async () => {
    const all = vi.spyOn(driver, "all");
    const query = { controls: { $limit: 2, $threshold: 0 } };
    expect(ids(await mine.vectorSearch([1, 0, 0], query))).toEqual(["a1", "a2"]);
    expect(all.mock.calls.map(([sql]) => sql).find((sql) => sql.includes("MATCH"))).toContain(
      'v."tenant" = ?',
    );
    all.mockRestore();
    expect((await mine.vectorSearchWithCount([1, 0, 0], query)).count).toBe(3);
    // a second condition on the same key is not lost
    const other = { filter: { tenantId: "b" }, controls: { $limit: 2, $threshold: 0 } };
    expect(await mine.vectorSearch([1, 0, 0], other)).toEqual([]);
  });
});

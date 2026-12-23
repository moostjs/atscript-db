import { describe, it, expect, beforeAll } from "vite-plus/test";
import { AtscriptDbTable, DbError } from "@atscript/db";

import { MysqlAdapter } from "../mysql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// Since 0.1.183 every vector row carries `$score` (the MongoDB Atlas
// `vectorSearchScore` scale) computed from the distance (since 0.1.184 in the
// internal `__atscript_distance` column, no longer returned), and the threshold
// becomes the exact inverse distance cap: `VEC_DISTANCE_COSINE` is
// `1 − cos`, `VEC_DISTANCE_EUCLIDEAN` the straight-line distance. Before,
// every metric used the cosine conversion. A `dotProduct` index is refused:
// the adapter has no MySQL dot-product distance.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/vector-score.as");
});

async function makeTable(Type: unknown, rows: unknown[] = []) {
  const driver = createMockDriver({
    get: [
      ["VERSION()", { v: "9.1.0" }],
      ["COUNT(*)", { cnt: 7 }],
    ],
    all: [["__atscript_distance", rows]],
  });
  const table = new AtscriptDbTable(Type as any, new MysqlAdapter(driver));
  await table.ensureTable();
  driver.calls.length = 0;
  return { driver, table };
}

/** The ranked SELECT of the last vector search (not its COUNT companion). */
const searchCall = (driver: { calls: Array<{ sql: string; params?: unknown[] }> }) =>
  driver.calls.find((c) => c.sql.includes("STRING_TO_VECTOR") && !c.sql.includes("COUNT(*)"))!;

describe("[mysql] vector $score (since 0.1.183)", () => {
  it("scores cosine and euclidean from the distance function with the Atlas formula", async () => {
    const cases: Array<[string, number, number]> = [
      ["VsCos", 0.5, 0.75], // VEC_DISTANCE_COSINE 1 − cos: (1 + cos) / 2
      ["VsL2", 1, 0.5], // VEC_DISTANCE_EUCLIDEAN: 1 / (1 + d)
    ];
    for (const [type, distance, score] of cases) {
      const { table } = await makeTable(fx[type], [
        { id: "a", title: "x", __atscript_distance: distance },
      ]);
      const [row] = (await table.vectorSearch([1, 0], { filter: {}, controls: {} })) as any[];
      expect(row).toEqual({ id: "a", title: "x", $score: expect.closeTo(score, 12) });
    }
  });

  it("the threshold caps the distance at its exact inverse (euclidean used the cosine one)", async () => {
    const cases: Array<[string, number, number]> = [
      ["VsCos", 0.9, 0.2], // 2 (1 − s)
      ["VsL2", 0.25, 3], // 1 / s − 1 (was: 2 (1 − s))
    ];
    for (const [type, threshold, cap] of cases) {
      const { driver, table } = await makeTable(fx[type]);
      await table.vectorSearchWithCount([1, 0], {
        filter: {},
        controls: { $threshold: threshold },
      });
      const select = searchCall(driver);
      expect(select.sql).toContain("WHERE `__atscript_distance` <= ? ORDER BY");
      expect(select.params![1]).toBeCloseTo(cap, 12);
      const count = driver.calls.find((c) => c.sql.includes("COUNT(*)"))!;
      expect(count.params!.at(-1)).toBeCloseTo(cap, 12);
    }
  });

  it("leaves out rows without a stored vector (a NULL distance)", async () => {
    const { driver, table } = await makeTable(fx.VsL2);
    await table.vectorSearchWithCount([0, 0], { filter: {}, controls: {} });
    const count = driver.calls.find((c) => c.sql.includes("COUNT(*)"))!;
    for (const sql of [searchCall(driver).sql, count.sql]) {
      expect(sql).toContain(") AS `_d` WHERE `__atscript_distance` IS NOT NULL) AS `_v`");
    }
  });

  it("a euclidean threshold at or below 0 caps nothing", async () => {
    const { driver, table } = await makeTable(fx.VsL2);
    await table.vectorSearch([0, 0], { filter: {}, controls: { $threshold: 0 } });
    expect(searchCall(driver).sql).not.toContain("`__atscript_distance` <=");
  });

  it("refuses a dotProduct index before any query runs", async () => {
    const { driver, table } = await makeTable(fx.VsDot);
    for (const run of [
      () => table.vectorSearch([1, 0], { filter: {}, controls: {} }),
      () => table.vectorSearchWithCount([1, 0], { filter: {}, controls: {} }),
    ]) {
      const err = (await run().catch((e: unknown) => e)) as DbError;
      expect(err).toBeInstanceOf(DbError);
      expect(err.code).toBe("INVALID_QUERY");
      expect(err.errors[0]).toMatchObject({ path: "embedding" });
      expect(err.errors[0]!.message).toContain(`uses "dotProduct"`);
    }
    expect(driver.calls.some((c) => c.sql.includes("STRING_TO_VECTOR"))).toBe(false);
  });

  it("$select keeps $score, and vectorSearchWithCount scores its rows", async () => {
    const { table } = await makeTable(fx.VsCos, [{ title: "x", __atscript_distance: 0 }]);
    const included = await table.vectorSearch([1, 0], {
      filter: {},
      controls: { $select: ["title"] },
    });
    expect(included).toEqual([{ title: "x", $score: 1 }]);

    // `$score` replaces the distance column in place: a fresh mock row
    const { table: paged } = await makeTable(fx.VsCos, [{ title: "x", __atscript_distance: 0 }]);
    const page = await paged.vectorSearchWithCount([1, 0], {
      filter: {},
      controls: { $select: { embedding: 0 } },
    });
    expect(page).toEqual({ data: [{ title: "x", $score: 1 }], count: 7 });
  });

  it("searches a renamed and a nested vector by their columns", async () => {
    const { driver, table } = await makeTable(fx.VsNamed);
    for (const [index, distance] of [
      ["about", "VEC_DISTANCE_COSINE(`about_vector`, STRING_TO_VECTOR(?))"],
      ["info.embedding", "VEC_DISTANCE_EUCLIDEAN(`info__embedding`, STRING_TO_VECTOR(?))"],
    ] as const) {
      driver.calls.length = 0;
      await table.vectorSearchWithCount(index, [1, 0], { filter: {}, controls: {} });
      const searches = driver.calls.filter((c) => c.sql.includes("STRING_TO_VECTOR"));
      expect(searches).toHaveLength(2); // the page and its count
      for (const { sql } of searches) expect(sql).toContain(distance);
    }
  });

  it("reports a renamed and a nested vector by their logical paths", async () => {
    const { table } = await makeTable(fx.VsNamed);
    expect(
      table.getSearchIndexes().map((i) => ({ name: i.name, fields: i.fields, type: i.type })),
    ).toEqual([
      { name: "about", fields: ["about"], type: "vector" },
      { name: "info.embedding", fields: ["info.embedding"], type: "vector" },
    ]);
  });

  it("a table without a vector index answers INVALID_QUERY, whatever the server supports", async () => {
    const table = new AtscriptDbTable(
      fx.VsPlain,
      new MysqlAdapter(createMockDriver({ get: [["VERSION()", { v: "8.0.0" }]] })),
    );
    for (const run of [
      () => table.vectorSearch([1, 0], { filter: {}, controls: {} }),
      () => table.vectorSearchWithCount([1, 0], { filter: {}, controls: {} }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "INVALID_QUERY",
        errors: [{ path: "$vector", message: "No vector index available" }],
      });
    }
  });
});

import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import type { TMssqlDriver } from "../types";
import {
  ANGLES,
  ANGLE_SCORES,
  POINTS,
  POINT_SCORES,
  Q_ANGLE,
  Q_POINT,
  expectAtLeast,
  expectDescending,
  expectScores,
  ids,
  type Row,
} from "../../../db/test-kit/vector-score-data";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Vector search on SQL Server (rule 17). On a server with the `vector` type
// (2025, Azure SQL): VECTOR(n) columns, an exact VECTOR_DISTANCE scan, the
// shared `$score` cases of every metric, and a JSON text column of a database
// made before the upgrade turned into VECTOR(n) in place by schema sync. On
// SQL Server 2022: the vectors are JSON text and the table is not
// vector-searchable.

const DB = "atscript_p6_vector";
const UPGRADE_DB = "atscript_p6_vector_upgrade";

const reachable = await mssqlReachable();
const opened = reachable ? await openMssqlSpace(DB) : undefined;
const vectorType = opened ? (await opened.driver.serverInfo()).vectorType : false;

let fx: Record<string, any>;

const TYPES = ["VsCos", "VsL2", "VsDot", "VsSchema", "VsOpt", "VsNamed", "VsWide"];

/** `n` numbers of a unit-free vector, varied by `seed`. */
const wideVector = (seed: number) =>
  Array.from({ length: 1536 }, (_, i) => Math.sin(seed * 7.3 + i * 0.37) * 10 ** ((i % 5) - 2));

/** A float32 as SQL Server prints it: 8 significant digits (Appendix B). */
const float32 = (x: number) => Number(Math.fround(x).toPrecision(8));

/** The type of `column` of `table` as `sys.columns` / `sys.types` name it. */
async function columnType(driver: MssqlDriver, table: string, column: string): Promise<string> {
  const row = await driver.get<{ t: string; len: number }>(
    `SELECT t.name AS "t", c.max_length AS "len" FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID(?) AND c.name = ?`,
    [table, column],
  );
  return `${row!.t}(${row!.len === -1 ? "max" : row!.len})`;
}

/** `driver` as it would answer on SQL Server 2022: no `vector` type. */
function as2022(driver: MssqlDriver): TMssqlDriver {
  return {
    run: (sql, params) => driver.run(sql, params),
    all: (sql, params) => driver.all(sql, params),
    get: (sql, params) => driver.get(sql, params),
    exec: (sql) => driver.exec(sql),
    begin: (isolation) => driver.begin(isolation),
    serverInfo: async () => ({ ...(await driver.serverInfo()), vectorType: false }),
    knownServerInfo: () => {
      const info = driver.knownServerInfo();
      return info && { ...info, vectorType: false };
    },
    close: async () => undefined,
  } as TMssqlDriver;
}

afterAll(async () => {
  await opened?.space.close();
  await dropMssqlDatabase(DB);
});

describe.skipIf(!vectorType)("[mssql live] vector $score (SQL Server 2025, Azure SQL)", () => {
  const space = opened?.space as DbSpace;
  const driver = opened?.driver as MssqlDriver;
  const t = (type: string): any => space.getTable(fx[type]);
  const search = (type: string, vector: number[], controls = {}): Promise<Row[]> =>
    t(type).vectorSearch(vector, { filter: {}, controls });

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/vector-score.as");
    expectSynced(await new SchemaSync(space).run(TYPES.map((name) => fx[name])));
    await t("VsCos").insertMany(ANGLES);
    await t("VsDot").insertMany(ANGLES);
    await t("VsL2").insertMany(POINTS);
    await t("VsSchema").insertMany(POINTS);
    await t("VsOpt").insertMany([...POINTS, { id: "n", title: "no vector" }]);
  });

  it("columns are VECTOR(n); the tables are in sync and vector-searchable", async () => {
    expect(await columnType(driver, "vs_cos", "embedding")).toBe("vector(16)");
    expect(await columnType(driver, "vs_wide", "embedding")).toBe("vector(6152)");
    await expectInSync(
      space,
      TYPES.map((name) => fx[name]),
    );
    expect(t("VsCos").isVectorSearchable()).toBe(true);
    expect(
      t("VsNamed")
        .getSearchIndexes()
        .map((i: any) => [i.name, i.type, i.description]),
    ).toEqual([
      ["about", "vector", "VECTOR(2) on about, cosine, exact scan"],
      ["info.embedding", "vector", "VECTOR(2) on info.embedding, euclidean, exact scan"],
    ]);
  });

  it("vectors read back as the server stores them: float32, 8 significant digits", async () => {
    const [row] = await t("VsCos").findMany({ filter: { id: "b" }, controls: {} });
    expect(row.embedding).toEqual(ANGLES[1]!.embedding.map(float32));
  });

  it("cosine: $score = (1 + cos) / 2, falling along the order; no distance column", async () => {
    const rows = await search("VsCos", Q_ANGLE);
    expect(ids(rows)).toEqual(["a", "b", "c", "e", "d"]);
    expectScores(rows, ANGLE_SCORES);
    expectDescending(rows);
  });

  it("euclidean: $score = 1 / (1 + distance)", async () => {
    const rows = await search("VsL2", Q_POINT);
    expect(ids(rows)).toEqual(["a", "b", "c", "d", "e"]);
    expectScores(rows, POINT_SCORES);
    expectDescending(rows);
  });

  it("dotProduct: $score = (1 + dot) / 2, from VECTOR_DISTANCE('dot'), the negative dot", async () => {
    const rows = await search("VsDot", Q_ANGLE);
    expect(ids(rows)).toEqual(["a", "b", "c", "e", "d"]);
    expectScores(rows, ANGLE_SCORES);
    expectDescending(rows);
  });

  it("$select keeps $score in its inclusion and exclusion forms", async () => {
    const [included] = await search("VsCos", Q_ANGLE, { $select: ["title"] });
    expect(included).toEqual({ title: "0°", $score: 1 });
    const [excluded] = await search("VsCos", Q_ANGLE, { $select: { embedding: 0 } });
    expect(excluded).toEqual({ id: "a", title: "0°", $score: 1 });
  });

  it("thresholds are scores on every metric: the row just under one is out", async () => {
    expect(ids(await search("VsCos", Q_ANGLE, { $threshold: 0.93 }))).toEqual(["a", "b"]);
    expect(ids(await search("VsCos", Q_ANGLE, { $threshold: 0.94 }))).toEqual(["a"]);
    const l2 = await search("VsL2", Q_POINT, { $threshold: 0.3 });
    expect(ids(l2)).toEqual(["a", "b", "c"]);
    expectAtLeast(l2, 0.3);
    expect(ids(await search("VsL2", Q_POINT, { $threshold: 0.24 }))).toEqual(["a", "b", "c", "d"]);
    expect(await search("VsL2", Q_POINT, { $threshold: 0 })).toHaveLength(5);
    expect(ids(await search("VsL2", Q_POINT, { $threshold: 1 }))).toEqual(["a"]);
    expect(await search("VsL2", Q_POINT, { $threshold: 1.5 })).toEqual([]);
    expect(ids(await search("VsDot", Q_ANGLE, { $threshold: 0.93 }))).toEqual(["a", "b"]);
    expect(ids(await search("VsDot", Q_ANGLE, { $threshold: 0.49 }))).toEqual(["a", "b", "c"]);
    // @db.search.vector.threshold 0.3
    expect(ids(await search("VsSchema", Q_POINT))).toEqual(["a", "b", "c"]);
  });

  it("vectorSearchWithCount: rows carry $score and the count agrees with them", async () => {
    for (const [type, vector, threshold] of [
      ["VsCos", Q_ANGLE, 0.4],
      ["VsL2", Q_POINT, 0.3],
      ["VsDot", Q_ANGLE, 0.4],
    ] as const) {
      const all = await t(type).vectorSearchWithCount(vector, {
        filter: {},
        controls: { $threshold: threshold },
      });
      expect([ids(all.data), all.count]).toEqual([["a", "b", "c"], 3]);
      const page = await t(type).vectorSearchWithCount(vector, {
        filter: {},
        controls: { $threshold: threshold, $limit: 2, $select: ["id"] },
      });
      expect([ids(page.data), page.count]).toEqual([["a", "b"], 3]);
    }
  });

  it("a filter, $skip and $limit; a row without a vector is never returned or counted", async () => {
    const all = ["a", "b", "c", "d", "e"];
    expect(ids(await search("VsOpt", Q_POINT, { $threshold: 0 }))).toEqual(all);
    const counted = await t("VsOpt").vectorSearchWithCount(Q_POINT, { filter: {}, controls: {} });
    expect([ids(counted.data), counted.count]).toEqual([all, 5]);
    const filtered = await t("VsOpt").vectorSearch(Q_POINT, {
      filter: { title: { $ne: "0" } },
      controls: { $skip: 1, $limit: 2 },
    });
    expect(ids(filtered)).toEqual(["c", "d"]);
  });

  it("a renamed and a nested vector answer their own searches", async () => {
    await t("VsNamed").insertMany([
      { id: "a", title: "a", about: [1, 0], info: { embedding: [5, 5] } },
      { id: "b", title: "b", about: [0, 1], info: { embedding: [0, 0] } },
    ]);
    const query = { filter: {}, controls: { $limit: 1 } };
    expect(await t("VsNamed").vectorSearch("about", [1, 0], query)).toMatchObject([
      { id: "a", about: [1, 0], $score: 1 },
    ]);
    expect(await t("VsNamed").vectorSearch("info.embedding", [0, 0], query)).toMatchObject([
      { id: "b", info: { embedding: [0, 0] }, $score: 1 },
    ]);
  });

  it("1,536 numbers: a generated key's multi-row insert, a decimal read exactly, the nearest first", async () => {
    const table = t("VsWide");
    const { insertedIds } = await table.insertMany([
      { title: "w1", price: "1.50", embedding: wideVector(1) },
      { title: "w2", price: "2.25", embedding: wideVector(2) },
      { title: "w3" },
    ]);
    expect(insertedIds).toHaveLength(3);
    const rows = await table.vectorSearchWithCount(wideVector(2), {
      filter: {},
      controls: { $threshold: 0 },
    });
    expect(rows.count).toBe(2);
    expect(rows.data.map((r: any) => [r.title, r.price])).toEqual([
      ["w2", "2.25"],
      ["w1", "1.50"],
    ]);
    expect(rows.data[0].$score).toBeCloseTo(1, 6);
    expect(rows.data[0].embedding).toEqual(wideVector(2).map(float32));
  });

  it("a vector of another length is refused before the server sees it, stored or searched", async () => {
    const table = t("VsCos");
    await expect(
      table.insertOne({ id: "x", title: "x", embedding: [1, 2, 3] }),
    ).rejects.toMatchObject({ errors: [{ path: "embedding", code: "VECTOR_LENGTH" }] });
    await expect(search("VsCos", [1, 2, 3])).rejects.toMatchObject({ code: "INVALID_QUERY" });
  });

  it("after an upgrade from 2022: schema sync turns the JSON text columns into VECTOR(n) in place", async () => {
    const { driver: upgrade, space: current } = await openMssqlSpace(UPGRADE_DB);
    try {
      const before = new DbSpace(() => new MssqlAdapter(as2022(upgrade)));
      const types = [fx.VsCos, fx.VsWide];
      expectSynced(await new SchemaSync(before).run(types));
      expect(await columnType(upgrade, "vs_cos", "embedding")).toBe("nvarchar(max)");
      const old = before.getTable(fx.VsCos) as any;
      expect(old.isVectorSearchable()).toBe(false);
      await old.insertMany(ANGLES);
      await (before.getTable(fx.VsWide) as any).insertMany([
        { title: "w1", embedding: wideVector(1) },
        { title: "w2", embedding: wideVector(2) },
      ]);

      expectSynced(await new SchemaSync(current).run(types));
      expect(await columnType(upgrade, "vs_cos", "embedding")).toBe("vector(16)");
      expect(await columnType(upgrade, "vs_wide", "embedding")).toBe("vector(6152)");
      await expectInSync(current, types);
      const rows = await (current.getTable(fx.VsCos) as any).vectorSearch(Q_ANGLE, {
        filter: {},
        controls: {},
      });
      expect(ids(rows)).toEqual(["a", "b", "c", "e", "d"]);
      expectScores(rows, ANGLE_SCORES);
      const [wide] = await (current.getTable(fx.VsWide) as any).vectorSearch(wideVector(1), {
        filter: {},
        controls: { $limit: 1 },
      });
      expect(wide.title).toBe("w1");
      expect(wide.embedding).toEqual(wideVector(1).map(float32));
    } finally {
      await current.close();
      await dropMssqlDatabase(UPGRADE_DB);
    }
  });
});

describe.skipIf(!reachable || vectorType)("[mssql live] vectors on SQL Server 2022", () => {
  const space = opened?.space as DbSpace;
  const driver = opened?.driver as MssqlDriver;
  const t = (type: string): any => space.getTable(fx[type]);

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/vector-score.as");
    expectSynced(await new SchemaSync(space).run(TYPES.map((name) => fx[name])));
    await t("VsCos").insertMany(ANGLES);
  });

  it("vector columns are JSON text and round-trip exactly; the tables are in sync", async () => {
    expect(await columnType(driver, "vs_cos", "embedding")).toBe("nvarchar(max)");
    expect(await columnType(driver, "vs_wide", "embedding")).toBe("nvarchar(max)");
    const rows = await t("VsCos").findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    expect(rows.map((r: any) => r.embedding)).toEqual(
      ANGLES.toSorted((a, b) => (a.id < b.id ? -1 : 1)).map((r) => r.embedding),
    );
    await expectInSync(
      space,
      TYPES.map((name) => fx[name]),
    );
  });

  it("the table is not vector-searchable: no vector index listed, a search is NOT_SUPPORTED", async () => {
    expect(t("VsCos").isVectorSearchable()).toBe(false);
    expect(t("VsCos").getSearchIndexes()).toEqual([]);
    for (const run of [
      () => t("VsCos").vectorSearch(Q_ANGLE, { filter: {}, controls: {} }),
      () => t("VsCos").vectorSearchWithCount(Q_ANGLE, { filter: {}, controls: {} }),
    ]) {
      const error = await caught(run());
      expect(error.code).toBe("NOT_SUPPORTED");
      expect(error.errors[0]).toMatchObject({
        path: "$vector",
        message: "Vector search needs SQL Server 2025 or Azure SQL",
      });
    }
  });
});

import { describe, it, expect, beforeAll, vi } from "vite-plus/test";

import { LIST_INDEXES_SQL } from "../ddl";
import { keyColumnBytes } from "../geo";
import { bindTable, prepareFixtures } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

// Geo on SQL Server (rule 6): GEOGRAPHY points, `$geoWithin` and geo search by
// STDistance (meters on WGS 84), the page read over a derived table with its
// `$select`, exact decimals and key order, and `@db.index.geo` as a spatial
// index on a keyed table.

let fx: Record<string, any>;
let gv: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/geo.as");
  gv = await import("./fixtures/geo-vector-sync.as");
});

function setup(type: string, options?: TMockDriverOptions, logger?: unknown) {
  return bindTable(fx[type], options, logger);
}

type Calls = { calls: Array<{ sql: string; method: string; params?: unknown[] }> };

/** The spatial index statements of the calls. */
const spatial = (driver: Calls) => driver.calls.filter((c) => c.sql.includes("SPATIAL"));

/** The geo statements (page and count) of the calls. */
const geoCalls = (driver: Calls) => driver.calls.filter((c) => c.sql.includes("STDistance"));

const SOURCE =
  `(SELECT "t".*, "t"."geo".STDistance(geography::Point(?, ?, 4326)) AS "__atscript_distance" ` +
  `FROM "geo_listings" AS "t" WHERE "status" = ?) AS "t"`;

describe("MssqlAdapter — geo", () => {
  it("is geo-searchable", () => {
    expect(setup("GeoListing").adapter.isGeoSearchable()).toBe(true);
  });

  it("$geoWithin: STDistance from geography::Point(lat, lng, 4326) within the radius", async () => {
    const { driver, table } = setup("GeoListing");
    await table.findMany({
      filter: { geo: { $geoWithin: { center: [13.4, 52.5], radius: 1000 } } },
      controls: {},
    } as any);
    const [call] = geoCalls(driver);
    expect(call!.sql).toBe(
      `SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0" FROM "geo_listings" WHERE "geo".STDistance(geography::Point(?, ?, 4326)) <= ?`,
    );
    expect(call!.params).toEqual([52.5, 13.4, 1000]);
  });

  it("a page: the distance source, the window, closest first then the key; $select keeps the distance", async () => {
    const { driver, table } = setup("GeoListing", {
      all: [["STDistance", [{ id: 1, title: "near", __atscript_distance: 1113.19 }]]],
    });
    const rows = await table.geoSearch([0.5, 0.25], {
      filter: { status: "ACTIVE" },
      controls: { $maxDistance: 3000, $minDistance: 10, $select: ["id", "title"], $limit: 10 },
    } as any);
    const [call] = geoCalls(driver);
    expect(call!.sql).toBe(
      `SELECT "id", "title", "__atscript_distance" FROM ${SOURCE} ` +
        `WHERE "__atscript_distance" IS NOT NULL AND "__atscript_distance" <= ? AND "__atscript_distance" >= ? ` +
        `ORDER BY "__atscript_distance" ASC, "id" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
    );
    expect(call!.params).toEqual([0.25, 0.5, "ACTIVE", 3000, 10, 0, 10]);
    expect(rows).toEqual([{ id: 1, title: "near", $distance: 1113.19 }]);
  });

  it("without $select: every column (the distance among them) and the decimals read exactly", async () => {
    const { driver, table } = setup("GeoListing", {
      all: [
        [
          "STDistance",
          [{ id: 1, title: "x", price: 1.5, __as_d0: "1.50", __atscript_distance: 0 }],
        ],
      ],
    });
    const rows = (await table.geoSearch([0, 0], {
      filter: { status: "ACTIVE" },
      controls: {},
    } as any)) as any[];
    const [call] = geoCalls(driver);
    expect(call!.sql).toBe(
      `SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0" FROM ${SOURCE} ` +
        `WHERE "__atscript_distance" IS NOT NULL ORDER BY "__atscript_distance" ASC, "id" ASC`,
    );
    expect(rows).toEqual([{ id: 1, title: "x", price: "1.50", $distance: 0 }]);
  });

  it("$sort does not order a geo page", async () => {
    const { driver, adapter } = setup("GeoListing");
    await adapter.geoSearch([0, 0], { filter: {}, controls: { $sort: { title: 1 } } } as any);
    const [call] = geoCalls(driver);
    expect(call!.sql).toContain(`ORDER BY "__atscript_distance" ASC, "id" ASC`);
    expect(call!.sql).not.toContain(`"title"`);
  });

  it("rows at one distance come by the primary key, a renamed key column by its column", async () => {
    const { driver, table } = setup("GeoSpot", {
      all: [["STDistance", [{ name: "a", __atscript_distance: 0 }]]],
    });
    const rows = await table.geoSearch([0, 0], { controls: { $select: ["name"] } } as any);
    const [call] = geoCalls(driver);
    expect(call!.sql).toContain(`ORDER BY "__atscript_distance" ASC, "zone_code" ASC, "no" ASC`);
    expect(rows).toEqual([{ name: "a", $distance: 0 }]);
  });

  it("geoSearchWithCount: the page and COUNT_BIG over the same source and window", async () => {
    const { driver, table } = setup("GeoListing", {
      all: [
        ["COUNT_BIG", [{ cnt: "7" }]],
        ["STDistance", [{ id: 1, __atscript_distance: 5 }]],
      ],
    });
    const result = await table.geoSearchWithCount([0.5, 0.25], {
      filter: { status: "ACTIVE" },
      controls: { $maxDistance: 3000, $limit: 1 },
    } as any);
    const count = geoCalls(driver).find((c) => c.sql.includes("COUNT_BIG"))!;
    expect(count.sql).toBe(
      `SELECT COUNT_BIG(*) AS "cnt" FROM ${SOURCE} WHERE "__atscript_distance" IS NOT NULL AND "__atscript_distance" <= ?`,
    );
    expect(count.params).toEqual([0.25, 0.5, "ACTIVE", 3000]);
    expect(result).toEqual({ data: [{ id: 1, $distance: 5 }], count: 7 });
  });

  it("$limit 0 reads no row", async () => {
    const { driver, table } = setup("GeoListing");
    expect(await table.geoSearch([0, 0], { controls: { $limit: 0 } } as any)).toEqual([]);
    expect(geoCalls(driver)).toEqual([]);
  });

  it("a named geo index reads its own column; an unknown one is refused", async () => {
    const { driver, table } = setup("GeoTrip");
    await table.geoSearch("end", [0, 0], { controls: {} } as any);
    expect(geoCalls(driver)[0]!.sql).toContain(
      `"t"."destination".STDistance(geography::Point(?, ?, 4326))`,
    );
    await expect(table.geoSearch("nope", [0, 0], { controls: {} } as any)).rejects.toMatchObject({
      code: "GEO_INDEX_MISSING",
    });
  });

  it("the filter applies inside the source, before the window", async () => {
    const { adapter, driver } = setup("GeoListing");
    await adapter.geoSearch([0, 0], { filter: { id: { $in: [1, 2] } }, controls: {} } as any);
    expect(geoCalls(driver)[0]!.sql).toContain(
      `WHERE "id" IN (?, ?)) AS "t" WHERE "__atscript_distance" IS NOT NULL`,
    );
  });
});

describe("MssqlAdapter — spatial indexes", () => {
  it("@db.index.geo on a keyed table: CREATE SPATIAL INDEX … USING GEOGRAPHY_AUTO_GRID", async () => {
    const { driver, table } = setup("GeoListing");
    await table.syncIndexes();
    expect(spatial(driver).map((c) => c.sql)).toEqual([
      `CREATE SPATIAL INDEX "atscript__geo__geo" ON "geo_listings" ("geo") USING GEOGRAPHY_AUTO_GRID`,
    ]);
  });

  it("a listed spatial index (its column at key ordinal 0) is kept", async () => {
    expect(LIST_INDEXES_SQL).toContain("(ic.key_ordinal > 0 OR i.type = 4)");
    const { driver, table } = setup("GeoListing", {
      all: [
        [
          "i.filter_definition",
          [{ name: "atscript__geo__geo", col: "geo", desc: false, filter: null }],
        ],
      ],
    });
    const changes = await table.syncIndexes();
    expect(spatial(driver)).toEqual([]);
    expect(driver.calls.some((c) => c.sql.startsWith("DROP INDEX"))).toBe(false);
    expect(changes ?? []).toEqual([]);
  });

  it("a stale spatial index is dropped", async () => {
    const { driver, table } = setup("GeoTrip", {
      all: [
        [
          "i.filter_definition",
          [{ name: "atscript__geo__old", col: "origin", desc: false, filter: null }],
        ],
      ],
    });
    await table.syncIndexes();
    expect(driver.calls.map((c) => c.sql)).toContain(
      `DROP INDEX "atscript__geo__old" ON "geo_trips"`,
    );
    expect(spatial(driver)).toHaveLength(2);
  });

  it("a table without a primary key: no spatial index, a warning", async () => {
    const warn = vi.fn();
    const logger = { log: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn };
    const { driver, table } = setup("GeoLog", undefined, logger);
    await table.syncIndexes();
    expect(spatial(driver)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      `[atscript/db-mssql] geo index "geo" on "geo_logs": SQL Server builds a spatial index only on a table with a clustered primary key — geo search scans the table`,
    );
  });

  it("a keyless table is still geo-searchable (a scan), ordered by distance alone", async () => {
    const { driver, table } = setup("GeoLog");
    await table.geoSearch([0, 0], { controls: {} } as any);
    expect(geoCalls(driver)[0]!.sql).toMatch(/ORDER BY "__atscript_distance" ASC$/);
  });
});

/** `type`'s index sync: its spatial statements and the warnings. */
async function syncIndexes(type: unknown) {
  const warn = vi.fn();
  const logger = { log: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn };
  const { driver, table } = bindTable(type, undefined, logger);
  await table.syncIndexes();
  return {
    spatial: spatial(driver).map((c) => c.sql),
    warnings: warn.mock.calls.map((c) => c[0]),
  };
}

describe("MssqlAdapter — the geo index verdict", () => {
  it("a key's declared bytes: text and binary by length, decimals by precision, the fixed-size types", () => {
    expect(
      ["NVARCHAR(255)", "NCHAR(36)", "VARCHAR(10)", "VARBINARY(16)", "BINARY(8)"].map(
        keyColumnBytes,
      ),
    ).toEqual([510, 72, 10, 16, 8]);
    expect(
      ["DECIMAL(9,2)", "DECIMAL(10,2)", "NUMERIC(28,0)", "DECIMAL(38,10)"].map(keyColumnBytes),
    ).toEqual([5, 9, 13, 17]);
    expect(
      ["BIT", "TINYINT", "SMALLINT", "INT", "BIGINT", "REAL", "FLOAT"].map(keyColumnBytes),
    ).toEqual([1, 1, 2, 4, 8, 4, 8]);
    expect(keyColumnBytes("DATETIMEOFFSET(7)")).toBe(0);
  });

  // WHY: SQL Server refuses a spatial index on a table whose primary key may take over 895
  // bytes (12016), also on an empty table: every sync failed.
  it("a primary key over 895 bytes: no spatial index, a warning naming its size", async () => {
    expect(await syncIndexes(gv.GvWideKey)).toEqual({
      spatial: [],
      warnings: [
        `[atscript/db-mssql] geo index "geo" on "gv_wide_keys": SQL Server builds a spatial index only on a table with a clustered primary key of at most 895 bytes, and this one's columns take up to 1,020 — geo search scans the table`,
      ],
    });
    expect((await syncIndexes(gv.GvLongKey)).warnings).toEqual([
      expect.stringContaining("of at most 895 bytes, and this one's columns take up to 896"),
    ]);
    expect(await syncIndexes(gv.GvFitKey)).toEqual({
      spatial: [
        `CREATE SPATIAL INDEX "atscript__geo__geo" ON "gv_fit_keys" ("geo") USING GEOGRAPHY_AUTO_GRID`,
      ],
      warnings: [],
    });
  });

  // WHY: the verdict read the field's kind, not its column: a point stored as text by
  // @db.mssql.type got a CREATE SPATIAL INDEX (12002).
  it("a point column that is no GEOGRAPHY (@db.mssql.type): no spatial index, no warning", async () => {
    expect(await syncIndexes(gv.GvTextPoint)).toEqual({ spatial: [], warnings: [] });
  });
});

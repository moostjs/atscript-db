import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Geo on SQL Server (rule 6), both servers: GEOGRAPHY points, distances by
// STDistance in meters on WGS 84 (as-test 52's figures within 0.5%), windows,
// filters, `$select`, counts and stable pages; `@db.index.geo` as a spatial
// index (none on a keyless table), kept through the primary key's changes.

const DB = "atscript_p6_geo";

const reachable = await mssqlReachable();

let fx: Record<string, any>;

const NEAR: [number, number] = [0.01, 0]; // ~1113 m from [0, 0]
const MID: [number, number] = [0.02, 0]; // ~2226 m
const FAR: [number, number] = [0.05, 0]; // ~5565 m

const noop = () => undefined;

describe.skipIf(!reachable)("[mssql live] geo", () => {
  let driver: MssqlDriver;
  let space: DbSpace;
  /** What the space's logger warned (a mock's calls are reset before each test). */
  const warnings: string[] = [];
  const table = (type: string) => space.getTable(fx[type]) as any;
  const titles = (rows: any[]) => rows.map((r) => r.title);

  /** The spatial indexes of `name`. */
  const spatialIndexes = async (name: string) =>
    (
      await driver.all<{ name: string }>(
        `SELECT name AS "name" FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND type = 4 ORDER BY name`,
        [name],
      )
    ).map((r) => r.name);

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/geo.as");
    ({ driver } = await openMssqlSpace(DB));
    const warn = (message: string) => warnings.push(message);
    const logger = { error: noop, log: noop, info: noop, debug: noop, warn };
    space = new DbSpace(() => new MssqlAdapter(driver), { logger });
    const types = ["GeoListing", "GeoSpot", "GeoLog", "GeoTrip"].map((t) => fx[t]);
    expectSynced(await new SchemaSync(space).run(types));
    await table("GeoListing").insertMany([
      { title: "near", status: "ACTIVE", price: "12.50", geo: NEAR },
      { title: "mid", status: "ACTIVE", price: "3", geo: MID },
      { title: "far", status: "INACTIVE", geo: FAR },
      { title: "nowhere", status: "ACTIVE" },
    ]);
  });

  afterAll(async () => {
    await driver?.close();
    await dropMssqlDatabase(DB);
  });

  it("sync: a spatial index per geo index of a keyed table; none, with a warning, on a keyless one; in sync after", async () => {
    expect(await spatialIndexes("geo_listings")).toEqual(["atscript__geo__geo"]);
    expect(await spatialIndexes("geo_spots")).toEqual(["atscript__geo__geo"]);
    expect(await spatialIndexes("geo_trips")).toEqual([
      "atscript__geo__end",
      "atscript__geo__start",
    ]);
    expect(await spatialIndexes("geo_logs")).toEqual([]);
    expect(warnings).toEqual([
      `[atscript/db-mssql] geo index "geo" on "geo_logs": SQL Server builds a spatial index only on a table with a clustered primary key — geo search scans the table`,
    ]);
    const types = ["GeoListing", "GeoSpot", "GeoLog", "GeoTrip"].map((t) => fx[t]);
    await expectInSync(space, types);
  });

  it("a point round-trips as [lng, lat]; a row without one reads null", async () => {
    const t = table("GeoListing");
    const { insertedId } = await t.insertOne({ title: "sf", status: "X", geo: [-122.42, 37.77] });
    expect((await t.findOne({ filter: { id: insertedId }, controls: {} })).geo).toEqual([
      -122.42, 37.77,
    ]);
    expect((await t.findOne({ filter: { title: "nowhere" }, controls: {} })).geo ?? null).toBe(
      null,
    );
    await t.deleteOne({ id: insertedId });
  });

  it("distances in meters on WGS 84 (within 0.5% of as-test 52's), closest first, no row without a point", async () => {
    const rows = await table("GeoListing").geoSearch([0, 0], { controls: {} });
    expect(titles(rows)).toEqual(["near", "mid", "far"]);
    for (const [row, meters] of rows.map((r: any, i: number) => [r, [1113, 2226, 5565][i]])) {
      expect(row.$distance).toBeGreaterThan(meters * 0.995);
      expect(row.$distance).toBeLessThan(meters * 1.005);
    }
    // the ellipsoid's own figure (W10)
    expect(rows[0].$distance).toBeCloseTo(1113.1949, 3);
    // decimals exact, the point as [lng, lat]
    expect(rows[0]).toMatchObject({ price: "12.50", geo: NEAR, status: "ACTIVE" });
  });

  it("windows and the filter (as-test 52.6)", async () => {
    const t = table("GeoListing");
    expect(titles(await t.geoSearch([0, 0], { controls: { $maxDistance: 3000 } }))).toEqual([
      "near",
      "mid",
    ]);
    expect(
      titles(await t.geoSearch([0, 0], { controls: { $minDistance: 1500, $maxDistance: 3000 } })),
    ).toEqual(["mid"]);
    expect(
      titles(await t.geoSearch([0, 0], { filter: { status: "INACTIVE" }, controls: {} })),
    ).toEqual(["far"]);
  });

  it("$select returns exactly its fields and $distance (as-test 91.1)", async () => {
    const rows = await table("GeoListing").geoSearch([0, 0], {
      controls: { $select: ["id", "title"], $maxDistance: 3000 },
    });
    expect(rows.map((r: any) => Object.keys(r).toSorted())).toEqual([
      ["$distance", "id", "title"],
      ["$distance", "id", "title"],
    ]);
    const priced = await table("GeoListing").geoSearch([0, 0], {
      controls: { $select: ["price"], $limit: 1 },
    });
    expect(priced).toEqual([{ price: "12.50", $distance: expect.any(Number) }]);
  });

  it("geoSearchWithCount: a page and every row of the window (as-test 52.7)", async () => {
    const page = await table("GeoListing").geoSearchWithCount([0, 0], {
      controls: { $maxDistance: 3000, $limit: 1 },
    });
    expect(page.count).toBe(2);
    expect(titles(page.data)).toEqual(["near"]);
    const all = await table("GeoListing").geoSearchWithCount([0, 0], { controls: {} });
    expect([titles(all.data), all.count]).toEqual([["near", "mid", "far"], 3]);
  });

  it("$geoWithin in a filter", async () => {
    const rows = await table("GeoListing").findMany({
      filter: { geo: { $geoWithin: { center: [0, 0], radius: 1500 } } },
      controls: {},
    });
    expect(titles(rows)).toEqual(["near"]);
    const ring = await table("GeoListing").findMany({
      filter: { geo: { $geoWithin: { center: NEAR, radius: 1200 } } },
      controls: { $sort: { title: 1 } },
    });
    expect(titles(ring)).toEqual(["mid", "near"]);
  });

  it("$maxDistance includes a row exactly that far; rows at one distance page in key order", async () => {
    const t = table("GeoSpot");
    const rows = Array.from({ length: 60 }, (_, i) => ({
      zone: `z${i % 3}`,
      no: 59 - i,
      name: `n${i}`,
      geo: [(i % 4) * 0.01, 0] as [number, number],
    }));
    await t.insertMany(rows);
    const all = await t.geoSearch([0, 0], { controls: { $limit: 100 } });
    expect(all).toHaveLength(60);
    for (const at of [7, 22, 45, 59]) {
      const $maxDistance = all[at].$distance;
      const near = await t.geoSearchWithCount([0, 0], { controls: { $maxDistance, $limit: 100 } });
      const expected = all.filter((r: any) => r.$distance <= $maxDistance);
      expect(near.data).toEqual(expected);
      expect(near.count).toBe(expected.length);
    }
    const paged: any[] = [];
    for (let $skip = 0; $skip < 60; $skip += 7) {
      paged.push(
        ...(await t.geoSearch([0, 0], { controls: { $limit: 7, $skip, $select: ["name"] } })),
      );
    }
    const key = (r: any) => [r.$distance, r.zone, r.no];
    const ordered = all.toSorted(
      (a: any, b: any) =>
        a.$distance - b.$distance || (a.zone < b.zone ? -1 : a.zone > b.zone ? 1 : a.no - b.no),
    );
    expect(all.map(key)).toEqual(ordered.map(key));
    expect(paged.map((r) => r.name)).toEqual(ordered.map((r: any) => r.name));
  });

  it("a keyless table searches without an index (a scan)", async () => {
    const t = table("GeoLog");
    await t.insertMany([{ line: "b", geo: MID }, { line: "a", geo: NEAR }, { line: "none" }]);
    const rows = await t.geoSearch([0, 0], { controls: { $maxDistance: 3000 } });
    expect(rows.map((r: any) => r.line)).toEqual(["a", "b"]);
  });

  it("a named geo index reads its own column", async () => {
    const t = table("GeoTrip");
    await t.insertMany([
      { id: 1, origin: NEAR, destination: FAR },
      { id: 2, origin: FAR, destination: NEAR },
    ]);
    const ids = async (index: string) =>
      (await t.geoSearch(index, [0, 0], { controls: {} })).map((r: any) => r.id);
    expect(await ids("start")).toEqual([1, 2]);
    expect(await ids("end")).toEqual([2, 1]);
  });

  it("the spatial index stays through a key type change and a key change, and goes with its annotation", async () => {
    const stage = async (type: string) => {
      const staged = new DbSpace(() => new MssqlAdapter(driver));
      expectSynced(await new SchemaSync(staged).run([fx[type]]));
      await expectInSync(staged, [fx[type]]);
      return staged.getTable(fx[type]) as any;
    };
    const codes = async (t: any) =>
      (await t.geoSearch([0, 0], { controls: {} })).map((r: any) => r.code);

    const v1 = await stage("GeoKeyV1");
    await v1.insertMany([
      { id: 2, code: "b", geo: MID },
      { id: 1, code: "a", geo: NEAR },
      { id: 3, code: "c" },
    ]);
    expect(await spatialIndexes("geo_keys")).toEqual(["atscript__geo__geo"]);

    // INT → BIGINT: the key is lifted (a key under a spatial index can't be dropped, 3734)
    const v2 = await stage("GeoKeyV2");
    expect(await spatialIndexes("geo_keys")).toEqual(["atscript__geo__geo"]);
    expect(await codes(v2)).toEqual(["a", "b"]);

    // the key moves to `code`: the spatial index goes first, index sync puts it back
    const v3 = await stage("GeoKeyV3");
    expect(await spatialIndexes("geo_keys")).toEqual(["atscript__geo__geo"]);
    expect(await codes(v3)).toEqual(["a", "b"]);

    const v4 = await stage("GeoKeyV4");
    expect(await spatialIndexes("geo_keys")).toEqual([]);
    await expect(v4.geoSearch([0, 0], { controls: {} })).rejects.toMatchObject({
      code: "GEO_INDEX_MISSING",
    });
  });
});

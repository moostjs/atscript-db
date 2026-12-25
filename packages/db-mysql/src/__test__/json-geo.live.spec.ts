import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Server-gated (see live-server.ts), on MySQL and MariaDB. The two write and
// report JSON columns and SRIDs differently: each change here must be applied
// once and then be up to date.

const DB = "json_geo";
const reachable = await mysqlReachable();

const BERLIN: [number, number] = [13.4, 52.52];
const POTSDAM: [number, number] = [13.06, 52.4];

let fx: Record<string, any>;
let driver: Mysql2Driver;

const space = () => new DbSpace(() => new MysqlAdapter(driver));
const table = (type: string) => space().getTable(fx[type]) as any;

/** Syncs `type`, then again with a forced comparison: the second run must find nothing. */
async function converges(type: string): Promise<void> {
  const first = await new SchemaSync(space()).run([fx[type]], { onError: "silent" });
  expect(first.entries.flatMap((e) => e.errors)).toEqual([]);
  expect(first.status).toBe("synced");
  const plan = await new SchemaSync(space()).plan([fx[type]], { force: true });
  expect(plan.entries.map((e) => [e.name, e.status])).toEqual([[expect.any(String), "in-sync"]]);
}

describe.skipIf(!reachable)("[mysql live] JSON columns and points", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = (await import("./fixtures/json-geo.as")) as any;
    driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
  });

  afterAll(async () => {
    await driver?.close();
    await dropMysqlDatabase(DB);
  });

  it("creates JSON columns", async () => {
    await converges("JgPlace");
    await table("JgPlace").insertMany([
      { id: 1, name: "1", tags: ["park", "it's"], spot: BERLIN },
      { id: 2, name: "2", tags: [], spot: null },
    ]);
    const found = await table("JgPlace").findMany({ filter: { spot: { $exists: true } } });
    expect(found).toEqual([{ id: 1, name: "1", tags: ["park", "it's"], spot: BERLIN }]);
  });

  it("a renamed JSON column, a new one, and JSON that becomes a point", async () => {
    await converges("JgPlaceMoved");
    expect(await table("JgPlaceMoved").findMany({ controls: { $sort: { id: 1 } } })).toEqual([
      { id: 1, name: "1", labels: ["park", "it's"], notes: [], spot: BERLIN },
      { id: 2, name: "2", labels: [], notes: [], spot: null },
    ]);
  });

  it("'recreate' keeps JSON and points (the server's own JSON checks are no rules of the app)", async () => {
    await converges("JgPlaceRebuilt");
    expect(await table("JgPlaceRebuilt").findById(1)).toEqual({
      id: 1,
      name: 1,
      labels: ["park", "it's"],
      notes: [],
      spot: BERLIN,
    });
  });

  it("writes and searches points", async () => {
    const places = table("JgPlaceRebuilt");
    await places.updateOne({ id: 2, spot: POTSDAM });
    const near = await places.geoSearch(BERLIN, { controls: { $maxDistance: 50_000 } });
    expect(near.map((r: any) => [r.id, Math.round(r.$distance / 1000)])).toEqual([
      [1, 0],
      [2, 27],
    ]);
    const circle = { spot: { $geoWithin: { center: BERLIN, radius: 1000 } } };
    expect((await places.findMany({ filter: circle })).map((r: any) => r.id)).toEqual([1]);
  });

  it("stores vectors as JSON where it cannot search them", async () => {
    await converges("JgVector");
    const vectors = table("JgVector");
    await vectors.insertOne({ id: 1, embedding: [0.5, 1] });
    expect(await vectors.findById(1)).toEqual({ id: 1, embedding: [0.5, 1] });
    await expect(vectors.vectorSearch([1, 0], {})).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
    });
  });
});

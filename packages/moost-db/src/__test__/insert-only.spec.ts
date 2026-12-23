/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { createAdapter } from "@atscript/db-memory";
import { Inherit, getMoostInfact } from "moost";

import { markTimeSeries } from "../../../db/test-kit/insert-only-cases";
import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// The HTTP side of a `@db.mongo.timeseries` table: rows are added and read;
// `/meta` lists nothing else and every other write answers 400 `INSERT_ONLY`.

const T0 = Date.UTC(2026, 0, 1);
const row = (i: number) => ({ at: T0 + i * 3_600_000, sensorId: 1, channel: "a", value: i });

let send: THttpSend;
let readings: any;

beforeAll(async () => {
  await prepareFixtures();
  const { IoSensor, IoReading } = (await import("./fixtures/insert-only.as")) as any;
  markTimeSeries(IoReading, "at", "sensorId");
  getMoostInfact()._cleanup();
  const db = createAdapter();
  const sensors = db.getTable(IoSensor) as any;
  readings = db.getTable(IoReading) as any;
  await sensors.insertOne({ id: 1, name: "s" });

  @TableController(readings, "readings")
  @Inherit()
  class Readings extends AsDbController {}
  @TableController(sensors, "sensors")
  @Inherit()
  class Sensors extends AsDbController {}

  send = await bootHttp(Readings, Sensors);
});

describe("an insert-only table over HTTP", () => {
  it("lists only the operations that work, and no way to name a row", async () => {
    const { body } = await send("GET", "/readings/meta");
    expect(body.crud).toEqual({ ...body.crud, insert: [] });
    expect(Object.keys(body.crud)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(update|replace|remove)$/)]),
    );
    expect(body.crud).toHaveProperty("query");
    expect(body.primaryKeys).toEqual([]);
    expect((await send("GET", "/sensors/meta")).body.crud).toHaveProperty("update");
  });

  it("takes one row and several, and reads them in buckets", async () => {
    expect((await send("POST", "/readings", row(0))).status).toBe(201);
    expect((await send("POST", "/readings", [row(1), row(25)])).body.insertedCount).toBe(2);
    const rows = await send("GET", "/readings/query?at>=" + (T0 + 1) + "&$sort=at&$select=at");
    expect(rows.body).toEqual([{ at: row(1).at }, { at: row(25).at }]);
  });

  it.each([
    ["PATCH", "/readings", row(0)],
    ["PATCH", "/readings", [row(0)]],
    ["PUT", "/readings", row(0)],
    ["PUT", "/readings", [row(0)]],
    ["DELETE", "/readings/1", undefined],
    ["DELETE", "/readings?at=1", undefined],
    ["POST", "/readings?$onConflict=ignore", row(3)],
    ["POST", "/readings", { ...row(3), sensor: { id: 2, name: "new" } }],
    ["POST", "/sensors", { id: 3, name: "new", readings: [row(3)] }],
    ["PATCH", "/sensors", { id: 1, readings: { $insert: [row(3)] } }],
  ])("%s %s answers 400 INSERT_ONLY", async (method, path, body) => {
    const before = await readings.count({ filter: {} });
    const res = await send(method, path, body);
    expect(res.body).toMatchObject({
      statusCode: 400,
      code: "INSERT_ONLY",
      errors: [{ code: "INSERT_ONLY", message: expect.stringContaining("insert-only") }],
    });
    expect(await readings.count({ filter: {} })).toBe(before);
  });

  it("has no row to read by id", async () => {
    expect((await send("GET", "/readings/one/1")).status).toBe(404);
  });
});

/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { DbError, type TDbWriteGuardContext } from "@atscript/db";
import { createAdapter } from "@atscript/db-memory";
import { HttpError } from "@moostjs/event-http";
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
const checked: string[] = [];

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

  /** What a permission layer does: a check for every table, but a guard for a series. */
  @Inherit()
  class Scoped extends AsDbController {
    protected override checkWrite() {
      checked.push("check");
    }
    protected override guardWrite(ctx: TDbWriteGuardContext<any>) {
      checked.push("guard");
      if (ctx.rows.some((r: any) => r.channel === "forbidden")) throw new HttpError(403);
    }
  }
  @TableController(readings, "checked")
  @Inherit()
  class Checked extends Scoped {}
  @TableController(readings, "scoped")
  @Inherit()
  class ScopedReadings extends Scoped {
    protected override usesCheckWrite() {
      return super.usesCheckWrite() && !this.table.timeSeries;
    }
  }
  @TableController(sensors, "scoped-sensors")
  @Inherit()
  class ScopedSensors extends Scoped {
    protected override usesCheckWrite() {
      return super.usesCheckWrite() && !this.table.timeSeries;
    }
  }

  send = await bootHttp(Readings, Sensors, Checked, ScopedReadings, ScopedSensors);
});

describe("an insert-only table over HTTP", () => {
  it("lists only the operations that work, and no way to name a row", async () => {
    const { body } = await send("GET", "/readings/meta");
    expect(body.crud).toEqual({ ...body.crud, insert: [] });
    for (const op of ["one", "update", "replace", "remove"])
      expect(body.crud).not.toHaveProperty(op);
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
    // (what the same call in code is told to do instead)
    expect(JSON.stringify(res.body)).not.toMatch(/deleteMany|by filter/);
    expect(await readings.count({ filter: {} })).toBe(before);
  });

  it("takes no insert that checkWrite would have to read back", async () => {
    expect((await send("POST", "/checked", row(5))).body.code).toBe("INSERT_ONLY");
  });

  it("takes it from a controller whose usesCheckWrite answers false, with its guard", async () => {
    checked.length = 0;
    expect((await send("POST", "/scoped", [row(6), row(7)])).body.insertedCount).toBe(2);
    expect(checked).toEqual(["guard"]);
    const before = await readings.count({ filter: {} });
    const refused = await send("POST", "/scoped", [row(8), { ...row(9), channel: "forbidden" }]);
    expect(refused.status).toBe(403);
    expect(await readings.count({ filter: {} })).toBe(before);
    checked.length = 0;
    expect((await send("POST", "/scoped-sensors", { id: 7, name: "x" })).status).toBe(201);
    expect(checked).toEqual(["guard", "check"]);
  });

  it("something else under its name is a 500 that tells the client nothing about it", async () => {
    const message = 'Collection "io_readings" is an ordinary collection — run schema sync';
    const fail = () => Promise.reject(new DbError("SCHEMA_MISMATCH", [{ path: "", message }]));
    const spies = [
      vi.spyOn(readings, "findMany").mockImplementation(fail),
      vi.spyOn(readings, "insertOne").mockImplementation(fail),
    ];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const neutral = "The stored data does not match this data source";
    for (const res of [
      await send("GET", "/readings/query"),
      await send("POST", "/readings", row(1)),
    ]) {
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({
        code: "SCHEMA_MISMATCH",
        message: neutral,
        errors: [{ path: "", code: "SCHEMA_MISMATCH", message: neutral }],
      });
      expect(JSON.stringify(res.body)).not.toMatch(/io_readings|collection|schema sync/i);
    }
    expect(logged.mock.calls.flat().join("\n")).toContain(message);
    for (const spy of [...spies, logged]) spy.mockRestore();
  });

  it("has no row to read by id", async () => {
    expect((await send("GET", "/readings/one/1")).status).toBe(404);
  });
});

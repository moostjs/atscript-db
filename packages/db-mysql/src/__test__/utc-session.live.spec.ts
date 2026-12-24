import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { prepareFixtures } from "./test-utils";
import {
  mysqlReachable,
  mysqlDbUrl,
  recreateMysqlDatabase,
  dropMysqlDatabase,
} from "./live-server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// WHY: the adapter writes and reads UTC text. In a session of another zone a
// time the server fills in is that zone's text, so it reads back shifted.

const DB = "utc_session";
const reachable = await mysqlReachable();

/** A pool whose every new connection starts in `zone`, as on a server with that default zone. */
async function zonedPool(zone: string) {
  const mysql = await import("mysql2/promise");
  const pool = mysql.createPool({ uri: mysqlDbUrl(DB), connectionLimit: 3 });
  (pool as any).on("connection", (conn: any) =>
    conn.query("SET SESSION time_zone = ?", [zone], () => {}),
  );
  return pool;
}

describe.skipIf(!reachable)("[mysql live] a session time zone other than UTC", () => {
  let fx: Record<string, any>;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/utc-session.as");
    const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    const space = new DbSpace(() => new MysqlAdapter(driver), { onClose: () => driver.close() });
    const synced = await new SchemaSync(space).run([fx.UsItem], { force: true });
    expect(synced.entries.flatMap((e: any) => e.errors ?? [])).toEqual([]);
    await space.close();
  });
  afterAll(async () => {
    await dropMysqlDatabase(DB);
  });

  async function openTable(zone: string, options?: { utcSession?: boolean }) {
    const driver = new Mysql2Driver(await zonedPool(zone), options);
    const warn = vi.fn();
    const quiet = () => {};
    const logger = { warn, log: quiet, info: quiet, debug: quiet, error: quiet };
    const space = new DbSpace(() => new MysqlAdapter(driver), {
      logger: logger as never,
      onClose: () => driver.close(),
    });
    const zoneWarnings = () =>
      warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("time zone"));
    return { space, table: space.getTable(fx.UsItem) as any, zoneWarnings };
  }

  const hoursFromNow = (at: number) => Math.round((at - Date.now()) / 3_600_000) + 0;

  /** Inserts a row and says how far (hours) its server-filled time is from now. */
  async function insertedOffset(table: any, id: number): Promise<number> {
    await table.insertOne({ id });
    const { createdAt } = await table.findById(id);
    return hoursFromNow(createdAt);
  }

  it("utcSession: server-filled times are right, nothing is warned", async () => {
    const { space, table, zoneWarnings } = await openTable("-05:00", { utcSession: true });
    try {
      expect(await insertedOffset(table, 1)).toBe(0);
      expect(zoneWarnings()).toEqual([]);
    } finally {
      await space.close();
    }
  });

  it("without it they are shifted, and one warning names the zone and the option", async () => {
    const { space, table, zoneWarnings } = await openTable("-05:00");
    try {
      expect(await insertedOffset(table, 2)).toBe(-5);
      await table.insertMany([{ id: 3 }]);
      expect(zoneWarnings()).toHaveLength(1);
      expect(zoneWarnings()[0]).toContain("(-05:00)");
      expect(zoneWarnings()[0]).toContain("utcSession: true");
    } finally {
      await space.close();
    }
  });

  it("a UTC session is not warned about; a zone that is UTC only in winter is", async () => {
    for (const [zone, count, id] of [
      ["+00:00", 0, 4],
      ["Europe/London", 1, 5],
    ] as const) {
      const { space, table, zoneWarnings } = await openTable(zone);
      try {
        await table.insertOne({ id });
        expect(zoneWarnings(), zone).toHaveLength(count);
      } finally {
        await space.close();
      }
    }
  });

  it("a default of a BIGINT column is the epoch in ms, whatever the zone; a second sync changes nothing", async () => {
    const { space, table } = await openTable("-05:00");
    try {
      await table.insertOne({ id: 7 });
      const { filledEpochAt } = await table.findById(7);
      expect(Math.abs(filledEpochAt - Date.now())).toBeLessThan(60_000);
      const plan = await new SchemaSync(space).plan([fx.UsItem], { force: true });
      expect(plan.entries.find((e) => e.name === "us_items")?.status).toBe("in-sync");
    } finally {
      await space.close();
    }
  });

  it("times stored before utcSession read right after the documented conversion", async () => {
    const at = Date.UTC(2026, 5, 1, 12);
    const before = await openTable("-05:00");
    await before.table.insertOne({ id: 6, writtenAt: at, wallAt: at, plainAt: at });
    await before.space.close();
    const after = await openTable("-05:00", { utcSession: true });
    try {
      // Only a TIMESTAMP column depends on the session: a DATETIME or a number does not.
      expect(await after.table.findById(6)).toMatchObject({
        writtenAt: at + 5 * 3_600_000,
        wallAt: at,
        plainAt: at,
      });
      const filled = await after.table.findById(2);
      expect(hoursFromNow(filled.createdAt)).toBe(0); // filled by the server: right now
      expect(hoursFromNow(filled.filledWallAt)).toBe(-5); // …but a DATETIME stays shifted
      const driver = (after.table.getAdapter() as any).driver as Mysql2Driver;
      await driver.run(
        "UPDATE us_items SET writtenAt = CONVERT_TZ(writtenAt, '+00:00', '-05:00') WHERE id = 6",
      );
      expect((await after.table.findById(6)).writtenAt).toBe(at);
      await driver.run(
        "UPDATE us_items SET filledWallAt = CONVERT_TZ(filledWallAt, '-05:00', '+00:00') WHERE id = 2",
      );
      expect(hoursFromNow((await after.table.findById(2)).filledWallAt)).toBe(0);
      // An unknown zone name gives NULL: the guard keeps the value.
      await driver.run(
        "UPDATE us_items SET writtenAt = CONVERT_TZ(writtenAt, '+00:00', 'No/Zone') WHERE id = 6 AND CONVERT_TZ(writtenAt, '+00:00', 'No/Zone') IS NOT NULL",
      );
      expect((await after.table.findById(6)).writtenAt).toBe(at);
    } finally {
      await after.space.close();
    }
  });
});

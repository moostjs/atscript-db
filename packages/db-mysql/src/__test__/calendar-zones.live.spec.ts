import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated (see live-server.ts), on MySQL and MariaDB: `CONVERT_TZ` of the
// latter ends in 2038, the labels of the two must not differ. Needs the time
// zone tables, which the images of both load.

const DB = "calendar_zones";
const reachable = await mysqlReachable();

let driver: Mysql2Driver;
let table: any;

/** `closedAt` of every row; from 2037-12-31 on a zone keeps the offset it has then. */
const TIMES = [
  "2026-03-29T00:59:00Z",
  "2026-03-29T01:00:00Z",
  "2026-10-25T00:30:00Z",
  "2026-10-25T01:30:00Z",
  "2037-12-31T23:30:00Z",
  "2038-01-19T03:14:08Z",
  "2040-06-01T22:30:00Z",
  "2900-01-01T12:00:00Z",
];

const LABELS: Record<string, string[]> = {
  "Europe/Berlin": [
    "2026-03-29T01:00",
    "2026-03-29T03:00",
    "2026-10-25T02:00", // twice: the hour that the clock change repeats
    "2038-01-01T00:00",
    "2038-01-19T04:00",
    "2040-06-01T23:00",
    "2900-01-01T13:00",
  ],
  "Asia/Kathmandu": [
    "2026-03-29T06:00", // twice: 06:44 and 06:45
    "2026-10-25T06:00",
    "2026-10-25T07:00",
    "2038-01-01T05:00",
    "2038-01-19T08:00",
    "2040-06-02T04:00",
    "2900-01-01T17:00",
  ],
};

describe.skipIf(!reachable)("[mysql live] calendar groups in a time zone", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx = (await import("./fixtures/bucket-tickets.as")) as any;
    driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    const space = new DbSpace(() => new MysqlAdapter(driver));
    expect((await syncSchema(space, [fx.BucketTicket])).status).toBe("synced");
    table = space.getTable(fx.BucketTicket);
    const times = TIMES.map((at) => Date.parse(at));
    await table.insertMany(times.map((at) => ({ status: "x", openedAt: at, closedAt: at })));
  });

  afterAll(async () => {
    await driver?.close();
    await dropMysqlDatabase(DB);
  });

  it.each(Object.keys(LABELS))("%s: before and after 2038", async (tz) => {
    const rows = await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["hour"],
        $select: [
          { $bucket: "hour", $field: "closedAt", $tz: tz, $as: "hour" },
          { $fn: "count", $field: "*", $as: "n" },
        ],
        $sort: { hour: 1 },
      },
    });
    expect(rows.map((r: any) => r.hour)).toEqual(LABELS[tz]);
    expect(rows.reduce((n: number, r: any) => n + r.n, 0)).toBe(TIMES.length);
  });
});

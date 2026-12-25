import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TResolvedBucket } from "@atscript/db";
import { BUCKET_MAX_INSTANT, BUCKET_MIN_INSTANT } from "@uniqu/core";

import { mssqlCalendarBucket } from "../calendar/bucket";
import { mapMssqlQueryError } from "../dialect";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";

// Calendar buckets on SQL Server (calendar/bucket.ts): the Java adapter's
// label expression, IANA zones by their Windows names, the zone probe.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/aggregates.as");
});

const bucket = (unit: TResolvedBucket["unit"], tz = "UTC", weekStartIso = 1) =>
  ({ alias: "b", field: "at", unit, tz, weekStart: "mon", weekStartIso }) as TResolvedBucket;

const SECONDS = 'CAST(FLOOR("at" / 1000) AS BIGINT)';
const UTC = `DATEADD(SECOND, ${SECONDS} % 86400, DATEADD(DAY, ${SECONDS} / 86400, CAST('1970-01-01' AS DATETIME2(3))))`;
const gate = (label: string) =>
  `CASE WHEN "at" >= 86400000 AND "at" < 32503680000000 THEN ${label} END`;

describe("the label expression", () => {
  it("gates the core's instant range", () => {
    expect([BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT]).toEqual([86400000, 32503680000000]);
  });

  it("renders each unit over the UTC instant, without AT TIME ZONE for UTC", () => {
    expect(mssqlCalendarBucket('"at"', bucket("hour"))).toBe(
      gate(`CONCAT(CONVERT(NVARCHAR(13), ${UTC}, 126), N':00')`),
    );
    expect(mssqlCalendarBucket('"at"', bucket("day"))).toBe(
      gate(`CONVERT(NVARCHAR(10), ${UTC}, 23)`),
    );
    expect(mssqlCalendarBucket('"at"', bucket("week"))).toBe(
      gate(
        `CONVERT(NVARCHAR(10), DATE_BUCKET(WEEK, 1, CAST(${UTC} AS DATE), CAST('0001-01-01' AS DATE)), 23)`,
      ),
    );
    for (const unit of ["month", "quarter", "year"] as const) {
      expect(mssqlCalendarBucket('"at"', bucket(unit))).toBe(
        gate(`CONVERT(NVARCHAR(10), DATETRUNC(${unit.toUpperCase()}, ${UTC}), 23)`),
      );
    }
  });

  it("converts to the zone's Windows name", () => {
    expect(mssqlCalendarBucket('"at"', bucket("day", "Europe/Berlin"))).toBe(
      gate(
        `CONVERT(NVARCHAR(10), CAST(${UTC} AT TIME ZONE 'UTC' AT TIME ZONE N'W. Europe Standard Time' AS DATETIME2(3)), 23)`,
      ),
    );
    expect(mssqlCalendarBucket('"at"', bucket("hour", "Asia/Kolkata"))).toContain(
      "AT TIME ZONE N'India Standard Time'",
    );
  });

  it("starts a week on its ISO weekday: 0001-01-01 was a Monday", () => {
    for (const iso of [1, 2, 3, 4, 5, 6, 7]) {
      expect(mssqlCalendarBucket('"at"', bucket("week", "UTC", iso))).toContain(
        `CAST('0001-01-0${iso}' AS DATE)`,
      );
    }
  });

  it("refuses a zone without a Windows name before rendering (501)", () => {
    expect(() => mssqlCalendarBucket('"at"', bucket("day", "Antarctica/Troll"))).toThrowError(
      expect.objectContaining({ code: "BUCKET_TZ_UNAVAILABLE" }),
    );
  });
});

const PROBE = 'SELECT COUNT(*) AS "n" FROM sys.time_zone_info WHERE name = ?';
const byDay = (tz: string) => ({
  filter: {},
  controls: {
    $groupBy: ["d"],
    $select: [
      { $bucket: "day", $field: "at", $tz: tz, $as: "d" },
      { $fn: "count", $field: "*", $as: "n" },
    ],
  },
});

describe("aggregate() with buckets", () => {
  it("probes a zone once per driver; UTC needs none", async () => {
    const { table, driver } = bindTable(fx.AgOrder, { all: [["sys.time_zone_info", [{ n: 1 }]]] });
    await table.aggregate(byDay("UTC") as never);
    expect(driver.calls.map((c) => c.sql)).not.toContain(PROBE);
    await table.aggregate(byDay("Asia/Tokyo") as never);
    await table.aggregate(byDay("Asia/Tokyo") as never);
    const probes = driver.calls.filter((c) => c.sql === PROBE);
    expect(probes).toEqual([
      { via: "pool", method: "get", sql: PROBE, params: ["Tokyo Standard Time"] },
    ]);
    expect(driver.calls.at(-1)!.sql).toBe(
      `SELECT ${mssqlCalendarBucket('"at"', bucket("day", "Asia/Tokyo"))} AS "d", COUNT(*) AS "n" ` +
        `FROM "ag_orders" WHERE 1=1 GROUP BY ${mssqlCalendarBucket('"at"', bucket("day", "Asia/Tokyo"))}`,
    );
  });

  it("probes the zones of both levels, each name once", async () => {
    const { table, driver } = bindTable(fx.AgOrder, { all: [["sys.time_zone_info", [{ n: 1 }]]] });
    await table.aggregate({
      filter: {},
      controls: {
        $from: {
          $groupBy: ["d", "region"],
          $select: [
            "region",
            { $bucket: "day", $field: "at", $tz: "America/Chicago", $as: "d" },
            { $fn: "max", $field: "at", $as: "last" },
          ],
        },
        $groupBy: ["m", "y"],
        $select: [
          { $bucket: "month", $field: "last", $tz: "America/Chicago", $as: "m" },
          { $bucket: "year", $field: "last", $tz: "Europe/Paris", $as: "y" },
          { $fn: "count", $field: "*", $as: "n" },
        ],
      },
    } as never);
    expect(driver.calls.filter((c) => c.sql === PROBE).map((c) => c.params)).toEqual([
      ["Central Standard Time"],
      ["Romance Standard Time"],
    ]);
  });

  it("a zone the server lacks is BUCKET_TZ_UNAVAILABLE, and probed again next time", async () => {
    const { table, driver } = bindTable(fx.AgOrder, { all: [["sys.time_zone_info", [{ n: 0 }]]] });
    const error = await caught(table.aggregate(byDay("Asia/Seoul") as never));
    expect(error.code).toBe("BUCKET_TZ_UNAVAILABLE");
    expect(error.errors).toEqual([
      {
        path: "$select",
        message: 'SQL Server does not know the time zone "Korea Standard Time" (Asia/Seoul)',
      },
    ]);
    await caught(table.aggregate(byDay("Asia/Seoul") as never));
    expect(driver.calls.filter((c) => c.sql === PROBE)).toHaveLength(2);
    expect(driver.calls.every((c) => c.sql === PROBE)).toBe(true);
  });

  it("a zone without a Windows name fails before any statement", async () => {
    const { table, driver } = bindTable(fx.AgOrder);
    const error = await caught(table.aggregate(byDay("Antarctica/Troll") as never));
    expect(error.code).toBe("BUCKET_TZ_UNAVAILABLE");
    expect(error.errors[0]!.message).toBe('SQL Server has no time zone for "Antarctica/Troll"');
    expect(driver.calls).toEqual([]);
  });

  it("an unknown zone is BUCKET_TZ_UNAVAILABLE with $limit: 0 too", async () => {
    const { table } = bindTable(fx.AgOrder, { all: [["sys.time_zone_info", [{ n: 0 }]]] });
    const query = (tz: string) => {
      const q = byDay(tz);
      return { ...q, controls: { ...q.controls, $limit: 0 } };
    };
    expect((await caught(table.aggregate(query("Antarctica/Troll") as never))).code).toBe(
      "BUCKET_TZ_UNAVAILABLE",
    );
    expect((await caught(table.aggregate(query("Asia/Seoul") as never))).code).toBe(
      "BUCKET_TZ_UNAVAILABLE",
    );
  });

  it("maps the server's 9820 to BUCKET_TZ_UNAVAILABLE", () => {
    const error = mapMssqlQueryError(
      serverError(
        9820,
        "The time zone parameter 'Nowhere Standard Time' provided to AT TIME ZONE clause is invalid.",
      ),
      false,
    );
    expect(error).toMatchObject({
      code: "BUCKET_TZ_UNAVAILABLE",
      errors: [
        {
          path: "$select",
          message: 'SQL Server does not know the time zone "Nowhere Standard Time"',
        },
      ],
    });
  });
});

import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { WEEK_STARTS, bucketLabel } from "@uniqu/core";
import type { BucketUnit, WeekStart } from "@uniqu/core";

import { ZONE_PROBE_SQL } from "../calendar/bucket";
import { mapMssqlQueryError } from "../dialect";
import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Calendar buckets against a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): the DST and offset edges of the shared suites
// (as-test 68.x and H.x) through aggregate(), every week start, the instant
// range, the zone probe, buckets in HAVING and in a two-level aggregate.

const DB = "atscript_3a_buckets";

const reachable = await mssqlReachable();

const T = (iso: string) => Date.parse(iso);

/** [zone, unit, ISO week start, instant, label] — the labels the shared suites expect. */
// prettier-ignore
const CASES: Array<[string, BucketUnit, number, string, string]> = [
  ["Europe/Berlin", "day", 1, "2026-03-28T22:59:59Z", "2026-03-28"], ["Europe/Berlin", "day", 1, "2026-03-28T23:00:00Z", "2026-03-29"],
  ["Europe/Berlin", "day", 1, "2026-03-29T21:59:59Z", "2026-03-29"], ["Europe/Berlin", "day", 1, "2026-03-29T22:00:00Z", "2026-03-30"],
  ["Europe/Berlin", "day", 1, "2026-10-24T21:59:59Z", "2026-10-24"], ["Europe/Berlin", "day", 1, "2026-10-24T22:00:00Z", "2026-10-25"],
  ["Europe/Berlin", "day", 1, "2026-10-25T22:59:59Z", "2026-10-25"], ["Europe/Berlin", "day", 1, "2026-10-25T23:00:00Z", "2026-10-26"],
  ["Europe/Berlin", "week", 1, "2026-03-28T23:30:00Z", "2026-03-23"], ["Europe/Berlin", "week", 7, "2026-03-28T23:30:00Z", "2026-03-29"],
  ["UTC", "week", 7, "2026-03-28T23:30:00Z", "2026-03-22"],
  ["Europe/Berlin", "hour", 1, "2026-10-24T23:30:00Z", "2026-10-25T01:00"], ["Europe/Berlin", "hour", 1, "2026-10-25T00:30:00Z", "2026-10-25T02:00"],
  ["Europe/Berlin", "hour", 1, "2026-10-25T01:30:00Z", "2026-10-25T02:00"], ["Europe/Berlin", "hour", 1, "2026-10-25T02:30:00Z", "2026-10-25T03:00"],
  ["Europe/Berlin", "hour", 1, "2026-03-29T00:30:00Z", "2026-03-29T01:00"], ["Europe/Berlin", "hour", 1, "2026-03-29T01:30:00Z", "2026-03-29T03:00"],
  ["America/New_York", "month", 1, "2026-08-31T22:30:00Z", "2026-08-01"], ["America/New_York", "month", 1, "2026-09-01T02:00:00Z", "2026-08-01"],
  ["Europe/Berlin", "month", 1, "2026-08-31T22:30:00Z", "2026-09-01"],
  ["America/New_York", "hour", 1, "2026-11-01T05:30:00Z", "2026-11-01T01:00"], ["America/New_York", "hour", 1, "2026-11-01T06:30:00Z", "2026-11-01T01:00"],
  ["America/New_York", "hour", 1, "2026-11-01T07:30:00Z", "2026-11-01T02:00"],
  ["Europe/Berlin", "month", 1, "2026-12-31T23:30:00Z", "2027-01-01"], ["Europe/Berlin", "quarter", 1, "2026-12-31T23:30:00Z", "2027-01-01"],
  ["Europe/Berlin", "year", 1, "2026-12-31T23:30:00Z", "2027-01-01"],
  ["UTC", "month", 1, "2026-12-31T23:30:00Z", "2026-12-01"], ["UTC", "quarter", 1, "2026-12-31T23:30:00Z", "2026-10-01"],
  ["UTC", "year", 1, "2026-12-31T23:30:00Z", "2026-01-01"],
  ["Asia/Kolkata", "day", 1, "2026-04-30T18:29:59Z", "2026-04-30"], ["Asia/Kolkata", "day", 1, "2026-04-30T18:30:00Z", "2026-05-01"],
  ["Asia/Kolkata", "hour", 1, "2026-06-14T04:29:59Z", "2026-06-14T09:00"], ["Asia/Kolkata", "hour", 1, "2026-06-14T04:30:00Z", "2026-06-14T10:00"],
  ["Asia/Kathmandu", "hour", 1, "2026-06-14T04:14:59Z", "2026-06-14T09:00"], ["Asia/Kathmandu", "hour", 1, "2026-06-14T04:15:00Z", "2026-06-14T10:00"],
  ["Australia/Sydney", "day", 1, "2026-10-03T13:59:59Z", "2026-10-03"], ["Australia/Sydney", "day", 1, "2026-10-03T14:00:00Z", "2026-10-04"],
  ["Australia/Sydney", "day", 1, "2026-10-04T12:59:59Z", "2026-10-04"], ["Australia/Sydney", "day", 1, "2026-10-04T13:00:00Z", "2026-10-05"],
  ["America/Santiago", "day", 1, "2026-09-06T03:59:59Z", "2026-09-05"], ["America/Santiago", "day", 1, "2026-09-06T04:00:00Z", "2026-09-06"],
  ["America/Santiago", "week", 7, "2026-09-06T03:59:59Z", "2026-08-30"], ["America/Santiago", "week", 7, "2026-09-06T04:00:00Z", "2026-09-06"],
  ["America/Santiago", "week", 1, "2026-09-06T04:00:00Z", "2026-08-31"],
  ["America/St_Johns", "hour", 1, "2026-11-01T03:45:00Z", "2026-11-01T01:00"], ["America/St_Johns", "hour", 1, "2026-11-01T04:45:00Z", "2026-11-01T01:00"],
  ["America/St_Johns", "hour", 1, "2026-11-01T05:45:00Z", "2026-11-01T02:00"], ["America/St_Johns", "hour", 1, "2026-03-08T05:15:00Z", "2026-03-08T01:00"],
  ["America/St_Johns", "hour", 1, "2026-03-08T05:45:00Z", "2026-03-08T03:00"],
  ["Pacific/Kiritimati", "day", 1, "2026-06-14T09:59:59Z", "2026-06-14"], ["Pacific/Kiritimati", "day", 1, "2026-06-14T10:00:00Z", "2026-06-15"],
  ["Pacific/Pago_Pago", "day", 1, "2026-06-14T10:59:59Z", "2026-06-13"], ["Pacific/Pago_Pago", "day", 1, "2026-06-14T11:00:00Z", "2026-06-14"],
  ["UTC", "day", 1, "1970-01-02T00:00:00Z", "1970-01-02"], ["America/New_York", "day", 1, "1970-01-02T00:00:00Z", "1970-01-01"],
  ["America/New_York", "hour", 1, "1970-01-02T00:00:00Z", "1970-01-01T19:00"],
];

// Every week start over four days around a weekend, against uniqu's own labels
for (const iso of [1, 2, 3, 4, 5, 6, 7]) {
  for (const day of ["2026-06-01", "2026-06-02", "2026-06-07", "2026-06-08"]) {
    const at = `${day}T12:00:00Z`;
    CASES.push(["UTC", "week", iso, at, bucketLabel(T(at), "week", "UTC", WEEK_STARTS[iso - 1])!]);
  }
}

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const orders = (): any => space.getTable(fx.AgOrder);

describe.skipIf(!reachable)("[mssql live] calendar buckets", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/aggregates.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.AgOrder], { force: true });
    expect(result.status).toBe("synced");
    // one row per case: region = its index
    await orders().insertMany(
      CASES.map(([, , , at], i) => ({ id: i + 1, region: String(i), at: T(at) })),
    );
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("labels every DST, offset and week-start edge like the other adapters", async () => {
    const groups = new Map<string, number[]>();
    CASES.forEach(([tz, unit, iso], i) => {
      const key = `${tz}|${unit}|${iso}`;
      groups.set(key, [...(groups.get(key) ?? []), i]);
    });
    const mismatches: unknown[] = [];
    for (const [key, indexes] of groups) {
      const [tz, unit, iso] = key.split("|") as [string, BucketUnit, string];
      const rows = (await orders().aggregate({
        filter: { region: { $in: indexes.map(String) } },
        controls: {
          $groupBy: ["region", "b"],
          $select: [
            "region",
            {
              $bucket: unit,
              $field: "at",
              $tz: tz,
              ...(unit === "week" && { $weekStart: WEEK_STARTS[Number(iso) - 1] as WeekStart }),
              $as: "b",
            },
          ],
        },
      })) as Array<{ region: string; b: string }>;
      expect(rows).toHaveLength(indexes.length);
      for (const row of rows) {
        const c = CASES[Number(row.region)]!;
        if (row.b !== c[4]) mismatches.push({ case: c, got: row.b });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("labels nothing outside [1970-01-02, 3000-01-01), without an error", async () => {
    const at = [0, 86399999, 86400000, 32503679999999, 32503680000000, 9e18, -5, null];
    await driver.exec(
      `INSERT INTO "ag_orders" ("id", "region", "at") VALUES ${at
        .map((v, i) => `(${1000 + i}, N'gate', ${v === null ? "NULL" : BigInt(v)})`)
        .join(", ")}`,
    );
    try {
      for (const tz of ["UTC", "Europe/Berlin"]) {
        const rows = await orders().aggregate({
          filter: { region: "gate" },
          controls: {
            $groupBy: ["d"],
            $select: [
              { $bucket: "day", $field: "at", $tz: tz, $as: "d" },
              { $fn: "count", $field: "*", $as: "n" },
            ],
            $sort: { d: 1 },
          },
        });
        expect(rows).toEqual([
          { d: null, n: 6 },
          { d: "1970-01-02", n: 1 },
          { d: tz === "UTC" ? "2999-12-31" : "3000-01-01", n: 1 },
        ]);
      }
    } finally {
      await driver.exec(`DELETE FROM "ag_orders" WHERE "region" = N'gate'`);
    }
  });

  it("a bucket in $having, $sort, $count and both levels of a two-level aggregate", async () => {
    const berlinDays = CASES.flatMap(([tz, unit], i) =>
      tz === "Europe/Berlin" && unit === "day" ? [String(i)] : [],
    );
    const byDay = {
      $groupBy: ["d"],
      $select: [
        { $bucket: "day", $field: "at", $tz: "Europe/Berlin", $as: "d" },
        { $fn: "count", $field: "*", $as: "n" },
      ],
    };
    const filter = { region: { $in: berlinDays } };
    const rows = await orders().aggregate({
      filter,
      controls: { ...byDay, $having: { d: { $gte: "2026-10-01" } }, $sort: { d: -1 } },
    });
    expect(rows).toEqual([
      { d: "2026-10-26", n: 1 },
      { d: "2026-10-25", n: 2 },
      { d: "2026-10-24", n: 1 },
    ]);
    expect(
      await orders().aggregate({
        filter,
        controls: { ...byDay, $having: { d: { $gte: "2026-10-01" } }, $count: true },
      }),
    ).toEqual([{ count: 3 }]);
    // a bucket in the inner level, and one in the outer level over an inner timestamp
    expect(
      await orders().aggregate({
        filter,
        controls: {
          $from: byDay,
          $groupBy: [],
          $select: [
            { $fn: "count", $field: "*", $as: "days" },
            { $fn: "max", $field: "n", $as: "most" },
          ],
        },
      }),
    ).toEqual([{ days: 6, most: 2 }]);
    const perMonth = await orders().aggregate({
      filter,
      controls: {
        $from: {
          $groupBy: ["region"],
          $select: ["region", { $fn: "max", $field: "at", $as: "last" }],
        },
        $groupBy: ["m"],
        $select: [
          { $bucket: "month", $field: "last", $tz: "Europe/Berlin", $as: "m" },
          { $fn: "count", $field: "*", $as: "n" },
        ],
        $sort: { m: 1 },
      },
    });
    expect(perMonth).toEqual([
      { m: "2026-03-01", n: 4 },
      { m: "2026-10-01", n: 4 },
    ]);
  });

  it("probes the server's zones: a known name is 1, an unknown one 0; 9820 maps to a 501", async () => {
    expect(await driver.get(ZONE_PROBE_SQL, ["W. Europe Standard Time"])).toEqual({ n: 1 });
    expect(await driver.get(ZONE_PROBE_SQL, ["Nowhere Standard Time"])).toEqual({ n: 0 });
    const error = await driver
      .get(
        `SELECT SYSUTCDATETIME() AT TIME ZONE 'UTC' AT TIME ZONE N'Nowhere Standard Time' AS "w"`,
      )
      .catch((e: unknown) => e);
    expect(mapMssqlQueryError(error, false)).toMatchObject({ code: "BUCKET_TZ_UNAVAILABLE" });
  });

  it("refuses a zone without a Windows name with BUCKET_TZ_UNAVAILABLE, on an empty result too", async () => {
    const error = await caught(
      orders().aggregate({
        filter: { region: "none" },
        controls: {
          $groupBy: ["d"],
          $select: [{ $bucket: "day", $field: "at", $tz: "Antarctica/Troll", $as: "d" }],
        },
      }),
    );
    expect(error.code).toBe("BUCKET_TZ_UNAVAILABLE");
  });
});

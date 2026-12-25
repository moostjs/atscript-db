import { bucketTimeZoneUnavailable } from "@atscript/db";
import type { DbControls, DbError, TResolvedBucket } from "@atscript/db";
import { BUCKET_MAX_INSTANT, BUCKET_MIN_INSTANT } from "@uniqu/core";

import { windowsZoneOf } from "./windows-zones";

/**
 * The Windows name of IANA zone `tz` (`windowsZoneOf`).
 *
 * @throws `BUCKET_TZ_UNAVAILABLE` (501) for a zone the list does not map
 *   (`Antarctica/Troll`) — the Java adapter's message
 */
export function windowsZoneOrThrow(tz: string): string {
  const name = windowsZoneOf(tz);
  if (name === undefined) {
    throw bucketTimeZoneUnavailable(`SQL Server has no time zone for "${tz}"`);
  }
  return name;
}

/** `CONVERT(NVARCHAR(10), <date>, 23)`: `YYYY-MM-DD`. */
const isoDate = (date: string) => `CONVERT(NVARCHAR(10), ${date}, 23)`;

/**
 * The calendar-bucket label over an epoch-milliseconds column (rule 5's
 * BIGINT; `SqlDialect.calendarBucket`), the Java adapter's expression:
 *
 * - the UTC instant is `DATEADD` of whole days, then of the remaining
 *   seconds, from 1970-01-01 (`DATEADD` takes an INT);
 * - its wall time is `AT TIME ZONE 'UTC' AT TIME ZONE N'<Windows name>'`
 *   (none for `UTC`);
 * - `hour` is `YYYY-MM-DDTHH:00` of the wall time, `day` its date,
 *   `week` `DATE_BUCKET(WEEK, 1, …)` from a day `0001-01-0<weekStartIso>`
 *   (0001-01-01 was a Monday, so `@@DATEFIRST` never matters),
 *   `month` / `quarter` / `year` `DATETRUNC`;
 * - NULL outside `[BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT)` (the CASE tests
 *   the range first, so no out-of-range value is converted).
 *
 * Parameter-free (the zone name is an inlined literal), so SELECT, GROUP BY,
 * HAVING, PARTITION BY and the group count render the identical text.
 *
 * @throws `BUCKET_TZ_UNAVAILABLE` for an IANA zone without a Windows name
 *   ({@link windowsZoneOrThrow}), before any statement runs
 */
export function mssqlCalendarBucket(quotedCol: string, b: TResolvedBucket): string {
  const seconds = `CAST(FLOOR(${quotedCol} / 1000) AS BIGINT)`;
  const utc = `DATEADD(SECOND, ${seconds} % 86400, DATEADD(DAY, ${seconds} / 86400, CAST('1970-01-01' AS DATETIME2(3))))`;
  // (`N'…'` as `mssqlStringLiteral` writes it: dialect.ts composes this module, so it is not imported)
  const wall =
    b.tz === "UTC"
      ? utc
      : `CAST(${utc} AT TIME ZONE 'UTC' AT TIME ZONE N'${windowsZoneOrThrow(b.tz).replace(/'/g, "''")}' AS DATETIME2(3))`;
  let label: string;
  switch (b.unit) {
    case "hour": {
      label = `CONCAT(CONVERT(NVARCHAR(13), ${wall}, 126), N':00')`;
      break;
    }
    case "day": {
      label = isoDate(wall);
      break;
    }
    case "week": {
      label = isoDate(
        `DATE_BUCKET(WEEK, 1, CAST(${wall} AS DATE), CAST('0001-01-0${b.weekStartIso}' AS DATE))`,
      );
      break;
    }
    case "month":
    case "quarter":
    case "year": {
      label = isoDate(`DATETRUNC(${b.unit.toUpperCase()}, ${wall})`);
      break;
    }
    default: {
      throw new Error(`Unhandled calendar bucket unit "${String(b.unit satisfies never)}"`);
    }
  }
  return `CASE WHEN ${quotedCol} >= ${BUCKET_MIN_INSTANT} AND ${quotedCol} < ${BUCKET_MAX_INSTANT} THEN ${label} END`;
}

/** Whether the server knows a Windows zone name (one row, column `n`: 0 or 1). */
export const ZONE_PROBE_SQL = `SELECT COUNT(*) AS "n" FROM sys.time_zone_info WHERE name = ?`;

/** The Windows zone names each driver's server knows — positives only, so a fixed server is probed again. */
const knownZones = new WeakMap<object, Set<string>>();

/**
 * The Windows names of the calendar buckets of both levels of an aggregate
 * (`UTC` needs none), each with its IANA zone.
 *
 * @throws `BUCKET_TZ_UNAVAILABLE` for an IANA zone the list does not map
 */
export function bucketZones(controls: DbControls): Map<string, string> {
  const out = new Map<string, string>();
  for (const select of [controls.$select, controls.$from?.$select]) {
    for (const bucket of select?.buckets ?? []) {
      if (bucket.tz !== "UTC") out.set(windowsZoneOrThrow(bucket.tz), bucket.tz);
    }
  }
  return out;
}

/**
 * Checks the zones of an aggregate's buckets against the server before it
 * runs: each Windows name not yet known for `driver` is probed once
 * ({@link ZONE_PROBE_SQL} through `get`). SQL Server raises its own error
 * (9820) only when it converts a row, so without the probe an empty table
 * would answer for a zone the server lacks.
 *
 * @throws `BUCKET_TZ_UNAVAILABLE` (501) for a zone the list or the server lacks
 */
export async function ensureBucketZones(
  controls: DbControls,
  driver: object,
  get: (sql: string, params: unknown[]) => Promise<{ n: unknown } | null>,
): Promise<void> {
  for (const [name, tz] of bucketZones(controls)) {
    let known = knownZones.get(driver);
    if (known?.has(name)) continue;
    const row = await get(ZONE_PROBE_SQL, [name]);
    if (!(Number(row?.n) > 0)) {
      throw bucketTimeZoneUnavailable(`SQL Server does not know the time zone "${name}" (${tz})`);
    }
    if (!known) knownZones.set(driver, (known = new Set()));
    known.add(name);
  }
}

/**
 * The error of SQL Server's 9820 (`AT TIME ZONE` with a name it does not
 * know) — a backstop to {@link ensureBucketZones}: `BUCKET_TZ_UNAVAILABLE`.
 */
export function serverZoneError(message: string): DbError {
  const name = /'([^']*)'/.exec(message)?.[1];
  return bucketTimeZoneUnavailable(
    name === undefined
      ? `SQL Server does not know a time zone of this query: ${message}`
      : `SQL Server does not know the time zone "${name}"`,
  );
}

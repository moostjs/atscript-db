# calendar-buckets (group by hour, day, week, month, quarter, year)

```ts
const weekly = await orders.aggregate({
  filter: { createdAt: { $gte: from, $lt: to } }, // ALWAYS bound the raw timestamp: it can use an index
  controls: {
    $select: [
      {
        $bucket: "week",
        $field: "createdAt",
        $tz: "Europe/Berlin",
        $weekStart: "sun",
        $as: "week",
      },
      { $fn: "count", $field: "*", $as: "n" },
    ],
    $groupBy: ["week"], // the name, required
    $sort: { week: 1 },
  },
});
// [{ week: "2026-03-01", n: 12 }, …]
```

URL: `$select=bucket(createdAt,week,'Europe/Berlin',sun):week,count(*):n&$groupBy=week` (quote the zone; empty slot = default: `bucket(createdAt,week,,sun)`; `$having=week>='2026-03-09'`).

| Key          |                                                                                                                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$bucket`    | `hour`, `day`, `week`, `month`, `quarter`, `year`                                                                                                                                                        |
| `$field`     | a `number.timestamp` (`.created`, `.updated`), also in a nested object (then `$as` is required); not inside lists / `@db.json`, not encrypted / write-only; a dimension when the table has marks         |
| `$tz`        | IANA name, default `UTC`; the browser's `Intl.DateTimeFormat().resolvedOptions().timeZone` as it is (old names such as `Asia/Calcutta` are translated). Offsets (`+02:00`) and unknown names are refused |
| `$weekStart` | `mon` (default) … `sun`, only with `week`                                                                                                                                                                |
| `$as`        | default `week_createdAt`; letters, digits, `_`; no field name                                                                                                                                            |

- Value = text: local date of the period's FIRST day (`2026-03-01`, a week may start in the month or year before); an hour is `2026-03-29T14:00`. Sorts by time as text; compare as text.
- An hour is the hour on the clock: the hour that comes twice in autumn is one group, the skipped one does not exist. Equal intervals → `UTC`.
- No timestamp, or outside 1970-01-02 … 3000: `null`, one group.
- Limits of the filter are moments: give them the zone's offset.
- `$having` on the label works, but only after reading everything: filter the timestamp instead.

| Error                         |                                                                                                                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_QUERY`               | unknown unit, zone, wrong name, not in `$groupBy`, not in a grouped query, field not allowed                                                                                                                                                    |
| `BUCKET_NOT_SUPPORTED`        | adapter without buckets (SQLite with a driver without `registerFunction`)                                                                                                                                                                       |
| `BUCKET_TZ_UNAVAILABLE` (501) | the database does not know the zone: MySQL needs its time zone tables ([adapters-mysql.md](adapters-mysql.md)); SQL Server has no Windows zone for some names (`Antarctica/Troll`) ([adapters-mssql.md](adapters-mssql.md)). Never a silent UTC |

`/meta`: `bucketUnits`, `fields[p].bucketable`.

## Fill the gaps

```ts
import { bucketSeries, nextBucketLabel, bucketStartInstant } from "@atscript/db-client"; // browser and server

const n = new Map(weekly.map((r) => [r.week, r.n]));
bucketSeries("2026-03-01", "2026-03-29", "week", { tz: "Europe/Berlin", weekStart: "sun" }).map(
  (week) => ({ week, n: n.get(week) ?? 0 }),
);
```

- Pass the SAME unit, `tz` and `weekStart` as the query. More than `maxLength` (100,000) periods → `RangeError`.
- Never `new Date(label)` (midnight UTC): `bucketStartInstant(label, tz)`.

Own query gate: `bucketSourceVerdict()`. Adapters → [creating-adapters.md](creating-adapters.md). Docs: https://db.atscript.dev/api/bucket-reference

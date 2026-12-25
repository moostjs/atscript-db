---
description: "Group rows by hour, day, week, month, quarter or year in a time zone, and fill the gaps for a chart."
---

# Group by Day, Week or Month

How many orders came in each week? Here the database turns the timestamp of each order into the first day of its week, in the time zone of your users, and [groups](/api/aggregation) by it:

```ts
const from = Date.parse("2026-03-01T00:00:00+01:00");
const to = Date.parse("2026-04-06T00:00:00+02:00");

const weekly = await orders.aggregate({
  filter: { createdAt: { $gte: from, $lt: to } },
  controls: {
    $groupBy: ["week"],
    $select: [
      { $bucket: "week", $field: "createdAt", $tz: "Europe/Berlin", $as: "week" },
      { $fn: "count", $field: "*", $as: "orders" },
    ],
    $sort: { week: 1 },
  },
});
// [
//   { week: "2026-03-02", orders: 3 },
//   { week: "2026-03-09", orders: 2 },
//   { week: "2026-03-30", orders: 1 },
// ]
```

The period is an entry of `$select`. Its name must stand in `$groupBy`.

| Key          | Values                                                                   | Without it                       |
| ------------ | ------------------------------------------------------------------------ | -------------------------------- |
| `$bucket`    | `"hour"`, `"day"`, `"week"`, `"month"`, `"quarter"`, `"year"`            | required                         |
| `$field`     | a [timestamp field](/api/bucket-reference#fields)                        | required                         |
| `$tz`        | a time zone such as `"Europe/Berlin"`                                    | `"UTC"`                          |
| `$weekStart` | the first day of a week: `"mon"`, `"tue"`, … `"sun"`; only with `"week"` | `"mon"`                          |
| `$as`        | the name in the result                                                   | unit and field: `week_createdAt` |

You can group by several periods, or by a period and other fields: `$groupBy: ["month", "status"]`. It works on every database, and [in a URL](/http/aggregates).

## What the result says

A period is always named by the **date of its first day**, as text. Only an hour has the time too. An order of Sunday, 29 March 2026, 14:00 in Berlin is in these periods:

| `$bucket`   | Value                                                  |
| ----------- | ------------------------------------------------------ |
| `"hour"`    | `2026-03-29T14:00`                                     |
| `"day"`     | `2026-03-29`                                           |
| `"week"`    | `2026-03-23`, or `2026-03-29` with `$weekStart: "sun"` |
| `"month"`   | `2026-03-01`                                           |
| `"quarter"` | `2026-01-01`                                           |
| `"year"`    | `2026-01-01`                                           |

- The date is the one in the time zone you gave: 23:30 in UTC may be the next day in Berlin. Summer time is taken into account.
- As text the values sort by time, and you can compare them: `$having: { week: { $gte: "2026-03-09" } }`.
- The first week of a year can start in December: 1 January 2027 is in the week `2026-12-28`.
- Rows without a timestamp make one group with the value `null`.

What happens in the night when the clock changes is in [Calendar Bucket Rules](/api/bucket-reference#clock-changes).

## Filter by the timestamp

Limit the time with a `filter` on the field itself, as in the example above. The database can use an index for it. A condition on the period in `$having` gives the same result, but only after all rows of the table have been read and grouped.

The limits are moments, so give them the offset of the zone, as in `2026-03-01T00:00:00+01:00`. `Date.parse("2026-03-01")` is midnight in UTC, and that is one o'clock in Berlin.

## Fill the gaps {#filling-gaps}

A week without orders has no rows, so it is not in the result. For a chart you want it with a zero. `bucketSeries()` gives all periods between two others:

```ts
import { bucketSeries } from "@atscript/db-client";

const counts = new Map(weekly.map((row) => [row.week, row.orders]));
const chart = bucketSeries("2026-03-02", "2026-03-30", "week", { tz: "Europe/Berlin" }).map(
  (week) => ({ week, orders: counts.get(week) ?? 0 }),
);
// [
//   { week: "2026-03-02", orders: 3 },
//   { week: "2026-03-09", orders: 2 },
//   { week: "2026-03-16", orders: 0 },
//   { week: "2026-03-23", orders: 0 },
//   { week: "2026-03-30", orders: 1 },
// ]
```

Give it the same unit, `tz` and `weekStart` as the query. There are three helpers. They come from `@atscript/db-client`, and work in the browser and on the server:

| Helper                                                          | Gives                                                                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `bucketSeries(first, last, unit, { tz, weekStart, maxLength })` | all periods from the one that contains `first` to the one that contains `last`; more than `maxLength` (100,000) is a `RangeError` |
| `nextBucketLabel(label, unit, { tz, weekStart })`               | the period after this one                                                                                                         |
| `bucketStartInstant(label, tz)`                                 | the moment a period starts, in milliseconds, for a time axis                                                                      |

::: warning Do not read a period with `new Date()`
`new Date("2026-03-30")` is midnight in UTC, not in the zone of your query. Use `bucketStartInstant("2026-03-30", "Europe/Berlin")`.
:::

## Next steps

- [Calendar Bucket Rules](/api/bucket-reference): hours, time zones, fields and errors
- [Totals per Group](/api/aggregation)

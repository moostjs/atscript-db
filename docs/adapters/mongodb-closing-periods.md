---
description: "Keep the counts of today in a normal table and move finished days into a MongoDB time series, without losing or doubling a row."
---

# Move Finished Days into a Time Series

The page counts of today still change, those of last month do not. So keep the current rows in a normal table, and move each finished day into a [time series](./mongodb-time-series). Two separate jobs do that: one **closes** a day by copying it, the other **removes** the rows from the normal table later.

```atscript
// src/counts.as
@db.table 'page_counts'
export interface PageCount {
    @meta.id
    @db.default.increment
    id: number

    day: number.timestamp

    siteId: number.int

    page: string

    views: number.int
}

@db.table 'page_count_days'
@db.mongo.timeseries 'day'
export interface PageCountDay {
    day: mongo.timeseries.time

    @db.mongo.timeseries.key
    siteId: number.int

    page: string

    views: number.int

    run: string
}

@db.table 'closed_days'
export interface ClosedDay {
    @meta.id
    day: number.timestamp

    run: string
}
```

A time series has no unique index, so a job that runs twice could copy a day twice. That is what `run` is for: each try writes its rows with an id of its own, and `closed_days` says **which try counts**.

::: warning Close a day only when nothing writes to it any more
A row that arrives while the day is closed, or later, is deleted without being copied.
:::

## Close a day {#close}

```ts
// src/close-day.ts
import { db } from "./db.js";
import { ClosedDay, PageCount, PageCountDay } from "./counts.as.js";

const pages = db.getTable(PageCount);
const days = db.getTable(PageCountDay);
const closed = db.getTable(ClosedDay);

const rowCount = { $fn: "count", $field: "*", $as: "rows" } as const;
const viewSum = { $fn: "sum", $field: "views", $as: "views" } as const;

export async function closeDay(day: number) {
  if (await closed.findOne({ filter: { day } })) return;
  const run = crypto.randomUUID();
  const live = await pages.findMany({ filter: { day }, controls: { $sort: { siteId: 1 } } });
  const rows = live.map(({ siteId, page, views }) => ({ day, siteId, page, views, run }));
  for (let i = 0; i < rows.length; i += 5000) await days.insertMany(rows.slice(i, i + 5000));

  const [from] = await pages.aggregate({
    filter: { day },
    controls: { $groupBy: [], $select: [rowCount, viewSum] },
  });
  const [to] = await days.aggregate({
    filter: { day, run },
    controls: { $groupBy: [], $select: [rowCount, viewSum] },
  });
  if (from.rows !== to.rows || from.views !== to.views) throw new Error("Copy incomplete");

  await closed.insertOne({ day, run }, { onConflict: "ignore" });
}
```

1. Copy the rows with a new `run`. They are sorted by the key, because MongoDB stores the rows of one key together.
2. Compare the number of rows and the sum with the normal table.
3. Write the day into `closed_days`. If another try was faster, its rows count: the primary key allows only one. So run [schema sync](/sync/) before the first job.

The function loads the whole day into memory. Copy a large day in groups of sites, one after the other, with the same `run`.

## Remove the rows {#remove}

```ts
export async function removeLiveRows(day: number) {
  const mark = await closed.findOne({ filter: { day } });
  if (!mark) return;
  await days.deleteMany({ day, run: { $ne: mark.run } });
  await pages.deleteMany({ day });
}
```

It deletes what failed tries have left in the series, and then the copied rows. Both jobs can stop at any point, run again, and run at the same time. Repeat this one for the last days, to clean up after a late try.

## Read a period {#read}

Take the closed days from the series, with the `run` that counts, and all others from the normal table. If a day was closed while you were reading, start again:

```ts
export async function viewsBetween(from: number, to: number): Promise<number> {
  const day = { $gte: from, $lt: to };
  const marks = await closed.findMany({ filter: { day } });

  const [stored] = await days.aggregate({
    filter: { day, run: { $in: marks.map((mark) => mark.run) } },
    controls: { $groupBy: [], $select: [viewSum] },
  });
  const [live] = await pages.aggregate({
    filter: { day: { ...day, $nin: marks.map((mark) => mark.day) } },
    controls: { $groupBy: [], $select: [viewSum] },
  });

  if ((await closed.count({ filter: { day } })) !== marks.length) return viewsBetween(from, to);
  return (stored.views ?? 0) + (live.views ?? 0);
}
```

The filter by `run` makes the read somewhat slower. In return, no failed try can ever change the numbers of a closed day.

## Store a day as midnight UTC {#calendar-days}

`Date.UTC(2026, 0, 31)` is the day January 31. Group such rows by the field itself, `$groupBy: ["day"]`, which is faster than a [calendar period](/api/calendar-buckets). If you do use periods, use them in UTC: in a time zone west of it, the row would belong to the day before.

## Next steps

- [MongoDB Time Series](./mongodb-time-series)
- [Skip or Update Existing Rows](/api/upsert): what `onConflict` does

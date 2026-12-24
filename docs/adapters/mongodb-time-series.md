---
outline: deep
---

# MongoDB Time Series

`@db.mongo.timeseries` stores a table as a MongoDB [time series collection](https://www.mongodb.com/docs/manual/core/timeseries-collections/): many rows per key over time, written once. Sensor readings, page counts per day and price history fit it.

```atscript
@db.table 'readings'
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 90, 'day'
export interface Reading {
    at: mongo.timeseries.time

    @db.mongo.timeseries.key
    sensorId: number.int

    channel: string
    value: number
}
```

It needs MongoDB 7.0 or later. On every other database the same model is an ordinary table with the same rules for writing; add `@db.index.plain` to the fields it is read by.

## When to use it {#when}

Use it when all of these hold:

- a row never changes after it is written;
- rows are read by key and time: one sensor over a month, all sites on a day;
- a key gets about 100 rows a month or more.

Keep an ordinary table when rows still change, when a row must be found by an id, or when each key has only a few rows. Small series take more space than an ordinary collection.

## The model {#model}

| Annotation                                 | Where                       | Meaning                                                                                                                                     |
| ------------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.mongo.timeseries step?`               | Interface, with `@db.table` | The table is a time series. `step` is the usual distance between two rows of one key: `'second'` (default), `'minute'`, `'hour'` or `'day'` |
| `@db.mongo.timeseries.expireAfter n, unit` | Interface                   | MongoDB deletes a row this long after its time. `unit` is `'second'`, `'minute'`, `'hour'` or `'day'`; at most 50 years                     |
| `mongo.timeseries.time` (type)             | One top-level field         | The time of the row                                                                                                                         |
| `@db.mongo.timeseries.key`                 | At most one top-level field | What the rows are read by: a scalar or an object                                                                                            |

`step` sets MongoDB's `granularity`; its own names `'seconds'`, `'minutes'` and `'hours'` are accepted too, and both `'hour'` and `'day'` mean `hours`.

The time is **epoch milliseconds** in your code, in filters and over HTTP, like every `number.timestamp`. Only the stored value is a date. A value that is no whole millisecond, or lies outside ±8.64e15 (the range of a JavaScript date), is refused with `INVALID_QUERY`, in a filter and in a row.

`mongo.timeseries.time` is a `number.timestamp` that carries the mark `@db.mongo.timeseries.time`; you can also write the mark yourself on a `number.timestamp` field. A field declared by reference (`at: Reading.at`) inherits it, and it counts only in a table that is a time series itself.

### Choosing the key {#key}

MongoDB stores the rows of one key together, so the key decides the size of the collection. Pick what you read by and what has many rows: the site, not the site and the page. For daily page counts, a row took about 5 bytes with the site as the key and about 67 bytes with the site and the page as the key.

The compiler warns when the key, or a field of an object key, looks unique per row (`string.uuid`, `mongo.objectId`, a generated default). A reference to another table's id (`sensorId: Sensor.id`) is fine.

### What the compiler refuses {#compile-errors}

- a time field that is missing, optional, declared twice or not a `number.timestamp`; a key that is optional, an array or declared twice;
- `@meta.id` and `@db.mongo.collection`: the rows have no primary key, so there is also no foreign key that points at the table;
- `@db.index.unique`, `@db.index.fulltext`, `@db.index.geo`, vector and Atlas Search indexes, `@db.column.version`;
- `@db.encrypted` on the time or the key, and a foreign key on the time;
- `@db.mongo.capped` on the same interface;
- `@db.rel.onDelete` / `@db.rel.onUpdate` with `cascade`, `setNull` or `setDefault` on a field of the table.

## Insert, read, delete {#contract}

Rows are inserted, read and deleted by filter. Any other write throws `DbError("INSERT_ONLY")` (HTTP 400), on every database, before anything is written.

| Works                                                                                      | `INSERT_ONLY`                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `insertOne`, `insertMany`                                                                  | `updateOne`, `updateMany`, `bulkUpdate`, `replaceOne`, `replaceMany`, `bulkReplace`, `touchMany` |
| `deleteMany(filter)`                                                                       | `deleteOne`: a row has no id                                                                     |
| find, count, [aggregates, calendar buckets](/api/aggregation), `$with`, relational filters | inserts with `onConflict: "ignore"`, `returning` or `check`                                      |
| views over the table                                                                       | a nested write that touches its rows, and any write inside `withTransaction`                     |
|                                                                                            | `deleteMany` with `limit` (code `INVALID_QUERY`)                                                 |

Rows are read without MongoDB's `_id`, so the rows of one series can be inserted into another as they are.

`sum` and `avg` of the time are refused with `INVALID_QUERY`; use `min`, `max`, `first`, `last` or a calendar bucket. When every row sits on midnight UTC, group by the time field itself (`$groupBy: ["day"]`): a daily bucket gives the same groups, slower.

`insertMany` runs outside a transaction and is **not atomic**: when it fails, some rows may be stored. Delete the window you were writing and insert it again.

Without a primary key, sorting adds no last sort column. To page through rows, sort by fields that are unique together within your filter, for example the time and the channel.

### Over HTTP {#http}

An [`AsDbController`](/http/crud) over the table serves the reads and `POST`. `/meta` lists `insert` and no `one`, `update`, `replace` or `remove`; `PATCH`, `PUT` and `DELETE` answer 400 with the code `INSERT_ONLY`. To let a client delete a window of rows, add your own route that calls `deleteMany`.

A controller that overrides [`checkWrite`](/http/customization#checkwrite) cannot insert into a time series: the check reads the written rows back by their primary key. Check the submitted rows in `guardWrite` instead. A base class that overrides `checkWrite` for every table can leave it out for a series with [`usesCheckWrite`](/http/customization#usescheckwrite).

The guard of a series runs before the insert and **outside any transaction**: what the guard itself writes to other tables stays when the insert fails.

## The collection {#collection}

[Schema sync](/sync/) creates the collection with its options. In a process that never ran sync, the first write creates it. If an ordinary collection, or a series over another time or key, already has the name, reads and writes fail with `DbError("SCHEMA_MISMATCH")`, which tells you to run schema sync. A missing collection reads as empty. A process looks only until it has found the series: stop it before you drop the collection by hand. The database user needs the right to list collections.

Schema sync looks at the collection of a series on every run, also when the model has not changed: a missing one is created, a recreate that stopped is finished, an expiry that differs is set, and for another collection the error says what to do.

Schema sync changes a series like this:

| Change                                                                                                                             | How                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `expireAfter`, a coarser step                                                                                                      | In place                                                                 |
| A new field without a default                                                                                                      | Nothing to do; declare it optional, as old rows never get a value        |
| A finer step, another time or key, an ordinary table that becomes a series, a renamed or removed field, a new field with a default | Needs a new collection: an error, unless the table has `@db.sync.method` |
| Renaming the table, a series that becomes an ordinary table                                                                        | Always an error. Declare a new table and copy the rows                   |
| A time or a key that some stored row does not have                                                                                 | Always an error. See below                                               |

The time and the key must have a value in every stored row, not `null`, and so must the required fields of an object key. If the time or the key only has a new name, declare it with `@db.column.renamed` in the sync that adds the new name: then the rows keep their values. The annotation renames a field of the row, not a field inside an object.

A shorter or a new `expireAfter` makes MongoDB delete the rows that are too old, starting within a minute. The plan and the run warn with the number of days, and [safe mode](/sync/#safe-mode) leaves the change out.

With `@db.sync.method 'recreate'` the rows are copied on the server into `<name>__recreate`, then into the new collection. The old one is dropped only when the first copy is complete, so a failed copy changes nothing. Both copies need free disk space. With `@db.sync.method 'drop'` a changed option starts an empty collection. Safe mode refuses a copy when the same sync also changes an option that it leaves out.

::: danger Stop the application first
Stop all processes that use the table before such a sync, and start them again after it. While the rows are copied back, a read finds an empty table and reports no error. A row that is inserted while the rows are copied can be lost although the insert succeeded, or leave the rows split between the table and `<name>__recreate`.
:::

#### A run that was interrupted {#interrupted-recreate}

If only the application was stopped, wait until the server has ended the copy: it goes on without the application. Then run schema sync again, with the same model: an older one does not undo what the copy changed in the rows, and is refused when the rows have its time or key under a new name. If only `<name>__recreate` is left, the run finishes the work, and the plan lists it. The expiry is then set like a new one: with a warning, and not in safe mode. If both collections exist, the plan and the run report an error and change nothing, because only you can tell whether rows were written in between:

| The error says                            | What to do                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<name>` has every row of the copy        | Drop `<name>__recreate` and run sync again. The table is either still the old one, which is then copied again, or already complete                                                                |
| `<name>` is an ordinary collection        | A write created it during the recreate, and the copy holds the rows of the series. Move the rows of `<name>` elsewhere, drop `<name>`, run sync again, then insert those rows                     |
| Some rows of the copy are not in `<name>` | Rows were written during the recreate, or were deleted from the table or expired since. Copy those that still belong there into `<name>` by hand, then drop `<name>__recreate` and run sync again |

The index that MongoDB creates on the key and the time stays as it is.

## Recipe: closing a period {#closing-a-period}

Counts of today still change; those of last month do not. Keep the live rows in an ordinary table and move each finished day into the series. Two separate jobs do it: one closes a day, the other removes its live rows.

```atscript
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

Every closing run writes its rows under an id of its own, `run`, and `closed_days` names the one run whose rows count. A run never touches the rows of another one, so nothing it does late can damage a day that is closed.

Close a day only when nothing writes to it any more: a row that is written while or after the day is closed is deleted without being copied.

**Close a day:**

1. If the day is in `closed_days`, there is nothing to do.
2. Insert its live rows with a new `run`, sorted by the key, in batches of about 5,000: MongoDB stores neighbouring rows of one key together, so it writes less.
3. Compare the number of rows and the totals of this run with the live table. On a difference, throw.
4. Insert the day and the run into `closed_days`. If another run was faster, its rows count. Only one can win because the key is unique, and it is after [schema sync](/sync/) has run.

**Remove the live rows**, in a job of its own, for days that are closed:

1. Delete the rows of all other runs of the day from the series.
2. Delete the live rows of the day.

```typescript
// pages: the live table, days: the series, closed: closed_days
async function closeDay(day: number) {
  if (await closed.findOne({ filter: { day } })) return;
  const run = crypto.randomUUID();
  const live = await pages.findMany({ filter: { day }, controls: { $sort: { siteId: 1 } } });
  // Only the fields of the series: a live row also has its id
  const rows = live.map(({ day, siteId, page, views }) => ({ day, siteId, page, views, run }));
  for (let i = 0; i < rows.length; i += 5000) await days.insertMany(rows.slice(i, i + 5000));

  const [from] = await pages.aggregate({
    filter: { day },
    controls: {
      $groupBy: [],
      $select: [
        { $fn: "count", $field: "*", $as: "rows" },
        { $fn: "sum", $field: "views", $as: "views" },
      ],
    },
  });
  const [to] = await days.aggregate({
    filter: { day, run },
    controls: {
      $groupBy: [],
      $select: [
        { $fn: "count", $field: "*", $as: "rows" },
        { $fn: "sum", $field: "views", $as: "views" },
      ],
    },
  });
  if (from.rows !== to.rows || from.views !== to.views) throw new Error("Copy incomplete");
  await closed.insertOne({ day, run }, { onConflict: "ignore" });
}

async function removeLiveRows(day: number) {
  const mark = await closed.findOne({ filter: { day } });
  if (!mark) return;
  await days.deleteMany({ day, run: { $ne: mark.run } });
  await pages.deleteMany({ day });
}
```

Both jobs can stop at any step, be repeated, and overlap with another run of either kind. A closing run that stopped, or that was late, leaves rows nobody reads; the next `removeLiveRows` for that day deletes them, so let it run again for the days closed lately.

`closeDay` loads the whole day into memory. Read a large day in groups of keys, one after another, under the same `run`.

**Read a period** like this: read `closed_days`, take the closed days from the series by their `run` and all other days from the live table, then look at `closed_days` again and start over if a day was closed meanwhile. The filter by `run` makes a read of closed days two to three times slower than one without it (30 days of one key: 11 ms instead of 4 ms); in return, no closing run can ever damage a day that is closed.

```typescript
async function viewsBetween(from: number, to: number): Promise<number> {
  const day = { $gte: from, $lt: to };
  const marks = await closed.findMany({ filter: { day }, controls: {} });
  const [stored] = await days.aggregate({
    filter: { day, run: { $in: marks.map((mark) => mark.run) } },
    controls: { $groupBy: [], $select: [{ $fn: "sum", $field: "views", $as: "views" }] },
  });
  const [live] = await pages.aggregate({
    filter: { day: { ...day, $nin: marks.map((mark) => mark.day) } },
    controls: { $groupBy: [], $select: [{ $fn: "sum", $field: "views", $as: "views" }] },
  });
  const closedNow = await closed.count({ filter: { day }, controls: {} });
  if (closedNow !== marks.length) return viewsBetween(from, to);
  return (stored.views ?? 0) + (live.views ?? 0);
}
```

### Calendar days {#calendar-days}

Store a day as midnight UTC of its date, and read [calendar buckets](/api/calendar-buckets) in UTC. A bucket in a time zone west of UTC would put the row on the day before.

## Next Steps

- [MongoDB adapter](./mongodb)
- [Aggregation](/api/aggregation)
- [What gets synced](/sync/what-gets-synced)

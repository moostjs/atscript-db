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

`sum` and `avg` of the time are refused with `INVALID_QUERY`; use `min`, `max`, `first`, `last` or a calendar bucket.

`insertMany` runs outside a transaction and is **not atomic**: when it fails, some rows may be stored. Delete the window you were writing and insert it again.

Without a primary key, sorting adds no last sort column. To page through rows, sort by fields that are unique together within your filter, for example the time and the channel.

### Over HTTP {#http}

An [`AsDbController`](/http/crud) over the table serves the reads and `POST`. `/meta` lists `insert` and no `one`, `update`, `replace` or `remove`; `PATCH`, `PUT` and `DELETE` answer 400 with the code `INSERT_ONLY`. To let a client delete a window of rows, add your own route that calls `deleteMany`.

A controller that overrides [`checkWrite`](/http/customization#checkwrite) cannot insert into a time series: the check reads the written rows back by their primary key. Check the submitted rows in `guardWrite` instead. A base class that overrides `checkWrite` for every table can leave it out for a series with [`usesCheckWrite`](/http/customization#usescheckwrite).

The guard of a series runs before the insert and **outside any transaction**: what the guard itself writes to other tables stays when the insert fails.

## The collection {#collection}

[Schema sync](/sync/) creates the collection with its options. In a process that never ran sync, the first write creates it. If an ordinary collection, or a series over another time or key, already has the name, the write fails and tells you to run schema sync.

Schema sync changes a series like this:

| Change                                                                                                                             | How                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `expireAfter`, a coarser step                                                                                                      | In place                                                                 |
| A new field without a default                                                                                                      | Nothing to do                                                            |
| A finer step, another time or key, an ordinary table that becomes a series, a renamed or removed field, a new field with a default | Needs a new collection: an error, unless the table has `@db.sync.method` |
| Renaming the table, a series that becomes an ordinary table                                                                        | Always an error. Declare a new table and copy the rows                   |

With `@db.sync.method 'recreate'` the rows are copied on the server into `<name>__recreate`, then into the new collection. The old one is dropped only when the first copy is complete, so a failed copy changes nothing. Both copies need free disk space. With `@db.sync.method 'drop'` a changed option starts an empty collection.

::: danger Stop the application first
Stop all processes that use the table before such a sync, and start them again after it. While the rows are copied back, a read finds an empty table and reports no error. A row that is inserted while the rows are copied can be lost although the insert succeeded, or leave the rows split between the table and `<name>__recreate`.
:::

#### A run that was interrupted {#interrupted-recreate}

Run schema sync again, with the same model: do not go back to an older one before it has finished, as sync then has nothing to do and the table stays empty while its rows are in the copy. If only `<name>__recreate` is left, the run finishes the work. If both collections exist, the plan and the run report an error and change nothing, because only you can tell whether rows were written in between:

| The error says                            | What to do                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<name>` has every row of the copy        | Drop `<name>__recreate` and run sync again. The table is either still the old one, which is then copied again, or already complete                                                                |
| Some rows of the copy are not in `<name>` | Rows were written during the recreate, or were deleted from the table or expired since. Copy those that still belong there into `<name>` by hand, then drop `<name>__recreate` and run sync again |

The index that MongoDB creates on the key and the time stays as it is.

## Recipe: closing a period {#closing-a-period}

Counts of today still change; those of last month do not. Keep the live rows in an ordinary table and move each finished day into the series.

```atscript
@db.table 'page_count_days'
@db.mongo.timeseries 'day'
export interface PageCountDay {
    day: mongo.timeseries.time

    @db.mongo.timeseries.key
    siteId: number.int

    page: string
    views: number.int
}

@db.table 'closed_days'
export interface ClosedDay {
    @meta.id
    day: number.timestamp
}
```

1. Delete the day, then insert its rows in batches:

   ```typescript
   await days.deleteMany({ day });
   for (const batch of batches) await days.insertMany(batch);
   ```

2. Compare the number of rows and the totals with the live table. This also finds a batch that was inserted twice. On a difference, throw and start again at step 1.
3. Insert the day into `closed_days`.
4. Read closed days from the series and all others from the live table.
5. Remove the live rows only after step 3.

A failed run is simply repeated.

::: warning Only one run at a time
Nothing in the collection is unique, so two runs at the same moment store every row twice without an error. Hold a job lock while you close a period.
:::

### Calendar days {#calendar-days}

Store a day as midnight UTC of its date, and read [calendar buckets](/api/calendar-buckets) in UTC. A bucket in a time zone west of UTC would put the row on the day before.

## Next Steps

- [MongoDB adapter](./mongodb)
- [Aggregation](/api/aggregation)
- [What gets synced](/sync/what-gets-synced)

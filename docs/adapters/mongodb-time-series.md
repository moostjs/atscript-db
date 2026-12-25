---
description: "Store many rows over time that never change, such as sensor readings, in a MongoDB time series: the model, what you can do with the rows, sync."
---

# MongoDB Time Series

Some tables get new rows all the time, and no row ever changes: sensor readings, page counts per day, prices. MongoDB stores such rows in a [time series collection](https://www.mongodb.com/docs/manual/core/timeseries-collections/), which takes much less space:

```atscript
// src/reading.as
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

```ts
await readings.insertOne({ at: Date.now(), sensorId: 7, channel: "temp", value: 21.5 });

await readings.findMany({
  filter: { sensorId: 7, at: { $gte: Date.now() - 86_400_000 } },
  controls: { $sort: { at: 1 } },
});
```

It needs MongoDB 7.0 or newer and [`MongoPlugin()`](./mongodb). On every other database the same model is a normal table with the same rules. Give its key an `@db.index.plain` there.

## When to use it {#when}

Take a time series when all of this is true:

- A row never changes after it is written.
- You read by key and time: one sensor over a month, or all sensors on one day.
- A key gets about 100 rows a month or more. With fewer, it takes **more** space than a normal table.

## The model {#model}

| Annotation                                 | Where                        | Meaning                                                                                                  |
| ------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `@db.mongo.timeseries step`                | interface with `@db.table`   | The usual time between two rows of one key: `'second'` (default), `'minute'`, `'hour'` or `'day'`        |
| `@db.mongo.timeseries.expireAfter n, unit` | interface                    | MongoDB deletes a row when it is so old. The same units, at most 50 years. Other databases keep the rows |
| `mongo.timeseries.time`                    | one field at the top         | The time of the row, in **milliseconds** like every timestamp                                            |
| `@db.mongo.timeseries.key`                 | at most one field at the top | What you read the rows by. One value or an object                                                        |

The time must be a whole number of milliseconds. Instead of the type, you can write `@db.mongo.timeseries.time` at a `number.timestamp`.

### Choose the key {#key}

MongoDB stores the rows of one key together. So the key should be what you read by **and** have many rows: the sensor, not the sensor and the channel together. If almost every row has a key of its own, a time series is a waste of space. The compiler warns when a key looks unique, such as a UUID.

### Not possible in a time series {#compile-errors}

The compiler refuses:

- a primary key, and so also `@db.mongo.collection` and foreign keys that point to this table;
- a time or a key that is optional, a key that is a list, two times or two keys;
- unique, text, geo, vector and Atlas indexes, and `@db.column.version`;
- `@db.encrypted` at the time or the key, and a foreign key at the time;
- `@db.mongo.capped`;
- the delete and update rules `'cascade'`, `'setNull'` and `'setDefault'` at a foreign key of the table.

## What you can do with the rows {#contract}

Rows are inserted, read, and deleted by a filter. Everything else throws `INSERT_ONLY`, on every database, before anything is written:

| Works                                                                                                                           | `INSERT_ONLY`                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `insertOne`, `insertMany`                                                                                                       | every update and replace, `touchMany`                                                                                |
| `deleteMany(filter)`                                                                                                            | `deleteOne`, because a row has no id                                                                                 |
| `findMany`, `count`, [totals](/api/aggregation), [`$with`](/relations/loading), [filters by related rows](/api/related-filters) | an insert with `onConflict: "ignore"`, `returning` or `check`                                                        |
| [views](/views/) over the table                                                                                                 | every write inside `withTransaction`, and writing the rows together with a [related row](/relations/deep-operations) |

`deleteMany` with a `limit` is an `INVALID_QUERY`.

- **`insertMany` is not all or nothing.** When it fails, some rows can be stored. Delete the time range that you were writing, and insert it again.
- **Rows can be double.** Nothing stops you from inserting the same row twice.
- To page through the rows, sort by fields that are unique together, for example the time and the channel.
- For the time, use `min`, `max`, `first`, `last` or a [calendar period](/api/calendar-buckets). `sum` and `avg` are refused.

### Over HTTP {#http}

A [controller](/http/setup) for the table has the reads and `POST`. `PUT`, `PATCH` and `DELETE` are a `400` with `INSERT_ONLY`. To let clients delete a time range, write a route of your own that calls `deleteMany`.

Check the rows in [`guardWrite`](/http/write-hooks#guardwrite). A controller with `checkWrite` cannot insert here ([how to switch it off](/http/write-hooks#usescheckwrite)). `guardWrite` runs without a transaction: what it writes to other tables stays, also when the insert fails.

## Sync {#collection}

[Schema sync](/sync/) creates the collection, and the first write does too. The database user needs the right to list collections. If a normal collection has the name already, every call throws `SCHEMA_MISMATCH`. Stop your app before you drop the collection by hand.

| Change in the model                                                                                                               | What happens                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| another `expireAfter`, a longer step                                                                                              | changed at once                                                                                                                     |
| a new optional field                                                                                                              | nothing to do. Make new fields optional, because old rows never get a value                                                         |
| a shorter step, another time or key, a renamed or removed field, a new field with a default, a normal table that becomes a series | needs a new collection: an error, unless the table has `@db.sync.method`                                                            |
| a new table name, a series that becomes a normal table                                                                            | always an error. Declare a second table and copy the rows. Remove the old model only after that, because sync then deletes its rows |
| a time or a key that some stored row does not have                                                                                | always an error. If only the name is new, add `@db.column.renamed` in the same sync                                                 |

**A shorter or a first `expireAfter` deletes rows.** MongoDB begins within a minute. Sync warns with the number of days, and a [safe run](/sync/safe-mode) leaves this change out.

### Recreate the collection {#recreate}

With `@db.sync.method 'recreate'` the rows are copied to `<name>__recreate` and then into the new collection. You need free disk space for both copies. A copy that fails changes nothing. `'drop'` starts with an empty collection.

::: danger Stop your app first
Stop everything that uses the table before such a sync. While the rows are copied, a read finds an empty table and no error, and a row that is inserted can be lost although the insert succeeded.
:::

### A run that was interrupted {#interrupted-recreate}

Wait until MongoDB has ended the copy, because it goes on without your app. Then run the sync again **with the same model**. If only `<name>__recreate` is left, the run finishes the work. If both collections exist, it changes nothing and says what it found, because rows may have been written in between:

| The error says                            | What to do                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `<name>` has every row of the copy        | Drop `<name>__recreate`, run the sync again                                                                                                |
| `<name>` is an ordinary collection        | A write created it meanwhile. Move its rows elsewhere, drop `<name>`, run the sync again, then insert these rows                           |
| some rows of the copy are not in `<name>` | Rows were written or deleted meanwhile. Copy the ones that belong there into `<name>` by hand, drop `<name>__recreate`, run the sync again |

## Next steps

- <a id="closing-a-period"></a>[Move Finished Days into a Time Series](./mongodb-closing-periods): when the counts of today still change
- [Group by Day, Week or Month](/api/calendar-buckets)

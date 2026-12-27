# adapters-mongo (`@atscript/db-mongo`)

`npm i @atscript/db-mongo mongodb`: driver 7.9 or newer, also 8 (needs Node.js 22.24); server 4.4 or newer. Annotations `@db.mongo.*` and Atlas Search: [mongo-annotations.md](mongo-annotations.md).

```ts
import { createAdapter, MongoAdapter } from "@atscript/db-mongo";
import { MongoClient } from "mongodb";

const db = createAdapter("mongodb://localhost:27017/shop?replicaSet=rs0"); // name the database, else it is `test`

const client = new MongoClient(url, { maxPoolSize: 20 });
const db2 = new DbSpace(() => new MongoAdapter(client.db("shop"), client), {
  onClose: () => client.close(),
});
```

- **Always pass the client**, and use a replica set (`mongod --replSet rs0` + `rs.initiate()`; in a container `?directConnection=true`): else there are no transactions, **nothing is undone when a write fails half-way, and nobody warns**.
- Option `estimatedCount: true | ["events"]`: count without a filter from metadata; fast, not always exact.
- Run the sync before the first write, else indexes are missing.

## Rows and values

- With your own `@meta.id`, rows also carry an `_id`. Such a row can go to `updateOne()` / `replaceOne()` as it is; `insertOne()` refuses `_id`.
- `@db.mongo.collection`: `_id: mongo.objectId` is the key (added when missing). Or declare `_id: string` / `number`, in that interface itself; not `long` / `decimal`.
- `mongo.objectId` = 24 hex digits as text in code, filters and HTTP. Never convert. `findById()` / `deleteOne()` also take an `ObjectId`; in a filter write `id.toHexString()`. In a nested object it is stored as text.
- `decimal` = `Decimal128` (34 digits, more refused), `long` = 64 bit; both read as text; inside lists and `@db.json` stored as text.
- Fields without a value are missing (`undefined`), not `null`.
- Nested objects stay nested; filters into `@db.json` and lists work ([queries.md](queries.md)); lists cannot be sorted by.
- `@db.column` renames only top-level fields; on nested ones it is ignored.
- `@db.default.increment` counts in `__atscript_counters`. Own ids do not move the counter: after an import delete its document (`customers.id`).

## Transactions

- **The function may run more than once** (no side effects in it); after two minutes `SERIALIZATION_FAILURE`.
- One operation after another: `Promise.all` inside fails.
- No locks (`LOCK_NOT_SUPPORTED`): use versions, or write to a parent document. `isolation: "serializable"` → `ISOLATION_NOT_SUPPORTED`.
- Foreign keys are checked by Atscript DB, not by the server. `noAction` lets a row go that others point to.

## Queries

- **Index the fields that connect rows** (`@db.index.plain` on `Order.customerId`, both keys of a `via` table): nothing does it for you.
- `$some` / `$none` look up related rows for EVERY row that passes the other conditions, before the page is cut: add conditions on the table itself. `updateMany` / `deleteMany` with them are two steps: use a transaction.
- `$ne` finds rows without the field too.
- `search()` and `geoSearch()` return at most 1,000 rows without `$limit`.
- Views: `not (…)` is true for an empty value; joins need a single `=` on a required, indexed field to be fast; `@db.view.materialized` is a normal view.

### `@db.column.collate` is limited

|                                           | `'nocase'`                                                  | `'unicode'`  |
| ----------------------------------------- | ----------------------------------------------------------- | ------------ |
| simple reads                              | all comparisons ignore case                                 | also accents |
| with `$some` / `$none`, totals, views     | only `=`, `$ne`, `$in`, `$nin` (no index); ranges are a 400 | 400          |
| groups, `countDistinct` (totals, views)   | ignore case; a group shows one of its spellings             | **exact**    |
| `updateMany`, `replaceMany`, `deleteMany` | **exact**                                                   | **exact**    |

Conditions INSIDE a view (`@db.view.filter`, joins, the condition of an `@db.agg.*`) compare the exact text. `@db.view.having` ignores case only for `=`, `!=`, `in` on a `'nocase'` field that the view groups by; a range there compares the exact text.

**When a query compares such a field, RANGES on all other text fields ignore case too**: never limit access by a range of texts. Best way around: `@normalize.lowercase`. A unique index over several fields ignores case for all as soon as one has `'nocase'`.

## Sync

| Change                                                               | Documents                                                                                       |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| new field with a fixed default                                       | filled                                                                                          |
| **new required field without one (also `@db.default.now`, `.uuid`)** | **not filled: reads `undefined`.** Fill it in a data step                                       |
| removed field                                                        | deleted from all documents (not with `--safe`)                                                  |
| other type, `@db.json` added or removed                              | refused without `@db.sync.method`; **`'recreate'` copies values as they are, converts nothing** |

- One text index per collection: all `@db.index.fulltext` fields need the same index name.
- Sync touches only indexes named `atscript__…`; own ones stay.
- Unique on an optional field: any number of rows without a value.

### Capped collections

`@db.mongo.capped 10485760, 10000` (bytes, documents). A changed size needs `@db.sync.method`: `'recreate'` keeps the rows, **`'drop'` deletes them**, without it the sync fails while there are rows. On an existing ordinary collection it does nothing. Writes fail inside a transaction, with rows of another table in the same call, and with `check`; an `insertMany()` that fails in the middle keeps the rows before.

## Time series {#time-series}

```atscript
@db.table 'readings'
@db.mongo.timeseries 'minute'
@db.mongo.timeseries.expireAfter 90, 'day'
export interface Reading {
    at: mongo.timeseries.time        // milliseconds
    @db.mongo.timeseries.key         // what you read by, with many rows each; at most one
    sensorId: number.int
    value: number
}
```

- MongoDB 7. For rows that never change, read by key and time, 100 and more per key and month.
- Allowed: `insertOne`, `insertMany` (not atomic), reads, `deleteMany(filter)`. **Everything else `INSERT_ONLY`, on every database**: updates, `deleteOne`, `onConflict`, `returning`, `check`, writes in a transaction.
- No primary key, unique / search index, version. Page by a sort that is unique together.
- HTTP: only reads and `POST`. Check rows in `guardWrite`; a `checkWrite` makes inserts fail → `usesCheckWrite()` returns `super.usesCheckWrite() && !this.table.timeSeries`.
- Sync: `expireAfter` (a shorter one deletes rows within a minute) and a longer step at once; anything else needs `@db.sync.method`. **Stop everything that uses the table before `'recreate'`**, and repeat an interrupted run with the same model. New fields: optional.
- Finished days from a live table into a series: https://db.atscript.dev/adapters/mongodb-closing-periods

## The driver directly

`(db.getAdapter(Order) as MongoAdapter).collection`: stored values and names, no checks, defaults or versions, **not part of `withTransaction()`**. `buildMongoFilter(filter)` makes a condition of stored names and values.

### Real names of indexes {#managed-index-prefix--physical-index-names}

`mongoIndexKey("search_text", "catalog")` → `atscript__search_text__catalog`. With the name of the model Atlas returns no rows and no error. Kinds: `search_text`, `dynamic_text`, `vector`, `text`, `plain`, `unique`, `2dsphere`.

Docs: https://db.atscript.dev/adapters/mongodb , https://db.atscript.dev/adapters/mongodb-queries , https://db.atscript.dev/adapters/mongodb-schema , https://db.atscript.dev/adapters/mongodb-time-series

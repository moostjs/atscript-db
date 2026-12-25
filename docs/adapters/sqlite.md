---
description: "Use SQLite with Atscript DB: open a file or an in-memory database, all options, settings for a server, column types and limits."
---

# SQLite

SQLite keeps the whole database in one file, and runs inside your process. There is no server to install. It fits tests, tools that run on one computer, and apps on a single server.

It is not made for several servers that share one database, or for many writes at the same moment: only [one write runs at a time](./sqlite-concurrency).

## Connect

Install `@atscript/db-sqlite` and the driver `better-sqlite3`, version 11 or newer ([Installation](/guide/setup)). Then open a file:

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

export const db = createAdapter("./shop.db");
export const orders = db.getTable(Order);
```

The file is created if it does not exist. The tables are made by [schema sync](/sync/).

For a test, use the name `":memory:"`. The database is gone when you close it or when the process ends:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Customer, Order, OrderItem, Product } from "./shop.as.js";

const db = createAdapter(":memory:");
await syncSchema(db, [Customer, Order, OrderItem, Product]);
```

## Options

They are the second argument, `createAdapter("./shop.db", { timeout: 2000 })`:

| Option                     | Default | Meaning                                                                                                                                            |
| -------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transactionWaitTimeoutMs` | none    | how long a call [waits for an open transaction](./sqlite-concurrency#timeouts)                                                                     |
| `transactionWaitWarnMs`    | `5000`  | writes a warning to the logger after this time. `0` switches it off                                                                                |
| `ftsTokenizers`            | none    | how a text index splits [each language](./sqlite-search#tokenizers) into words                                                                     |
| `ftsPrefix`                | none    | faster search for [the beginning of a word](./sqlite-search#prefix)                                                                                |
| `viewJoinPruning`          | `true`  | leaves out [joins of a view](/views/performance) that a query does not need                                                                        |
| `vector`                   | `false` | loads `sqlite-vec` for [vector search](./sqlite-search#vector-search)                                                                              |
| `loadExtensions`           | none    | paths of SQLite extensions to load                                                                                                                 |
| `statementCacheSize`       | `256`   | how many prepared statements are kept. `0` keeps none                                                                                              |
| `timeout`                  | `5000`  | how many milliseconds to wait while [another process](./sqlite-concurrency#processes) writes                                                       |
| `readonly`, …              |         | all other [options of `better-sqlite3`](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#new-databasepath-options) are passed on |

If you create the driver yourself, the first five go to the adapter, the others to the driver:

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db", { timeout: 2000 });

export const db = new DbSpace(
  () => new SqliteAdapter(driver, { transactionWaitTimeoutMs: 10_000 }),
  { onClose: () => driver.close() },
);
```

::: warning One driver per database file
All tables of your app must share one driver. Two drivers in one process do not wait for each other, and one of them then fails with `database is locked`.
:::

## Settings for a server {#wal-mode-and-pragma-tuning}

In WAL mode, writes are faster, and other processes can read while one writes. Turn it on when you open the file, through your own driver:

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db");
driver.exec("PRAGMA journal_mode = WAL");
driver.exec("PRAGMA synchronous = NORMAL");

export const db = new DbSpace(() => new SqliteAdapter(driver), {
  onClose: () => driver.close(),
});
```

WAL needs a local disk, not a network drive. It puts two more files next to the database, `shop.db-wal` and `shop.db-shm`. Copy a running database [with SQLite](./sqlite-files#copy), not with `cp`.

Atscript DB itself sets only `foreign_keys = ON`. All other [settings](https://www.sqlite.org/pragma.html) are yours.

## Column types {#type-mapping}

| In the model                                         | In the table                                                |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| `string`                                             | `TEXT`                                                      |
| `number`, `number.int`, dates                        | `REAL`, as primary key `INTEGER`                            |
| `long`                                               | `INTEGER`                                                   |
| `decimal`                                            | `REAL`: [only 15 digits are exact](/api/exact-numbers)      |
| `boolean`                                            | `INTEGER`, `0` or `1`                                       |
| nested object                                        | [a column per field](/api/storage), such as `address__city` |
| lists, `@db.json`                                    | `TEXT` with JSON                                            |
| `db.geoPoint`                                        | `TEXT` with JSON                                            |
| [`@db.search.vector`](./sqlite-search#vector-search) | `BLOB`, without `sqlite-vec` `TEXT` with JSON               |

SQLite has no annotations of its own, and it ignores `@db.schema`, `@db.column.precision` and the lengths of texts. The model still checks them when you write.

## Limits

- **Change of a type:** sync refuses it until you add [`@db.sync.method`](/sync/change-types) to the table, because SQLite cannot change the type of a column. `'recreate'` copies the rows into a new table. If a value does not fit the new type, such as the text `abc` for a number, the sync fails and the table stays as it was.
- **Patterns:** `$regex` knows `^`, `$`, `.`, `.*` and escaped signs such as `\.`. Anything else is a `400`. It [ignores the case](./differences#text) of a to z.
- **Foreign keys** are checked, but have no index. If you filter or load by them, add [`@db.index.plain`](/api/indexes).
- **[Materialized views](/views/view-types)** are normal views. They are always up to date.
- **The whole process waits** while SQLite works, because its drivers are synchronous. A slow query holds up all requests.

## Your own SQL

Use the driver. It knows the names of the columns, not those of the fields:

```ts
import { BetterSqlite3Driver } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db");

const totals = driver.all<{ status: string; total: number }>(
  "SELECT status, SUM(total) AS total FROM orders WHERE total >= ? GROUP BY status",
  [10],
);
```

`buildWhere({ status: "new", total: { $gte: 10 } })` from the same package makes a condition for such a query. It returns `{ sql, params }`, here `"status" = ? AND "total" >= ?`, without the word `WHERE`.

## Transactions and locks {#concurrency-and-transactions}

Transactions run one after the other, and all other calls wait meanwhile: [Transactions and Locks on SQLite](./sqlite-concurrency).

## Search {#fulltext-search-fts5}

[Text search](/search/) works without a setting. More is on [Full-Text and Vector Search on SQLite](./sqlite-search).

### Tokenizers {#fulltext-tokenizers}

For other languages than English, choose [how texts are split into words](./sqlite-search#tokenizers).

### Parts of words {#fulltext-trigram}

A search can also find [parts of words](./sqlite-search#parts-of-words).

## Next steps

- [Copy a Database, Ship a Read-Only File](./sqlite-files)
- [Use Another SQLite Driver](./sqlite-drivers), for example the one of Node.js
- [What Differs Between Databases](./differences): for tests on SQLite of an app that runs on another database

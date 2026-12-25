---
description: "SQLite, PostgreSQL, MySQL, SQL Server, MongoDB or memory: what each one is good for with Atscript DB, and a table of what each can do."
---

# Choose a Database

Atscript DB works with six databases. Your models, queries and the REST API stay the same, so you can start with one and move later, or test on another one.

- **[SQLite](./sqlite)** is a file in your process, without a server. Take it for tests, for tools, and for an app on a single server.
- **[PostgreSQL](./postgresql)** can do most of the things on these pages. Take it when nothing speaks for another one.
- **[MySQL](./mysql)** and MariaDB fit when you have one already. Text ignores upper and lower case there, and there is no vector search.
- **[SQL Server](./mssql)** 2022 and newer, and Azure SQL Database, fit when your company runs them already. Text ignores upper and lower case there too, and a text search finds a new row a few seconds after it is written.
- **[MongoDB](./mongodb)** keeps objects and lists as they are, and can filter inside of them. Transactions need a replica set.
- **[Memory](./memory)** stores nothing. Use it for tests that need no transactions, and to [show data of your app as a table](./memory-provider).

## Connect

Each database has its own package, and all of them are used in the same way:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);
```

What to install is on [Installation](/guide/setup), the address for each database on [Connect to the Database](/guide/connect).

## What each one can do {#features}

|                                                                  | SQLite                                        | PostgreSQL                                      | MySQL                                             | SQL Server                                                        | MongoDB                                                   | Memory        |
| ---------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- | ------------- |
| [Transactions](/api/transactions)                                | one at a time                                 | yes                                             | yes                                               | yes                                                               | replica set                                               | no            |
| [Lock rows](/api/locking-reads)                                  | not needed                                    | yes                                             | yes                                               | yes                                                               | no                                                        | one lock      |
| [Foreign keys](/relations/foreign-keys) are checked by           | the database                                  | the database                                    | the database                                      | the database; [delete rules](./mssql#foreign-keys) by Atscript DB | Atscript DB                                               | Atscript DB   |
| [Filter in lists](/api/list-filters) and in [JSON](/api/storage) | no                                            | no                                              | no                                                | no                                                                | yes                                                       | yes           |
| [Exact decimals](/api/exact-numbers)                             | 15 digits                                     | yes                                             | yes                                               | 38 digits                                                         | 34 digits                                                 | yes           |
| [Text search](/search/)                                          | yes                                           | yes                                             | simple                                            | yes, [a few seconds later](./mssql-search#delay)                  | yes, more with Atlas                                      | no            |
| [Vector search](/search/vector-search)                           | [`sqlite-vec`](./sqlite-search#vector-search) | [`pgvector`](./postgresql-search#vector-search) | no                                                | [2025 and Azure SQL](./mssql-search#vector-search)                | Atlas                                                     | no            |
| [Geo search](/search/geo-search)                                 | without index                                 | [PostGIS](./postgresql-search#geo-search)       | yes                                               | yes                                                               | yes                                                       | no            |
| [Groups by day, week, month](/api/calendar-buckets)              | yes                                           | yes                                             | with [zone tables](./mysql-time#calendar-buckets) | yes, [Windows zones](./mssql-time#calendar-buckets)               | yes                                                       | yes           |
| [Views](/views/)                                                 | yes                                           | yes                                             | yes                                               | yes                                                               | yes                                                       | simple ones   |
| [Materialized views](/views/view-types)                          | normal view                                   | yes                                             | normal view                                       | normal view                                                       | normal view                                               | no            |
| [Time series](./mongodb-time-series)                             | normal table                                  | normal table                                    | normal table                                      | normal table                                                      | yes                                                       | normal table  |
| Several [schemas](/api/tables) with `@db.schema`                 | ignored                                       | yes                                             | databases                                         | yes                                                               | ignored                                                   | ignored       |
| [Change the type](/sync/change-types) of a field                 | builds a new table                            | in place                                        | in place                                          | in place                                                          | refused without `@db.sync.method`, which converts nothing | nothing to do |

<!-- AZURE: "Azure SQL Database" in the SQL Server bullet and "2025 and Azure SQL" in the vector cell wait for the Azure pass. -->

The same query can also give a different result, for example in the order of rows or for upper and lower case. That is on [What Differs Between Databases](./differences).

Is your database missing? You can [write an adapter](./creating-adapters).

## Next steps

- [What Differs Between Databases](./differences)
- [Quick Start](/guide/quick-start)
- [Annotation Reference](./annotations)

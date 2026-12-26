---
description: "Use SQL Server and Azure SQL with Atscript DB: install, connect, versions, what is special on Azure SQL Database, why text ignores case, who runs the delete rules, annotations of SQL Server, column types, triggers and limits."
---

# SQL Server

Atscript DB runs on SQL Server 2022 and newer, and on Azure SQL Database, with the driver `mssql` 12 or newer. Where the server has the newer features of SQL Server 2025, Atscript DB uses them: see [Versions](#versions).

Four things work differently than on other databases. Read about them before you create your tables:

- [Text ignores upper and lower case](#text) by default, also in unique indexes and keys.
- [Atscript DB runs the delete rules](#foreign-keys), and a key that other rows refer to cannot change.
- [Search finds a new row a few seconds](./mssql-search#delay) after it is written.
- Turn on [`READ_COMMITTED_SNAPSHOT`](./mssql-transactions#read-committed-snapshot) for the database. Without it, reads and writes wait for each other.

## Install

```bash
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-mssql mssql
```

`mssql` is an optional peer dependency of the adapter, so install it yourself. The adapter loads it at the first query. More on [Installation](/guide/setup).

## Connect

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-mssql";
import { Order } from "./shop.as.js";

export const db = createAdapter("mssql://app:secret@localhost:1433/shop", {
  pool: { max: 20 },
});
export const orders = db.getTable(Order);
```

`createAdapter()` makes a pool of connections. Nothing connects before the first query. It takes two options, `pool` and `logger`. Any other one throws `Unknown SQL Server adapter option(s): …`.

| Option                   | Default                | Meaning                                                                                      |
| ------------------------ | ---------------------- | -------------------------------------------------------------------------------------------- |
| `pool.max`               | `10`                   | the number of connections. Each open [transaction](/api/transactions) uses one until its end |
| `pool.min`               | `0`                    | the connections that stay open when nobody uses them                                         |
| `pool.idleTimeoutMillis` | the default of `mssql` | closes a connection that nobody has used for this time                                       |
| `logger`                 | `console`              | gets a warning when the pool reports an error, such as a lost connection                     |

The keys of the address, encryption, your own driver or pool, and the settings that the database needs are on [Connect to SQL Server](./mssql-connect).

## Versions {#versions}

Atscript DB asks the server what it has, and uses the newer features where they are there:

|                                                                              | SQL Server 2022                                  | SQL Server 2025, Azure SQL Database                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| A [`$regex`](#regex) that a `LIKE` cannot express                            | refused with `400`                               | yes. Needs the compatibility level 170                                                       |
| [Values inside JSON](./mssql-views#json-values), in derived fields and views | converted to the type of the model: `"5"` is `5` | read by their JSON type: `"5"` in a number field is empty. Needs the compatibility level 170 |
| [Finnish and Hungarian](./mssql-search#matching) in text search              | indexed without the language                     | yes                                                                                          |
| [Vector search](./mssql-search#vector-search)                                | no. Vectors are stored as JSON text              | yes, without a vector index                                                                  |

A new database has the compatibility level 170 on SQL Server 2025 and on Azure SQL Database. A database that you move there from an older server keeps its level until you raise it: `ALTER DATABASE shop SET COMPATIBILITY_LEVEL = 170`.

### Azure SQL Database {#azure}

A new database on Azure SQL Database has the level 170, [`READ_COMMITTED_SNAPSHOT`](./mssql-transactions#read-committed-snapshot) on, and [full-text search](./mssql-search#setup) built in. So everything on these pages works there as on SQL Server 2025. A few things are different:

- **Optimized locking and accelerated database recovery are on.** Atscript DB works the same with them. A skipped row of `onConflict: "ignore"` [keeps no lock](./mssql-transactions#insert-ignore) there.
- **`USE` and `sp_configure` do not exist, and a name cannot reach into another database**, such as `other.dbo.orders`. Atscript DB needs none of this. Name the database in the [address](./mssql-connect#url).
- **Schema sync is much slower on small tiers.** A sync with many changes took about 25 times as long in an elastic pool of 50 eDTU as on a local server. Give it time in your deploy.
- **Full-text search** takes a few seconds for each change, as on a server of your own. The times measured there are on [Full-Text Search](./mssql-search#delay).
- **Microsoft Entra ID** and other kinds of login go through a [settings object](./mssql-connect#own-pool).

## Text ignores case {#text}

SQL Server compares text by the collation of the database. On a stock server it ignores upper and lower case, but not accents. With `=` it also ignores spaces at the end: `"a"` is equal to `"a "`.

```ts
await customers.insertOne({ id: "a", email: "Ann@example.com" });

await customers.count({ filter: { email: "ann@EXAMPLE.com" } }); // 1
await customers.insertOne({ id: "A", email: "bob@example.com" }); // throws CONFLICT: the id exists
```

This holds for unique indexes and keys too. For exact text, set [`@db.column.collate`](/api/collation) at the field:

| Value                   | Collation                     | Compares                                                             |
| ----------------------- | ----------------------------- | -------------------------------------------------------------------- |
| `'binary'`              | `Latin1_General_100_BIN2`     | exactly: every character counts. Spaces at the end are still ignored |
| `'nocase'`, `'unicode'` | `Latin1_General_100_CI_AS_SC` | ignores upper and lower case, but not accents                        |

So `'unicode'` ignores case on SQL Server, unlike on PostgreSQL. `@db.mssql.collate` takes any other collation of your server, at a field. A name that the server does not know fails the sync. A foreign key always has the collation of the field that it refers to ([more](./mssql-schema#collation)).

### Patterns {#regex}

A `$regex` follows the collation of the column. With the flag `i` it always ignores upper and lower case. A pattern that a `LIKE` can express, such as `^Ann` or `[ab]`, works on every version. Other patterns need SQL Server 2025 or Azure SQL, at the compatibility level 170. Below that level, and on SQL Server 2022, they are refused with `INVALID_QUERY`, a `400` in the REST API:

```text
This $regex pattern needs SQL Server 2025 or Azure SQL (REGEXP_LIKE); a LIKE cannot express it
```

## Foreign keys and delete rules {#foreign-keys}

SQL Server checks every [foreign key](/relations/foreign-keys): a row that refers to a missing one is refused with `FK_VIOLATION`. But SQL Server refuses many delete rules: every reference of a table to itself, and every table that two paths of references reach. So **Atscript DB runs `cascade`, `setNull` and `setDefault` itself**, in the transaction of the delete.

| You do                                                                                    | Result                                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| delete a row, the rule is `cascade`, `setNull` or `setDefault`                            | as on every database                                          |
| delete a row that others refer to, the rule is `restrict` or `noAction`, or there is none | refused: `CONFLICT`, with the code `FK_RESTRICT` in the entry |
| change a key that other rows refer to, with any `@db.rel.onUpdate`                        | refused: `FK_VIOLATION`. The other rows keep the old key      |
| a `DELETE` in your own SQL                                                                | refused while other rows refer to the row, whatever the rule  |

To change such a key, move the rows yourself in one [transaction](/api/transactions): insert the row with the new key, point the other rows to it, and delete the old row.

- **A delete that is refused further down.** Say the addresses and the orders of a customer are deleted with `cascade`, and an invoice refuses the delete of its order. When the delete reaches the invoice, the addresses can be gone already. The transaction of the delete undoes this. But inside your own `withTransaction`, let the `CONFLICT` end the transaction: if you catch it and commit, the addresses stay deleted ([why](/api/transactions#caught-errors)). A delete that a direct child refuses changes nothing.
- **A chain of rows in one table**, such as replies to comments: a delete that picks a row with replies and an ancestor of it, but not a row between them, is refused with `CONFLICT`, and nothing changes. For comments 1 ← 2 ← 3 ← 4, deleting 1 and 3 is refused. Delete the whole chain, or the rows one at a time from the last reply up.

## Annotations of SQL Server {#mssql-specific-annotations}

They need `MssqlPlugin()` from `@atscript/db-mssql/plugin` in the [configuration file](/guide/setup#annotations-of-one-database):

| Annotation                                        | On    | Meaning                                                                                                           |
| ------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------- |
| `@db.mssql.type 'NVARCHAR(100)'`                  | field | this column type, instead of the one from the table below. Write it [with its size](./mssql-schema#type-override) |
| `@db.mssql.collate 'Latin1_General_100_CS_AS_SC'` | field | a collation of SQL Server. It wins over `@db.column.collate`                                                      |

## Column types {#type-mapping}

| In the model                                                                   | In the table                                                           |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `string`                                                                       | `NVARCHAR(MAX)`                                                        |
| … with `@expect.maxLength 50`                                                  | `NVARCHAR(50)`, above 4,000 `NVARCHAR(MAX)`                            |
| … as primary key, with a default, in an index, or referred to by a foreign key | [`NVARCHAR(255)`](./mssql-schema#text-length)                          |
| … with `@db.default.uuid`                                                      | `NCHAR(36)`, in lower case, sorted as text                             |
| … as a [derived field](/api/derived-columns)                                   | [`NVARCHAR(4000)`](./mssql-views#derived-text)                         |
| `string.char`                                                                  | `NCHAR(1)`                                                             |
| `number`                                                                       | `FLOAT`                                                                |
| `number.int`, `.int8`, `.int16`, `.int64`                                      | `INT`, `SMALLINT`, `SMALLINT`, `BIGINT`                                |
| `number.int.uint8`, `.uint16`, `.uint32`, `.uint64`                            | `TINYINT`, `INT`, `BIGINT`, `BIGINT`                                   |
| `number` with `@db.column.precision 12, 2`                                     | `DECIMAL(12,2)`                                                        |
| `number` or `long` with `@db.default.increment`                                | `BIGINT IDENTITY`. Only [in the primary key](./mssql-schema#increment) |
| a date, with or without `@db.default.now`                                      | `BIGINT`, [milliseconds since 1970](./mssql-time)                      |
| `boolean`                                                                      | `BIT`                                                                  |
| [`decimal`](/api/exact-numbers)                                                | `DECIMAL(10,2)`, or the digits of `@db.column.precision`               |
| [`long`](/api/exact-numbers)                                                   | `BIGINT`                                                               |
| nested object                                                                  | [a column per field](/api/storage), such as `address__city`            |
| lists, `@db.json`, encrypted fields                                            | `NVARCHAR(MAX)`                                                        |
| [`@db.search.vector 1536`](./mssql-search#vector-search)                       | `VECTOR(1536)` where the server has it, else `NVARCHAR(MAX)`           |
| [`db.geoPoint`](/search/geo-search)                                            | `GEOGRAPHY`                                                            |

- A text that does not fit its column is refused with a `400`, never cut.
- A row that you insert with its own `id` moves the counter past it. The next counted `id` is free.
- `decimal` and `long` are read and compared exactly. A sum of `long` values is exact too, and an average of whole numbers keeps its fraction.

## Limits {#limitations}

- **Totals of a `decimal`** have at most 38 digits. A `decimal` with `@db.column.precision 38, 18` sums up to 10²⁰, then the query fails with `400` `Numeric value out of range`. An average of a `decimal` has 4 more decimals than its column, at least 6, as far as 38 digits leave room. An average of a `long` has 6.
- **`countDistinct` over several fields** compares in the collation of the database, so a `'binary'` field in the list ignores case on a database that does. It tells numbers apart only to 16 digits.
- **A `decimal` with `@db.mssql.type 'FLOAT'`** or `'REAL'` is stored as a float. It reads back with the precision of a float.
- **SQL Server takes at most 2,100 values in one statement.** A long `$in` list is fine: it is sent as one value. But a filter that lists more than about 1,000 keys of several fields at once, as Atscript DB builds it to load related rows, is refused: `Too many values in one statement: SQL Server takes at most 2,100 parameters`. `touchMany` takes at most 419 rows per call with a key of four fields, 349 with five.
- **Triggers of your own** work: an insert reports the ids that SQL Server counted, and a write counts only its own rows, whatever a trigger writes or returns. But an `INSTEAD OF INSERT` trigger on a table with a counted `id` decides itself what is stored. The insert then reports the id `0`, and the rows that the trigger stores get other ids. How a trigger refuses a write is on [Errors](/api/db-errors#rule-violation).

## Next steps

- [Connect to SQL Server](./mssql-connect)
- [Transactions and Locks on SQL Server](./mssql-transactions)
- [Dates and Time Zones on SQL Server](./mssql-time)
- [Schema Changes on SQL Server](./mssql-schema)
- [Rebuild a Table on SQL Server](./mssql-rebuild)
- [Views and Derived Fields on SQL Server](./mssql-views)
- [Full-Text and Vector Search on SQL Server](./mssql-search)
- [What Differs Between Databases](./differences)

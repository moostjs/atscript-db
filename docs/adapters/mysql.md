---
description: "Use MySQL or MariaDB with Atscript DB: connection, TLS, strict mode, why text ignores case and accents, annotations of MySQL, and column types."
---

# MySQL and MariaDB

Atscript DB runs on MySQL 8 and on MariaDB 11.4 or newer, with the driver `mysql2` 3.25 or newer ([Installation](/guide/setup)). With MySQL 8.0.28 or newer all features on these pages work. The few differences on MariaDB are [listed below](#mariadb).

Three things are different from other databases. Read about them before you create your tables:

- [Text ignores case and accents](#text), also in unique indexes and keys.
- [Dates](./mysql-time) have no milliseconds by default, and the session should be in UTC.
- There is [no vector search](./mysql-search#vector-support-mysql-9-0).

## Connect

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-mysql";
import { Order } from "./shop.as.js";

export const db = createAdapter("mysql://user:password@localhost:3306/shop", {
  connectionLimit: 20,
  utcSession: true,
});
export const orders = db.getTable(Order);
```

`createAdapter()` opens a pool of connections. The second argument takes the [options of a `mysql2` pool](https://sidorares.github.io/node-mysql2/docs/examples/connections/create-pool), and some more:

| Option                                     | Default | Meaning                                                                                                                             |
| ------------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `connectionLimit`                          | `10`    | the number of connections. Each open [transaction](/api/transactions) uses one until its end                                        |
| `ssl`                                      | off     | see [TLS](#tls)                                                                                                                     |
| `allowPublicKeyRetrieval`                  | `false` | see [TLS](#tls)                                                                                                                     |
| <a id="session-time-zone"></a>`utcSession` | `false` | sets the time zone of each connection to UTC. Turn it on for a new database: [Dates and Time Zones](./mysql-time#session-time-zone) |
| `strictMode`                               | `true`  | see [Strict mode](#strict-mode)                                                                                                     |
| `viewJoinPruning`                          | `true`  | leaves out [joins of a view](/views/performance) that a query does not need                                                         |

### TLS {#tls}

A user of MySQL 8 logs in with a method that needs an encrypted connection. Without one, the first login fails:

```text
PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED: Server requested authentication using caching_sha2_password …
```

Give the certificate of the server to `ssl`:

```ts
import { readFileSync } from "node:fs";
import { createAdapter } from "@atscript/db-mysql";

const db = createAdapter("mysql://user:password@localhost:3306/shop", {
  ssl: { ca: readFileSync("./server-ca.pem", "utf8") },
});
```

The certificates of Amazon RDS are in the package [`aws-ssl-profiles`](https://github.com/mysqljs/aws-ssl-profiles). For a database on your own computer, `allowPublicKeyRetrieval: true` allows the login without encryption.

### Your own pool {#own-pool}

`Mysql2Driver` takes an address, the options of a pool, or a pool that you already have. `strictMode` and `utcSession` are its second argument and work for your pool too:

```ts
import { DbSpace } from "@atscript/db";
import { Mysql2Driver, MysqlAdapter } from "@atscript/db-mysql";
import mysql from "mysql2/promise";

const pool = mysql.createPool("mysql://user:password@localhost:3306/shop");
const driver = new Mysql2Driver(pool, { utcSession: true });

export const db = new DbSpace(() => new MysqlAdapter(driver));
```

Leave the option `bigNumberStrings` of the pool off, so that numbers read as numbers.

For another client, implement the interface `TMysqlDriver`. Set strict mode and UTC yourself then. A `long` arrives there as a `bigint`, and a `decimal` as an object whose `toSqlString()` returns the number to put into the SQL.

## Text ignores case and accents {#text}

By default, MySQL treats `Ann@x`, `ann@x` and `Änn@x` as the same text. It ignores spaces at the end too. This has effects that you do not see on another database:

```ts
await customers.insertOne({ id: "a", email: "Ann@example.com" });

await customers.count({ filter: { email: "änn@EXAMPLE.com" } }); // 1
await customers.insertOne({ id: "A", email: "bob@example.com" }); // throws CONFLICT: the id exists
```

For exact text, set a collation. For all text of a table:

```atscript
// src/shop.as
@db.table 'customers'
@db.mysql.collate 'utf8mb4_0900_as_cs'
export interface Customer {
    @meta.id
    id: string

    @db.index.unique
    email: string
}
```

It compares exactly, with the spaces at the end, and sorts as in a dictionary. If a MariaDB server does not know this collation, take `utf8mb4_bin`. For a single field, use [`@db.column.collate 'binary'`](/api/collation). These two sort capital letters first, and still ignore spaces at the end.

::: warning Set it before the table exists
On a table that exists already, the annotation changes only fields that you add later. See [Change the collation](./mysql-schema#collation).
:::

## Strict mode {#strict-mode}

A MySQL server can be set up to store a wrong value instead of refusing it: a text that is too long is cut, a missing number becomes `0`. Some hosted servers are, for example Amazon RDS. So Atscript DB turns on `STRICT_TRANS_TABLES` for its connections. `strictMode: false` keeps the setting of the server.

A value that does not fit is then an `INVALID_QUERY`, a `400` in the REST API: `Value too long: Data too long for column 'id'`.

## Annotations of MySQL {#mysql-specific-annotations}

They need `MysqlPlugin()` in the [configuration file](/guide/setup#annotations-of-one-database):

| Annotation                               | On                 | Meaning                                                                             |
| ---------------------------------------- | ------------------ | ----------------------------------------------------------------------------------- |
| `@db.mysql.type 'MEDIUMTEXT'`            | field              | this column type, instead of the one from the table below                           |
| `@db.mysql.unsigned`                     | field              | no negative numbers. Only for whole numbers and `long`; a plain `number` ignores it |
| `@db.mysql.collate 'utf8mb4_0900_as_cs'` | interface or field | a [collation](/api/collation) of MySQL. It wins over `@db.column.collate`           |
| `@db.mysql.charset 'latin1'`             | interface or field | the character set, `utf8mb4` without it                                             |
| `@db.mysql.engine 'InnoDB'`              | interface          | the storage engine. Only InnoDB, the default, has transactions and foreign keys     |
| `@db.mysql.onUpdate 'CURRENT_TIMESTAMP'` | field              | MySQL sets the time [when a row changes](./mysql-time#on-update)                    |

You can use any name that your server knows. A name it does not know fails the sync, `Unknown storage engine 'Foo'`.

## Column types {#type-mapping}

| In the model                                                                                | In the table                                                                     |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `string`                                                                                    | `TEXT`                                                                           |
| … with `@expect.maxLength 50`                                                               | `VARCHAR(50)`, above 65,535 `LONGTEXT`                                           |
| … as primary key, with a default, or in a [foreign key](./mysql-schema#string-foreign-keys) | `VARCHAR(255)`                                                                   |
| … with `@db.default.uuid`                                                                   | `CHAR(36)`                                                                       |
| `string.char`                                                                               | `CHAR(1)`                                                                        |
| `number`                                                                                    | `DOUBLE`                                                                         |
| `number.int`, `.int8`, `.int16`, `.int64`                                                   | `INT`, `TINYINT`, `SMALLINT`, `BIGINT`                                           |
| `number.int.uint8` to `.uint64`                                                             | the same types with `UNSIGNED`                                                   |
| `number` with `@db.column.precision 12, 2`                                                  | `DECIMAL(12,2)`                                                                  |
| `number` or `long` with `@db.default.increment`                                             | `BIGINT AUTO_INCREMENT`                                                          |
| a date with `@db.default.now`                                                               | [`TIMESTAMP`](./mysql-time#fractional-seconds): whole seconds, from 1970 to 2038 |
| a date without it                                                                           | `DOUBLE`, milliseconds since 1970                                                |
| `boolean`                                                                                   | `TINYINT(1)`                                                                     |
| [`decimal`](/api/exact-numbers)                                                             | `DECIMAL(10,2)`, or the digits of `@db.column.precision`                         |
| [`long`](/api/exact-numbers)                                                                | `BIGINT`                                                                         |
| nested object                                                                               | [a column per field](/api/storage), such as `address__city`                      |
| lists, `@db.json`, `@db.search.vector`                                                      | `JSON`                                                                           |
| [`db.geoPoint`](/search/geo-search)                                                         | `POINT SRID 4326`                                                                |

## MariaDB {#mariadb}

You need no setting: the same models and the same code work on both. These things are different on MariaDB:

- **Transactions**: with the server setting `innodb_snapshot_isolation` on, which is the default of newer versions, a transaction that changes or locks a row which another one has changed in the meantime ends with `SERIALIZATION_FAILURE`. [Try it again](/api/transactions#retrying). Or run it with [`isolation: "read committed"`](/api/isolation): then it waits for the other one and goes on, as on MySQL.
- **`ONLY_FULL_GROUP_BY`** is off on MariaDB. Leave it off: with it, MariaDB refuses some [groups](/api/aggregation) that are sorted by a computed key.
- **Storage engines** such as `ARCHIVE` can be a plugin that the server must load first. Without it the sync fails: `Unknown storage engine 'ARCHIVE'`.
- **Other tools show the tables in other words.** A `JSON` column is `LONGTEXT` with a check, an `INT` is `int(11)`, and a foreign key without a rule is `RESTRICT` or `NO ACTION`, which are the same there. Sync knows this.
- **The text of an error** comes from the server, so it can differ. The [code](/api/db-errors) is the same.

## Limits {#limitations}

- **[`@db.rel.onDelete 'setDefault'`](/relations/referential-actions)** and `onUpdate 'setDefault'` cannot be used: MySQL does not carry them out, so sync refuses the table.
- **A counted field in a [key of several fields](/api/row-ids#composite)** must be the first one. Otherwise the sync fails.
- **Changing rows by a condition on the same table**, such as all orders whose parent order is paid, needs a primary key. Without one you get `REL_FILTER_NOT_SUPPORTED`.
- **[Materialized views](/views/view-types)** are normal views. They are always up to date.
- **Foreign keys** have an index, you need not add one.

## Next steps

- [Dates and Time Zones on MySQL](./mysql-time)
- [Schema Changes on MySQL](./mysql-schema)
- [Full-Text Search and Vectors on MySQL](./mysql-search)
- [What Differs Between Databases](./differences)

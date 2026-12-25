---
description: "Use PostgreSQL with Atscript DB: connection, pool and TLS, your own pool, annotations of PostgreSQL, and the column type of each field."
---

# PostgreSQL

PostgreSQL is the database to take when you have no reason for another one. Atscript DB can use all of its functions there: foreign keys, transactions with row locks, [text and vector search](./postgresql-search), [geo search](/search/geo-search) and exact numbers of any length.

You need version 10 or newer, and the driver `pg` ([Installation](/guide/setup)).

## Connect

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-postgres";
import { Order } from "./shop.as.js";

export const db = createAdapter("postgresql://user:password@localhost:5432/shop", {
  max: 20,
});
export const orders = db.getTable(Order);
```

`createAdapter()` opens a pool of connections. The second argument takes the [options of a `pg` pool](https://node-postgres.com/apis/pool), and one of the adapter:

| Option                                              | Default | Meaning                                                                                      |
| --------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `max`                                               | `10`    | the number of connections. Each open [transaction](/api/transactions) uses one until its end |
| `idleTimeoutMillis`                                 | `10000` | closes a connection that nobody has used for this time                                       |
| `ssl`                                               | off     | see below                                                                                    |
| <a id="text-search-configs"></a>`textSearchConfigs` | none    | your own [rules for a language](./postgresql-search#text-search-configs) in text search      |

### TLS

Most hosted databases require an encrypted connection. Give the certificate of the provider to `ssl`:

```ts
import { readFileSync } from "node:fs";
import { createAdapter } from "@atscript/db-postgres";

const db = createAdapter("postgresql://user:password@localhost:5432/shop", {
  ssl: { ca: readFileSync("./server-ca.pem", "utf8") },
});
```

If the certificate comes from a public authority, `ssl: true` is enough. More is in the [documentation of `pg`](https://node-postgres.com/features/ssl).

## Lost connections {#broken-connections}

A server that restarts closes the connections of the pool. Atscript DB writes a warning to the console and opens a new connection for the next query. To send the warning elsewhere, create the driver yourself:

```ts
import { DbSpace } from "@atscript/db";
import { PgDriver, PostgresAdapter } from "@atscript/db-postgres";

const logger = { warn: (message: string) => console.error("database:", message) };
const driver = new PgDriver("postgresql://user:password@localhost:5432/shop", { logger });

export const db = new DbSpace(() => new PostgresAdapter(driver), {
  onClose: () => driver.close(),
});
```

`PgDriver` also takes an object with the settings of a pool, `{ host, user, database, max }`.

## Use a pool that you already have {#own-pool}

Pass the pool to `PgDriver`. **You must do two things yourself then:**

```ts
import { DbSpace } from "@atscript/db";
import { PgDriver, PostgresAdapter } from "@atscript/db-postgres";
import pg from "pg";

const types: pg.CustomTypesConfig = {
  getTypeParser: (oid, format) => {
    if (oid === 20) return (v: string) => (Number.isSafeInteger(Number(v)) ? Number(v) : v);
    if (oid === 1114) return (v: string) => Date.parse(`${v.replace(" ", "T")}Z`);
    if (oid === 1184) return (v: string) => Date.parse(v);
    return pg.types.getTypeParser(oid, format as "text");
  },
};

const pool = new pg.Pool({
  connectionString: "postgresql://user:password@localhost:5432/shop",
  types,
});
pool.on("error", (error) => console.warn("connection lost:", error.message));

export const db = new DbSpace(() => new PostgresAdapter(new PgDriver(pool)));
```

- **Set the parsers.** They turn whole numbers of 64 bits, `TIMESTAMP` and `TIMESTAMPTZ` into JavaScript numbers. Without them, a counted `id` reads as the text `"1"`, and a date as `"1798162417113"`.
- **Listen for `error`.** Without a listener, one lost connection ends your process.

If other code uses the pool too, these parsers apply there as well. So better give Atscript DB a pool of its own. For the type `CustomTypesConfig`, install `@types/pg` as a dev dependency.

## Annotations of PostgreSQL {#postgresql-specific-annotations}

They need `PostgresPlugin()` in the [configuration file](/guide/setup#annotations-of-one-database):

| Annotation                  | On                 | Meaning                                                                                                                    |
| --------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `@db.pg.type 'INET'`        | field              | this column type, instead of the one from the table below                                                                  |
| `@db.pg.collate 'tr-x-icu'` | interface or field | a [collation](/api/collation) of PostgreSQL. It wins over `@db.column.collate`                                             |
| `@db.pg.schema 'analytics'` | interface          | the [schema](./postgresql-schema#schema-support) of the table. `@db.schema`, which other databases know too, does the same |

```atscript
// src/visit.as
@db.pg.schema 'analytics'
@db.table 'visits'
export interface Visit {
    @meta.id
    @db.default.uuid
    id: string

    @db.pg.type 'INET'
    ip: string

    @db.pg.collate 'tr-x-icu'
    city: string
}
```

A value that does not fit the column is an `INVALID_QUERY`, a `400` in the REST API: `Invalid inet`.

A text in a column type that is no text, such as `INET` or `UUID`, can be compared, sorted and listed, but not searched with `$regex`: that is a `400`, too, and [`/meta`](/http/meta) names the accepted operators.

## Column types {#type-mapping}

| In the model                                                  | In the table                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `string`                                                      | `TEXT`                                                                                                 |
| … with `@expect.maxLength 50`                                 | `VARCHAR(50)`                                                                                          |
| … as primary key, or with a default                           | `VARCHAR(255)`                                                                                         |
| … with `@db.column.collate 'nocase'`                          | [`CITEXT`](#extensions)                                                                                |
| `string.char`                                                 | `CHAR(1)`                                                                                              |
| `number`                                                      | `DOUBLE PRECISION`                                                                                     |
| `number.int`, `.int8` to `.int64`                             | `INTEGER`; `SMALLINT` for 8 and 16 bits, `BIGINT` for 64                                               |
| `number.int.uint8` to `.uint64`                               | the next larger type, as PostgreSQL has none without a sign: `SMALLINT`, `INTEGER`, `BIGINT`, `BIGINT` |
| `number` with `@db.column.precision 12, 2`                    | `NUMERIC(12,2)`                                                                                        |
| `number` or `long` with `@db.default.increment`               | `BIGINT`, counted by the database                                                                      |
| a date with `@db.default.now`                                 | `BIGINT`, milliseconds since 1970                                                                      |
| a date without it                                             | `DOUBLE PRECISION`, the same number                                                                    |
| `boolean`                                                     | `BOOLEAN`                                                                                              |
| [`decimal`](/api/exact-numbers)                               | `NUMERIC(10,2)`, or the digits of `@db.column.precision`                                               |
| [`long`](/api/exact-numbers)                                  | `BIGINT`                                                                                               |
| nested object                                                 | [a column per field](/api/storage), such as `address__city`                                            |
| lists, `@db.json`                                             | `JSONB`                                                                                                |
| [`@db.search.vector 1536`](./postgresql-search#vector-search) | `vector(1536)`                                                                                         |
| [`db.geoPoint`](/search/geo-search)                           | `geography(Point,4326)`                                                                                |

A text key longer than 255 characters needs `@expect.maxLength`.

## Extensions {#extensions}

Three features use an extension of PostgreSQL. Sync installs it if the database user may do that:

| Feature                                | Extension                        | If it cannot be installed                                          |
| -------------------------------------- | -------------------------------- | ------------------------------------------------------------------ |
| `@db.column.collate 'nocase'`          | `citext`, part of PostgreSQL     | the sync of the table fails                                        |
| [Vector search](/search/vector-search) | `pgvector`, installed separately | vectors are stored as `JSONB`. Searching throws                    |
| [Geo search](/search/geo-search)       | `PostGIS`, installed separately  | points are stored as `JSONB`. Searching throws `GEO_NOT_SUPPORTED` |

If your user may not install extensions, let an administrator run `CREATE EXTENSION citext`, `vector` or `postgis` once in this database. That is enough: your models stay as they are, and the next sync changes stored `JSONB` columns.

## Limits

- **Foreign keys** are checked, but have no index. If you filter or load by them, add [`@db.index.plain`](/api/indexes).
- **`first` and `last`** of a column that PostgreSQL cannot order, such as `CITEXT` or `UUID`, hold [a whole group](/api/first-last) in memory. Avoid them for very large groups.
- **A view with the [first row of a join](/views/joins#first-row-joins)** puts empty values first. An index from `@db.index.plain` does not serve this order, so PostgreSQL sorts for each row. For a large table create the index yourself, for example `CREATE INDEX ON orders ("customerId", "shippedAt" NULLS FIRST, id NULLS FIRST)`. Sync leaves it alone.
- **Your own SQL** takes at most 65,535 values per statement. Lists that you pass to `insertMany()` are split for you.

## Next steps

- [Schema Changes on PostgreSQL](./postgresql-schema)
- [Full-Text and Vector Search on PostgreSQL](./postgresql-search)
- [What Differs Between Databases](./differences)

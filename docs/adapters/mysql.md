---
outline: deep
---

# MySQL

<!--@include: ../_experimental-warning.md-->

The MySQL adapter (`@atscript/db-mysql`) connects your `.as` models to MySQL and MariaDB databases via the `mysql2` driver. MySQL offers wide hosting availability, native FULLTEXT indexes for text search, and in-place column modification through `ALTER TABLE MODIFY COLUMN`. Vector search does not run on current MySQL or MariaDB servers — see [Vector Support](#vector-support-mysql-9-0).

## Installation

```bash
pnpm add @atscript/db-mysql mysql2
```

`mysql2` 3.25 or later is an optional peer dependency. The adapter dynamically imports it when the driver is first used.

## Setup

### Driver and Adapter

Create a `Mysql2Driver` with your connection details, then wrap it in a `MysqlAdapter` factory via `DbSpace`:

```typescript
import { DbSpace } from "@atscript/db";
import { MysqlAdapter, Mysql2Driver } from "@atscript/db-mysql";

const driver = new Mysql2Driver({
  host: "localhost",
  port: 3306,
  user: "root",
  password: "password",
  database: "myapp",
});
const db = new DbSpace(() => new MysqlAdapter(driver));
```

`Mysql2Driver` accepts three input forms:

```typescript
// Connection URI string
const driver = new Mysql2Driver("mysql://root:pass@localhost:3306/mydb");

// Pool options object
const driver = new Mysql2Driver({
  host: "localhost",
  user: "root",
  database: "mydb",
  waitForConnections: true,
  connectionLimit: 10,
});

// Pre-created mysql2/promise Pool instance — the driver passes its row
// parsing with every query (see Driver Type Casting)
import mysql from "mysql2/promise";
const pool = mysql.createPool({ host: "localhost", database: "mydb" });
const driver = new Mysql2Driver(pool);
```

### TLS and `caching_sha2_password` {#tls}

MySQL 8 and later authenticate with `caching_sha2_password` by default, and `mysql2` refuses that login over a connection without TLS unless the server has the password cached: it fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Connect over TLS — the `ssl` option goes straight to `mysql2`, which ships the Amazon RDS certificates:

```typescript
const driver = new Mysql2Driver("mysql://user:pass@host:3306/mydb?ssl=Amazon%20RDS");

// any other server: its CA certificate
const driver = new Mysql2Driver({
  host: "db.example.com",
  user: "app",
  password: "secret",
  database: "mydb",
  ssl: { ca: fs.readFileSync("./server-ca.pem") },
});
```

On a trusted network — a local development container — `allowPublicKeyRetrieval: true` accepts the server's key without TLS.

### View reads skip unused joins {#view-join-pruning}

A read of a managed view skips the `left` joins it does not need — MySQL never removes an unused outer join on its own, so a view's `COUNT(*)` otherwise probes every joined table per row. See [Unused joins are skipped](/views/querying-views#performance-unused-joins-are-skipped) for the rules; opt out with `new MysqlAdapter(driver, { viewJoinPruning: false })` or `createAdapter(uri, { viewJoinPruning: false })`.

### Strict mode per session {#strict-mode}

The driver appends `STRICT_TRANS_TABLES` to the session `sql_mode` of every connection its pool opens (the server's own modes stay; a session that already has `STRICT_TRANS_TABLES` or `STRICT_ALL_TABLES` is left alone). A server with a non-strict default — Amazon RDS for MySQL defaults to `NO_ENGINE_SUBSTITUTION` — therefore rejects a missing `NOT NULL` value, an out-of-range number and an over-long string, in plain inserts and in [ignore mode](#insert-ignore) alike, instead of storing a coerced default. Pass `strictMode: false` as the second argument to keep the server's `sql_mode`:

```typescript
const driver = new Mysql2Driver("mysql://root:pass@localhost:3306/mydb", { strictMode: false });
// createAdapter(uri, { strictMode: false, ...poolOptions }) does the same
```

For a `Pool` you create yourself the driver adds the statement to connections the pool opens after the driver is constructed, and to a connection it opened earlier the first time that connection is acquired — so a pool warmed before the driver existed ends up uniformly strict. A custom `TMysqlDriver` is not touched — set the mode in your own connection init.

### Session time zone {#session-time-zone}

The adapter writes and reads the times of `TIMESTAMP` and `DATETIME` columns as UTC text, so the MySQL session should be in UTC. Amazon RDS is by default; a server you install takes the zone of its machine. In a session of another zone

- a time the server fills in (`@db.default.now`, `@db.mysql.onUpdate`) reads back shifted by the zone's offset;
- writing a time to a `TIMESTAMP` column fails when it falls in the hour a clock change skips.

When the `DbSpace` has a logger, the adapter logs one warning about such a session, at the first insert or schema sync. Set the server's default zone to UTC (`default-time-zone = '+00:00'`), or let the driver set it for its own connections:

```typescript
const driver = new Mysql2Driver("mysql://root:pass@localhost:3306/mydb", { utcSession: true });
// createAdapter(uri, { utcSession: true, ...poolOptions }) does the same
```

`utcSession` is off by default, because a table that already has data needs a look first.

#### Existing data

A change of the session zone, on the server or with `utcSession`, changes how some stored times read. It depends on the column and on who wrote the value:

| Column                                          | Written by atscript-db (your app's value)                        | Filled in by MySQL                                              |
| ----------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| `TIMESTAMP`                                     | reads shifted from now on: `CONVERT_TZ(col, '+00:00', '<zone>')` | was shifted, reads right: leave it                              |
| `DATETIME`                                      | reads right: leave it                                            | was shifted and stays so: `CONVERT_TZ(col, '<zone>', '+00:00')` |
| a number (`number.timestamp` without a default) | reads right                                                      | reads right                                                     |

`<zone>` is the zone the sessions had. One column can hold both kinds of value:

- `number.timestamp.updated`: MySQL fills it on insert, atscript-db writes it on every update. Convert only rows that have been updated, for example those where it differs from a `createdAt` of the same precision that MySQL filled in.
- a field with `@db.default.now` that your app sometimes sets itself: only your app can tell the rows apart.

Try the conversion with a `SELECT` before you update anything, and keep a backup. **`CONVERT_TZ` returns `NULL`, without an error, for a zone name the server does not know** (a server without MySQL's time zone tables knows none), so an `UPDATE` without the last line below would empty the column:

```sql
SET time_zone = '+00:00';
UPDATE orders SET paidAt = CONVERT_TZ(paidAt, '+00:00', 'America/New_York')
WHERE CONVERT_TZ(paidAt, '+00:00', 'America/New_York') IS NOT NULL;
```

An offset such as `'-05:00'` needs no tables, but is right only for a zone without clock changes. If the table has a column with `@db.mysql.onUpdate`, add `touchedAt = touchedAt` for it to the `SET`, or MySQL sets it to the current time.

A custom `TMysqlDriver` is not touched — set the zone in your own connection init.

### Convenience Helper

For quick setup, use the `createAdapter` shortcut that creates both the driver and `DbSpace` in one call:

```typescript
import { createAdapter } from "@atscript/db-mysql";

const db = createAdapter("mysql://root:pass@localhost:3306/mydb");
```

You can pass additional pool options as the second argument:

```typescript
const db = createAdapter("mysql://localhost:3306/mydb", { connectionLimit: 20 });
```

### Plugin Registration

To use MySQL-specific annotations (`@db.mysql.*`), register the plugin in your Atscript configuration:

```typescript
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";
import { MysqlPlugin } from "@atscript/db-mysql/plugin";

export default {
  plugins: [ts(), dbPlugin(), MysqlPlugin()],
};
```

`dbPlugin()` is **required** — it registers all portable `@db.*` annotations. The MySQL plugin (`MysqlPlugin()`) is optional and only needed if you use `@db.mysql.engine`, `@db.mysql.charset`, `@db.mysql.collate`, `@db.mysql.unsigned`, `@db.mysql.type`, or `@db.mysql.onUpdate`. See [Setup](/guide/setup) for full configuration details.

## MySQL-Specific Annotations

These annotations opt into MySQL-specific behavior. Files using only portable `@db.*` annotations remain adapter-agnostic.

| Annotation                      | Level            | Purpose                                                                                                                                                                                                                                   |
| ------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.mysql.engine "ENGINE"`     | Interface        | Storage engine (default: `InnoDB`) — any engine the server has, e.g. `MyISAM`, `ARCHIVE`, `Aria`                                                                                                                                          |
| `@db.mysql.charset "CHARSET"`   | Interface, Field | Character set (default: `utf8mb4`) — any character set the server has, e.g. `latin1`, `cp1251`. Without `@db.mysql.collate` the set's own default collation applies; on a field, the column gets `CHARACTER SET` (character columns only) |
| `@db.mysql.collate "COLLATION"` | Interface, Field | Native MySQL collation (overrides portable `@db.column.collate`)                                                                                                                                                                          |
| `@db.mysql.unsigned`            | Field            | Unsigned integer modifier                                                                                                                                                                                                                 |
| `@db.mysql.type "TYPE"`         | Field            | Override the native column type (e.g., `"MEDIUMTEXT"`)                                                                                                                                                                                    |
| `@db.mysql.onUpdate "EXPR"`     | Field            | ON UPDATE expression: `"CURRENT_TIMESTAMP"`, optionally with a precision (`"CURRENT_TIMESTAMP(3)"`)                                                                                                                                       |

Example:

```atscript
@db.mysql.engine "InnoDB"
@db.mysql.charset "utf8mb4"
@db.table "users"
export interface User {
  @meta.id
  @db.default.increment
  id: number.int

  @db.mysql.collate "utf8mb4_turkish_ci"
  name: string

  @db.mysql.unsigned
  age: number.int

  @db.mysql.type "MEDIUMTEXT"
  bio: string

  @db.default.now
  @db.mysql.onUpdate "CURRENT_TIMESTAMP"
  updatedAt: number.timestamp
}
```

The editor completes the common engines and character sets, but the lists are not closed: write any name your server provides. A name that is not a bare identifier (`"Inno DB"`, `"utf-8"`) fails the build; a name the server does not know fails the schema sync with MySQL's own error (`Unknown storage engine`, `Unknown character set`) — MySQL replaces an unknown engine silently only when `NO_ENGINE_SUBSTITUTION` is off in its `sql_mode`. Engine and character-set names are compared case-insensitively, so `"innodb"` matches the server's `InnoDB` and causes no `ALTER`.

`@db.mysql.onUpdate` takes `CURRENT_TIMESTAMP` (or its synonyms `NOW()`, `LOCALTIMESTAMP`, `LOCALTIME`), with an optional precision 0–6; anything else fails the build. Without a precision the clause takes the column's own (see [Fractional seconds](#fractional-seconds)); a written precision must match the column's — `CURRENT_TIMESTAMP(3)` on a `TIMESTAMP(3)` / `DATETIME(3)` column — or MySQL refuses the column at sync.

## Type Mapping

| Atscript Type                         | MySQL Type                                | Notes                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `string`                              | `TEXT`                                    | `VARCHAR(N)` when `@expect.maxLength` is set; `VARCHAR(255)` for PKs, fields with a default other than `uuid` and [foreign-key columns](#string-foreign-keys) |
| `string` with `char` tag              | `CHAR(1)`                                 |                                                                                                                                                               |
| `string` with maxLength > 65535       | `LONGTEXT`                                |                                                                                                                                                               |
| `number`                              | `DOUBLE`                                  |                                                                                                                                                               |
| `number` (integer tags)               | `TINYINT` / `SMALLINT` / `INT` / `BIGINT` | Based on int8/int16/int32/int64 tags                                                                                                                          |
| `number` with `@db.mysql.unsigned`    | `INT UNSIGNED` / `BIGINT UNSIGNED` / etc. | Appends `UNSIGNED` to the integer type                                                                                                                        |
| `number` with `@db.column.precision`  | `DECIMAL(p,s)`                            |                                                                                                                                                               |
| `number` with `@db.default.increment` | `BIGINT`                                  | `AUTO_INCREMENT`                                                                                                                                              |
| `number` with `@db.default.now`       | `TIMESTAMP`                               | `DEFAULT CURRENT_TIMESTAMP`; whole seconds — see [Fractional seconds](#fractional-seconds)                                                                    |
| `boolean`                             | `TINYINT(1)`                              | Stored as `0` / `1`                                                                                                                                           |
| `decimal`                             | `DECIMAL(p,s)`                            | Defaults to `DECIMAL(10,2)`; read and compared exactly — see [Exact numbers](#exact-numbers)                                                                  |
| `long`                                | `BIGINT`                                  | `AUTO_INCREMENT` with `@db.default.increment`; `BIGINT UNSIGNED` with `@db.mysql.unsigned`                                                                    |
| Nested objects                        | Flattened `__` columns                    | `address.city` becomes `address__city`                                                                                                                        |
| `T \| null`                           | The column of `T`, nullable               | Unions of objects are flattened; see [Nullable and Union Fields](/api/storage#unions)                                                                         |
| `@db.json`                            | `JSON`                                    | Stored as a single JSON column; descendant paths are not queryable (400)                                                                                      |
| Arrays                                | `JSON`                                    | Same — select the column as a whole; filters accept only `$exists`                                                                                            |
| `@db.default.uuid`                    | `CHAR(36)`                                | Generated client-side via `crypto.randomUUID()`; `VARCHAR(N)` with `@expect.maxLength` — see [uuid columns](#uuid-columns)                                    |
| `@db.search.vector`                   | `VECTOR(N)`                               | On MySQL 9 and later and on every MariaDB server; `JSON` on MySQL 8 — see [Vector Support](#vector-support-mysql-9-0)                                         |
| `db.geoPoint`                         | `POINT SRID 4326`                         | Native geographic point. See [Geo Search](/search/geo-search)                                                                                                 |

To filter, sort or group by a leaf inside a `@db.json` column, expose it as a [typed view field](/views/#reading-json-leaves).

### Exact numbers: `decimal` and `long` {#exact-numbers}

Both are strings in JS and exact on MySQL ([the shared rules](/api/tables#exact-numbers)):

- **A `decimal` reads mysql2's own text**, at the column's scale: `"12.50"` written to a `DECIMAL(10,2)` reads `"12.50"`. Every digit is kept — `DECIMAL` is not read through a JS number (which would round past 15 significant digits). An `avg` reads with MySQL's scale (`"2.0000"`); compare decimals by value, not as strings.
- **A `long` is a `BIGINT`**, exact over the whole 64-bit range; `sum` is exact (a `DECIMAL`) and `avg` is a decimal. Generated `AUTO_INCREMENT` ids of a long key read as text, exact past 2^53, multi-row inserts included.
- **Comparands are bound by value.** MySQL compares a quoted string with a `DECIMAL` or `BIGINT` as a double, which would match a 20-digit decimal's or a large long's neighbours. A decimal is therefore sent as an exact numeric literal (`amount > 12345678901234567.88`, built only from a validated plain number) and a long as an unquoted integer — in filters, `$in`, writes and [`$having`](/api/aggregation#decimal-aggregates).
- **A `number` stays a JS number**: a `number` column stored as `DECIMAL` (`@db.column.precision`, a `@db.mysql.type` override), a view's `number` column and a `number` aggregate (a `sum` of integers is a `DECIMAL`) are converted from the text; other `number` columns are read as mysql2 returns them.

### uuid columns {#uuid-columns}

A string field with `@db.default.uuid` is `CHAR(36)` — as a primary key, a unique key or a plain column — and so is every `@db.rel.FK` column that references it (composite keys and `@db.rel.via` junction keys included). `@expect.maxLength` makes it `VARCHAR(N)`, and `@db.mysql.type` overrides both.

A schema sync that changes the type of such a key column (adding or removing `@expect.maxLength`, say) changes it in place, together with the foreign-key columns that reference it:

- The foreign keys over a changing column are dropped first and re-created after, with their names and `ON DELETE` / `ON UPDATE` rules. They are re-created also when the change fails. A constraint that cannot be re-created makes the sync fail, and the error names it with the `ALTER TABLE … ADD CONSTRAINT` statement that restores it.
- While a foreign key is dropped, writes to the referencing table are not checked against the key, and the rows written meanwhile are not checked when it is re-created. Sync while the tables are not being written, or check those rows afterwards.
- When a foreign key would not fit the new type — its other column is not changed by the sync, say a table outside it — nothing is dropped, and MySQL refuses the change.
- MySQL rebuilds each table whose columns change, so writes to a large table wait until its rebuild is done. Re-creating the foreign keys rebuilds nothing.
- Once a column is `CHAR(36)`, a write of a longer value into it fails (under strict mode, the driver's default).
- A stored value longer than the new type allows fails the sync of that table: the entry is an `error`, and no value is cut. Shorten or remove such values and sync again.

`CHAR` drops trailing spaces: a stored id that ends in spaces loses them in a change to `CHAR(36)`, and two ids that differ only in trailing spaces collide in a unique key or the primary key, failing the sync of that table.

### Foreign keys over string columns {#string-foreign-keys}

A MySQL foreign key needs both of its sides indexed in full, and a `TEXT` column can only be indexed by a prefix. So both string columns of a foreign key are `VARCHAR`:

- the referenced field — any string field a `@db.rel.FK` of any table points at, its own table included (the primary key already is): `VARCHAR(N)` from its `@expect.maxLength`, `CHAR(36)` with `@db.default.uuid` (see [uuid columns](#uuid-columns)), else `VARCHAR(255)`;
- the `@db.rel.FK` column: the referenced column's type and its character set and collation — the column's own `@db.mysql.charset` / `@db.mysql.collate` / `@db.column.collate`, else its table's when it differs from the referencing table's. MySQL refuses a string foreign key whose sides differ in either, so a foreign-key column's own declarations are not used (schema sync logs a warning when it has some).

The same holds for composite foreign keys and for the keys of a `@db.rel.via` junction. A string field nothing references keeps `TEXT` — a unique index on it takes a `(255)` prefix (see [Limitations](#limitations)).

```atscript
@db.table 'categories'
export interface Category {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'category_slug_idx'
    slug?: string            // VARCHAR(255): Article references it
}

@db.table 'articles'
export interface Article {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK 'category'
    categorySlug?: Category.slug   // VARCHAR(255), FOREIGN KEY … REFERENCES `categories` (`slug`)
}
```

The referenced side is known from the tables of the `DbSpace`: sync the referencing and the referenced tables together (schema sync of all your models does). Creating tables one by one with `ensureTable()` needs every table registered first — call `getTable()` for each before the first `ensureTable()`.

When a string field gains its first reference, schema sync changes its `TEXT` column to `VARCHAR(255)` (`VARCHAR(N)` with `@expect.maxLength`) in place. Under the [strict conversions](#strict-conversions) that change fails while a stored value is longer than the new length: declare a large enough `@expect.maxLength` on the field first.

When the last reference goes — the `@db.rel.FK` is removed, or the referencing table is — the column maps back to `TEXT`: schema sync drops the constraint (or the table) first, changes the column, and re-creates its indexes with the `(255)` prefix. Dropping a foreign key also drops the index MySQL created for it. MySQL also requires an index on the referenced column — make it the primary key or give it `@db.index.unique` — and a key longer than 768 characters (`@expect.maxLength` above that on `utf8mb4`) gets a prefix index and cannot be referenced.

### Unsigned Integers

MySQL supports unsigned integer types natively. Use `@db.mysql.unsigned` or unsigned primitive tags to produce the appropriate column type:

| Atscript Tag      | MySQL Type          |
| ----------------- | ------------------- |
| `uint8` / `byte`  | `TINYINT UNSIGNED`  |
| `uint16` / `port` | `SMALLINT UNSIGNED` |
| `uint32`          | `INT UNSIGNED`      |
| `uint64`          | `BIGINT UNSIGNED`   |

These can also be triggered by combining an integer primitive with `@db.mysql.unsigned`:

```atscript
@db.mysql.unsigned
viewCount: number.int   // → INT UNSIGNED
```

## Table Options

MySQL tables support table-level options that control the storage engine, character set, and collation. Defaults are applied automatically:

| Option        | Default              | Annotation                            |
| ------------- | -------------------- | ------------------------------------- |
| Engine        | `InnoDB`             | `@db.mysql.engine`                    |
| Character set | `utf8mb4`            | `@db.mysql.charset`                   |
| Collation     | `utf8mb4_unicode_ci` | `@db.mysql.collate` (interface-level) |

Schema sync detects changes to table options and applies them via `ALTER TABLE`:

```sql
ALTER TABLE `users` ENGINE = MyISAM, CHARACTER SET = latin1, COLLATE = latin1_swedish_ci
```

## FULLTEXT Indexes

MySQL supports native FULLTEXT indexes for text search. Annotate fields with `@db.index.fulltext` to create a FULLTEXT index:

```atscript
@db.table "articles"
export interface Article {
  @meta.id
  id: string

  @db.index.fulltext "search_idx"
  title: string

  @db.index.fulltext "search_idx"
  body: string
}
```

Multiple fields sharing the same index name are combined into a composite FULLTEXT index. The `search()` API generates `MATCH ... AGAINST` queries in natural language mode:

```typescript
const results = await articles.search("database optimization", {
  filter: { published: true },
  controls: { $limit: 20 },
});
```

This produces:

```sql
SELECT * FROM `articles`
WHERE `published` = ? AND MATCH(`title`, `body`) AGAINST(? IN NATURAL LANGUAGE MODE)
```

`@db.index.fulltext.match "all"` searches `IN BOOLEAN MODE` with every word required (`+word`; a `"phrase"` stays one required phrase; `word*` stays a required prefix, whatever its length; a `|` group of [alternatives](/search/#alternatives) is one required group of optional words, `+(cough* coughing)`). The text is split into words as InnoDB's full-text parser splits it: a word is a run of letters, numbers (`²` and `½` too), combining marks and `_`, and every other character — punctuation, apostrophes, the user's own boolean operators — separates words, so `the, quick` searches `the` and `quick`, and `O'Brien` searches `O` and `Brien`. MySQL's character table for this dates from Unicode 5.0 and covers only the Basic Multilingual Plane: characters outside it (emoji, `𝐀`) and characters added to Unicode later separate words too. Words shorter than 3 characters and InnoDB's default stop words (`the`, `is`, `on`, …) stay optional, because the server does not index them (a phrase made only of such words too); with a larger `innodb_ft_min_token_size` or a custom stop-word list a required word the server skips can still make the search match nothing. `@db.index.fulltext.language` has no effect: `FULLTEXT` has no per-index language, and schema sync logs a warning. See [Language and term matching](/search/#language-and-match).

**Weights and snippets**: MySQL ignores the weight of `@db.index.fulltext` (`FULLTEXT` has no per-column weight; the relevance is MySQL's own), and it has no highlighter: [`$snippet`](/search/snippets) is refused with `NOT_SUPPORTED`.

**Integer members** cannot live in a FULLTEXT index (MySQL error 1283) and are left out of it; they are matched by number instead — the exact number, or the ranges of a [`'prefix'`](/search/#integer-prefix) member (`` `code` BETWEEN ? AND ? ``). A text-only search keeps the shape above (MySQL's relevance order applies). When the whole search term is a whole number and the table has a primary key, the adapter combines each arm's access path as a primary-key set, because an `OR` next to `MATCH` would force a full scan:

```sql
SELECT * FROM `tickets`
WHERE `id` IN (SELECT `id` FROM (
  SELECT `id` FROM `tickets` WHERE MATCH(`title`) AGAINST(? IN NATURAL LANGUAGE MODE)
  UNION SELECT `id` FROM `tickets` WHERE `ref_no` = ?
) AS `_atscript_search`)
```

A composite key uses a row-value `IN`; a table without a primary key falls back to a plain `OR`. Without a `$sort` the result is ordered explicitly: integer hits first, then `MATCH … AGAINST` relevance, then the primary key — also in the `UNION` form. With `$rank: false` `MATCH` only filters and the order is the primary key — see [Unranked search](/search/#unranked). `getSearchIndexes()` lists the index under its declared name (the `atscript__fulltext__<name>` key is an alias). An index of integer members only creates no FULLTEXT index. See [Text Search — Integer fields](/search/#integer-fields).

::: info FULLTEXT column ordering
MySQL FULLTEXT indexes do not support explicit column ordering. Atscript omits the ASC/DESC modifiers for FULLTEXT index fields automatically.
:::

## Vector Support {#vector-support-mysql-9-0}

::: warning Vector search does not run on current MySQL or MariaDB servers
The adapter's search query computes the distance with `VEC_DISTANCE_COSINE()` / `VEC_DISTANCE_EUCLIDEAN()`, which only MariaDB has, over `STRING_TO_VECTOR()`, which only MySQL has, so it fails on every server. Use [PostgreSQL](./postgresql), [SQLite](./sqlite) or [MongoDB](./mongodb) for vector search.
:::

What a `@db.search.vector` field does on each server:

| Server                 | Column (schema sync)                                      | Writing a vector | `vectorSearch()`                                    |
| ---------------------- | --------------------------------------------------------- | ---------------- | --------------------------------------------------- |
| MySQL 8.x              | `JSON`                                                    | Works            | Refused (400): `Vector search requires MySQL 9.0+`  |
| MariaDB 10.x to 11.6   | `VECTOR(N)` — fails: these versions have no `VECTOR` type | —                | —                                                   |
| MySQL 9.0 and later    | `VECTOR(N)`                                               | Does not work    | Fails: MySQL has no `VEC_DISTANCE_*` functions      |
| MariaDB 11.7 and later | `VECTOR(N)`                                               | Does not work    | Fails: MariaDB has no `STRING_TO_VECTOR()` function |

- **Column type.** The adapter creates `VECTOR(N)` when `SELECT VERSION()` starts with 9 or a higher number — every MariaDB release does (`10.11.6-MariaDB`) — and `JSON` otherwise, that is on MySQL 8. It creates no vector index.
- **Writes.** The adapter sends a vector as JSON text. A `VECTOR` column holds binary float32 values and takes text only through a conversion function (`STRING_TO_VECTOR()` on MySQL, `VEC_FromText()` on MariaDB), which the adapter does not call, so a vector cannot be stored in a `VECTOR(N)` column.
- **Distance functions.** MySQL's only vector distance function, `DISTANCE()`, is available on MySQL HeatWave on OCI and MySQL AI, not in the Community or Commercial servers. MariaDB has `VEC_DISTANCE_EUCLIDEAN()` and `VEC_DISTANCE_COSINE()`, and no dot-product distance.
- **`isVectorSearchable()`** reports `true` on MySQL 9 and later and on MariaDB, once the adapter has read the version (at schema sync or the first search), although the search fails there.
- **`dotProduct`** indexes are refused with `DbError("INVALID_QUERY")` (HTTP 400) before any query runs, on MySQL 9 and later and on MariaDB.
- **Storing embeddings without searching them:** declare the field `number[]` without `@db.search.vector`. It is a `JSON` column on every server.

## In-Place Column Modification

The MySQL adapter sets `supportsColumnModify = true`, allowing column type changes, nullable changes, and default value changes to be applied in-place via `ALTER TABLE MODIFY COLUMN`:

```sql
ALTER TABLE `users` MODIFY COLUMN `age` INT UNSIGNED NOT NULL
```

This means most schema changes do not require full table recreation. You only need `@db.sync.method 'recreate'` for rare structural changes that MySQL cannot handle in-place (e.g., reordering primary key columns).

### Conversions are strict {#strict-conversions}

Schema sync runs the statements that convert stored values — `MODIFY COLUMN`, the `NULL` backfill before `NOT NULL`, the primary-key rebuild and the `@db.sync.method 'recreate'` copy — with `STRICT_ALL_TABLES` added to the session `sql_mode`, and restores the session's previous mode afterwards. A value that does not convert fails the sync as an `error` entry and the table keeps its data:

- changing `code: string` to `code: number` fails on a stored `'abc'`;
- lowering `@expect.maxLength` below a stored value fails with `Data too long`.

A number or text column that becomes a `TIMESTAMP` / `DATETIME` (a field gaining `@db.default.now`, such as `number.timestamp` → `number.timestamp.created`) holds epoch milliseconds, which `MODIFY COLUMN` would read as `YYYYMMDDhhmmss`. The sync converts it through a temporary column instead: each value becomes the UTC datetime the adapter writes for it (in a text column, a value that is not a number is read as a datetime, as `MODIFY COLUMN` would) (milliseconds dropped unless the column has fractional seconds), the old column is dropped and the new one takes its name and position. A value the type cannot hold (a `TIMESTAMP` before 1970-01-01 00:00:01 or after 2038-01-19 UTC), or a drop the engine refuses (a foreign key on the column, a unique index it would leave with duplicates), fails the sync with the old column kept. A column that is part of the primary key before and after the sync is not converted: the table's sync fails before any DDL — convert it manually. A column entering or leaving the key in the same sync is converted (before the key swap / after it).

This does not depend on the server: on a server whose `sql_mode` is not strict — Amazon RDS for MySQL defaults to `NO_ENGINE_SUBSTITUTION` — the sync fails the same way. Clean or migrate such values before changing the type. Your application's own connections are strict too ([Strict mode per session](#strict-mode)); with `strictMode: false` they keep the server's `sql_mode`.

### Column definitions

`CREATE TABLE`, `ADD COLUMN` and `MODIFY COLUMN` all render a column through one definition builder, so a `MODIFY` never silently resets an attribute it did not mention:

- **No model default → no `DEFAULT` clause.** `DEFAULT NULL` is never emitted (it is the implicit default of a nullable column, and `NOT NULL DEFAULT NULL` is MySQL error 1067). Removing a `@db.default` from a required column renders as `MODIFY COLUMN … NOT NULL` without a `DEFAULT`.
- **Required column added to a populated table** gets an invented, **type-aware** default so existing rows can be filled — `0` for numeric, `''` for `VARCHAR`/`CHAR`, `('')` for `TEXT`/`BLOB`, `('{}')` for `JSON`, `(ST_SRID(POINT(0, 0), 4326))` for geometry, `CURRENT_TIMESTAMP` for `TIMESTAMP`/`DATETIME` — followed immediately by `ALTER TABLE … ALTER COLUMN … DROP DEFAULT`, so the live column ends in the canonical "no default" state whatever the `sql_mode`.
- **Nullable → `NOT NULL`** backfills existing `NULL`s first (`UPDATE … SET col = <model default or type default> WHERE col IS NULL`) — strict `sql_mode` would otherwise reject the `MODIFY`.
- **Several changes on one column** (type + nullability + default) collapse into **one** `MODIFY COLUMN` carrying the full definition — `DEFAULT`, `COLLATE` and `ON UPDATE` are preserved.
- **Expression defaults** — `TEXT`/`BLOB`/`JSON`/geometry columns can only carry a default in the expression form `DEFAULT ('…')`, which requires **MySQL ≥ 8.0.13** (MariaDB ≥ 10.2.1). Older servers cannot default those types at all.
- **Primary-key change** on an empty table is one statement: `ALTER TABLE … MODIFY <new key columns> NOT NULL[, MODIFY <demoted column without AUTO_INCREMENT>], DROP PRIMARY KEY, ADD PRIMARY KEY (…)`. The primary key is introspected from the `PRIMARY` constraint, not from `COLUMN_KEY = 'PRI'` (which MySQL also reports for the first `NOT NULL UNIQUE` index of a key-less table).
- **`AUTO_INCREMENT` is never emitted by `ADD COLUMN`.** MySQL only accepts it together with a key in the same statement, so an increment column joining the key is added as a plain `NOT NULL` column, its `MODIFY` is left to the key rebuild, and the rebuild statement above declares `AUTO_INCREMENT` together with `ADD PRIMARY KEY`. There is no temporary helper index; a `--safe` run (rebuild skipped) therefore leaves a valid schema and the next executing run completes the swap. A `@db.default.increment` column that is not a key column consequently gets no `AUTO_INCREMENT` when added to an existing table (the compiler warns about `@db.default.increment` without `@meta.id`).

Under `explicit_defaults_for_timestamp = OFF` a required `TIMESTAMP` column without a model default (only reachable through `@db.mysql.type "TIMESTAMP"`) receives an implicit `CURRENT_TIMESTAMP` default from the server, which the diff then reports as a default change on every run — declare `@db.default.now` on such columns.

## Driver Type Casting

`Mysql2Driver` installs a custom `typeCast` and a few pool defaults so query results are predictable JS values, not driver-default strings:

- **`TIMESTAMP` / `DATETIME` → `number`** (epoch milliseconds). Reads parse the UTC datetime string back to a number, fractional seconds included; writes accept epoch ms and emit `'YYYY-MM-DD HH:MM:SS'`, plus `.fff` on a column with fractional seconds (see below).
- **`DECIMAL` / `NEWDECIMAL` → their exact text** (whatever a pool's `decimalNumbers`). See [Exact numbers](#exact-numbers).
- **`timezone: '+00:00'`** is set on the pool: mysql2 writes a `Date` parameter as UTC. The zone of the MySQL session is another setting, see [Session time zone](#session-time-zone).
- **`jsonStrings: true`** (and the same in the `typeCast`) — `JSON` columns come back as text, as on MariaDB, and atscript-db parses them, so a JSON value that is a string stays a string. The read does not make mysql2 print its `JSON column … is interpreted as BINARY` console warning for JSON read through a view column or a JSON expression.
- **`supportBigNumbers: true`**, **`bigNumberStrings: false`** — `BIGINT` values within `Number.MAX_SAFE_INTEGER` come back as `number`; out-of-range values come back as **`string`** (preserves full precision without truncation). Counts and ids stay numbers, and a `long` field reads as its text either way. For exact 64-bit values in your model, declare `long` rather than a `number`.

If you pre-create your own `mysql2/promise` `Pool` and pass it to `Mysql2Driver`, the driver passes its `typeCast` and `supportBigNumbers: true` with every query — mysql2 takes both per query over the pool's own settings — so rows read as above: a `long` beyond 2^53 is never rounded, a `DECIMAL` never becomes a float, JSON is text. Keep the pool's `bigNumberStrings` off, so counts and ids read as numbers.

A custom `TMysqlDriver` receives a `long` parameter as a `bigint` and a `decimal` parameter as an object with `toSqlString()`, the exact numeric literal, in filters, `$in`, `$having` and writes. mysql2's `query()` inlines both; a driver built on `execute()` or on another client must render them itself.

For a last-modified time use `number.timestamp.updated` (or [`@db.onUpdate.now`](/api/defaults#on-update)): atscript-db writes the time in every update it runs, as on the other adapters, and the column gets no `ON UPDATE` clause. Add `@db.mysql.onUpdate "CURRENT_TIMESTAMP"` when updates made outside atscript-db (raw SQL) must set it too — MySQL then also sets it itself whenever a row's values change, an explicit value in the statement winning:

```atscript
@db.default.now
createdAt: number.timestamp

// set by every atscript-db update
updatedAt: number.timestamp.updated

// …and by MySQL for any other UPDATE that changes the row
@db.mysql.onUpdate "CURRENT_TIMESTAMP"
touchedAt: number.timestamp.updated
```

### Fractional seconds {#fractional-seconds}

A `number` with `@db.default.now` is a plain `TIMESTAMP`: whole seconds, and the milliseconds of a value you write are dropped (truncated, never rounded up). For millisecond precision declare the column type:

```atscript
@db.default.now
@db.mysql.type "TIMESTAMP(3)"
createdAt: number.timestamp

@db.mysql.type "DATETIME(3)"
seenAt?: number
```

A `number` field whose `@db.mysql.type` is `TIMESTAMP(n)` / `DATETIME(n)` (with or without `@db.default.now`) is written as a UTC datetime string with `n` fractional digits (up to milliseconds) and read back as epoch ms with its milliseconds. `DEFAULT` and `ON UPDATE` render as `CURRENT_TIMESTAMP(n)`, which MySQL requires for such a column — `@db.mysql.onUpdate "CURRENT_TIMESTAMP"` included; `"CURRENT_TIMESTAMP(3)"` may also be written out. A `@db.mysql.type` that is not a date type (say `BIGINT`) keeps the number as is; with `@db.default.now` its default is the current time in epoch milliseconds (an expression default, MySQL 8.0.13 or later).

A view column over such a column — or its `@db.agg.min` / `@db.agg.max` — is one too ([it has the source column's storage](/views/#what-a-field-reads)): filters bind the UTC datetime string at the source column's precision and calendar buckets use its native form.

## Foreign Key Sync

MySQL InnoDB enforces foreign key constraints natively. The adapter manages FK lifecycle during schema sync:

1. **Before column operations**: Existing FK constraints are dropped to unblock `ALTER TABLE` operations that would otherwise fail due to FK dependencies
2. **After column sync**: FK constraints are re-added based on the current schema definition

Tables are synced parents-first, a foreign-key cycle is created with its inline constraints deferred to the FK pass, removed tables are dropped children-first (`FOREIGN_KEY_CHECKS=0` on a dedicated connection — the same connection `recreateTable` uses for its whole copy-and-swap), and a removed table that an **unmanaged** table still references is reported as an `error` entry instead of being dropped underneath the constraint. If restoring `FOREIGN_KEY_CHECKS=1` fails after a drop, that connection is closed instead of returned to the pool, so no later query runs on it with the checks off. `Mysql2Driver` closes it; a custom driver's connection without `destroy()` can only be released. The same holds for every schema step that changes a session setting: the `sql_mode` restore after a column change or a recreate, and the foreign-key-checks restore after a recreate or after foreign keys are re-created for a type change. When the step and the restore both fail, the step's error is the one thrown. Inside a transaction the step runs on the transaction's connection, which is closed when the transaction ends.

Standalone FK sync is available via `syncForeignKeys()`, which reconciles existing FK constraints against the desired schema — dropping stale constraints and adding missing ones.

When a foreign key constraint is violated, the adapter raises a `DbError` with the appropriate code:

- `CONFLICT` (errno 1062) — duplicate key / unique constraint violation
- `FK_VIOLATION` (errno 1451/1452) — foreign key constraint violation

## Batched Inserts

The `insertMany` method uses multi-row `INSERT INTO ... VALUES (...), (...)` for optimal performance. MySQL has a `max_allowed_packet` limit, so the adapter automatically chunks large batches (~60,000 parameters per chunk):

```typescript
// 10,000 rows with 8 columns = 80,000 params
// Adapter splits into 2 chunks: 7500 rows + 2500 rows
const result = await table.insertMany(largeDataset);
```

All rows within a batch insert are wrapped in a transaction for atomicity. The column list is the union of every row's fields, and a row that omits a column gets its `DEFAULT` (see [Insert Many](/api/crud#insert-many)).

## Calendar Buckets {#calendar-buckets}

[Calendar buckets](/api/calendar-buckets) convert timestamps with `CONVERT_TZ`, which needs two things from the server for zones other than UTC:

- **Time zone tables.** MySQL ships them empty. Load them from the system zoneinfo, and reload after tzdata updates:

  ```bash
  mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root mysql
  ```

  On a managed service, check how it provides named time zones.

- **MySQL 8.0.28 or later, 64-bit.** Earlier versions cannot convert instants after 2038.

`UTC` buckets need neither. The adapter probes each zone once per driver before its first bucket query. When the tables lack the zone or the server cannot convert post-2038 instants, the query fails with `BUCKET_TZ_UNAVAILABLE` (HTTP 501) and a message naming the fix — never with `NULL` or UTC labels:

```
MySQL cannot convert to time zone "Europe/Berlin": its time zone tables are not loaded or lack this zone — load them with mysql_tzinfo_to_sql
```

::: warning Zone tables built from "slim" zoneinfo
Some distributions ship "slim" zoneinfo files that describe DST after 2037 with a rule instead of explicit transitions. `mysql_tzinfo_to_sql` ignores that rule, so the loaded tables have no DST after 2037, and labels of timestamps near local midnight (for `hour` buckets, near any DST change) after 2037 can differ from the other adapters. Load the tables from "fat" zoneinfo if you bucket far-future dates.
:::

## Aggregate Expressions {#aggregate-expressions}

[Arithmetic and `first` / `last`](/api/aggregation#arithmetic-expressions) run in SQL. `first` / `last` need window functions, so **MySQL 8.0+** (the same requirement as per-parent `$with` limits). A double overflow (errno 1690) is `INVALID_QUERY` (`Arithmetic overflow`), not a 500.

## Views

Managed [views](/views/) are created with `CREATE OR REPLACE VIEW`. MySQL has no materialized views: `@db.view.materialized` creates a plain view, always live, and [`refresh()`](/views/querying-views#refreshing-materialized-views) does nothing.

A view whose entry or join target lives in a `@db.schema` (another database) reads it as `` `schema`.`table` ``, and sync drops removed views and tables in their own database.

A [first-row join](/views/#first-row-joins) renders as a correlated scalar subquery in the join's `ON` (no window functions):

```sql
LEFT JOIN `issues` AS `OldestOpenIssue`
  ON `OldestOpenIssue`.`id` = (SELECT `OldestOpenIssue`.`id` FROM `issues` AS `OldestOpenIssue`
      WHERE <condition> ORDER BY `OldestOpenIssue`.`raised_at` ASC, `OldestOpenIssue`.`id` ASC LIMIT 1)
```

It runs once per entry row; an index on the condition's join key plus the order keys (`(ticket_id, raised_at, id)`) keeps each lookup an index scan.

[Computed columns](/views/computed-columns) cast every field and literal operand with `CAST(x AS DOUBLE)` and divide with `NULLIF(divisor, 0)`, so `7 / 2 = 3.5` and division by zero is `NULL`. `DOUBLE` (not `DECIMAL`) avoids `div_precision_increment` rounding. `CAST … AS DOUBLE` needs MySQL 8.0.17+; on MariaDB, plan on 10.4.5 or later for views with computed columns. That is a conservative minimum: it is the release that documents `CAST … AS DOUBLE` / `FLOAT`, and older MariaDB lines are not tested. A result outside the `DOUBLE` range fails the read with `DOUBLE value is out of range`. In a grouped view a computed column over a JSON-extracted dimension reads `MIN(<extract>)` — the value of the group — because `ONLY_FULL_GROUP_BY` rejects an expression over the raw JSON column.

## Derived Columns

A [`@db.column.derived`](/api/storage#derived-columns) field is a `GENERATED ALWAYS AS (…) VIRTUAL` column over `JSON_TYPE()` / `JSON_EXTRACT()` of its source (booleans compare the unquoted value to `'true'`; numbers are `+ 0`). A string leaf maps to `VARCHAR(255)` instead of `TEXT` so a plain or unique index over it needs no key prefix; `@db.column.collate` goes between the type and the generated clause. The definition never carries `NOT NULL` or `DEFAULT`, and in-place `MODIFY COLUMN` is never used on it: a changed extraction is `DROP COLUMN` + `ADD COLUMN` (managed indexes dropped first). Introspection reads `INFORMATION_SCHEMA.COLUMNS.EXTRA` (`VIRTUAL GENERATED` / `STORED GENERATED`, MariaDB included); a `recreateTable` copies every column but the generated ones.

## Relational Predicates {#relational-predicates}

[`$some` / `$none` filters](/api/queries#relational-filters) render as correlated `EXISTS (SELECT 1 FROM … WHERE …)` / `NOT EXISTS` subqueries, in reads and in mutation filters.

**Writes that read their own table.** MySQL refuses an `UPDATE` or `DELETE` whose subquery reads the table being changed (error 1093, `ER_UPDATE_TABLE_USED`) — for example `updateMany` on tickets filtered by `parent=$some(status=open)`, a relation from tickets to tickets. When a predicate at any depth reads the statement's own table, the adapter rewrites the statement to

```sql
UPDATE `tickets` SET … WHERE `key` IN (SELECT * FROM (SELECT DISTINCT `key` FROM `tickets` WHERE <filter>) AS _rfm)
```

which MySQL materializes first. The rewrite needs a primary key; a table without one fails with `REL_FILTER_NOT_SUPPORTED` — `MySQL cannot update or delete "<table>" by a relational predicate that reads the table itself without a primary key`. Reads are never rewritten.

**Indexes.** InnoDB creates an index for every foreign-key constraint, so the foreign-key columns that schema sync constrains — on the `@db.rel.from` side and in `@db.rel.via` junctions — are already indexed. Index them yourself only when the constraint is not managed by schema sync.

## Refused values {#refused-values}

A value of the request that MySQL refuses is `DbError("INVALID_QUERY")` (HTTP 400) with MySQL's message, on reads and writes alike: a number outside its column's range (errno 1264, 1690), text longer than its column (1406), a time a `TIMESTAMP` / `DATETIME` column cannot hold (1292, 1525: `TIMESTAMP` ends in 2038) and a `$regex` pattern MySQL cannot compile. `$inc` and `$mul` on such a date column are refused the same way: set the new time instead.

## Conflict-ignoring inserts {#insert-ignore}

`insertMany(rows, { onConflict: "ignore" })` ([CRUD](/api/crud#insert-ignore)) first sends the chunk as ONE optimistic multi-row `INSERT`, so an all-new batch is a single statement per chunk. Only when that `INSERT` hits a duplicate key (errno 1062 / 1586) does the adapter look up the chunk's primary-key and unique-index values with ONE `SELECT`, skip the rows whose key is already stored, and send the survivors as one more multi-row `INSERT`, so dense duplicates cost three statements per chunk (the failed `INSERT`, the `SELECT`, the survivor `INSERT`). Only if the survivor `INSERT` still collides (a concurrent writer, or a collation-equal value) is the chunk **bisected**: each half is retried, recursively, until a single colliding row is skipped. A chunk that mixes rows with and without an explicit auto-increment primary key is cut into consecutive runs of one kind, one statement per run, executed in input order (so an earlier row wins a unique collision, even under a case-insensitive collation), because MySQL reports only the first generated id and an explicit value above the counter moves it; reported ids are always in input order. Generated ids follow the session's `@@auto_increment_increment`: a multi-row statement of generated ids reads it once per call (one extra `SELECT @@auto_increment_increment`) and reports `first + i * increment`. The adapter deliberately does **not** use `INSERT IGNORE` (it downgrades `NOT NULL`, foreign-key and truncation errors to warnings) or `ON DUPLICATE KEY UPDATE` (a no-op update is indistinguishable from an insert in the affected-rows count). Auto-increment values advance for skipped rows (gaps).

- **Inside a caller's transaction the lookup comes first.** A failed duplicate `INSERT` leaves InnoDB's **shared** lock on the stored row until `COMMIT`; if two transactions ignore-insert the same stored row and then update it, each waits for the other's shared lock and one dies with a deadlock. So when the call joins a transaction you opened (`withTransaction` around it), the adapter first runs the key `SELECT` (a non-locking consistent read — no lock on any stored row), then inserts only the missing rows, sorted by primary key, in one `INSERT`: an all-new batch costs two statements there instead of one. Standalone calls keep the optimistic single `INSERT` (their transaction ends with the call, so the lock is gone before anything else runs). A row committed by another transaction after your transaction's snapshot is invisible to the lookup; its `INSERT` collides, the bisect skips it, and that one row keeps the shared lock.
- **`lockConflicts: true`** ([CRUD](/api/crud#insert-ignore-lock)) additionally locks the stored rows the lookup found: `SELECT <pk> … WHERE <pk> IN (<found keys>) ORDER BY <pk> FOR UPDATE` — by the unique key instead for a row that collided only on a unique index, one statement per key. Only keys that exist are locked, so InnoDB takes record locks and no gap locks (a `FOR UPDATE` on missing keys would take gap locks, and two inserters of the same new key would then deadlock on insert intention). Concurrent callers doing the same queue on those rows. Two limits: a row that collides only at `INSERT` time (committed after your snapshot) keeps the failed `INSERT`'s shared lock, not an exclusive one; and a row deleted after your snapshot still looks stored to the lookup, so it is reported as a conflict (and its key, now missing, is locked with a gap lock). Lock order is ascending per insert chunk.
- **Deadlocks and lock wait timeouts** (errno 1213 / 1205) throw `DbError("DEADLOCK" | "LOCK_TIMEOUT")` with `retryable: true` on every statement and `COMMIT` (the mysql2 error is the `DbError`'s `cause`) — retry the whole transaction ([Transactions](/api/transactions#retrying)). The same applies to the schema-sync statements that run on a connection of their own (column changes and their backfills, the primary-key rebuild, the `recreate` copy, the JSON column copy) and to the drop of a removed table; a metadata lock held by a long transaction is the usual cause there. Inside `syncSchema` such a failure is the table's `error` entry, and the next run retries.
- **Locking reads:** `{ lock: 'update' | 'share', wait? }` renders `FOR UPDATE` / `FOR SHARE` [`NOWAIT` / `SKIP LOCKED`] (MySQL 8). A NOWAIT failure (errno 3572) throws a retryable `LOCK_TIMEOUT` on the read. `withTransaction(fn, { isolation })` runs `SET TRANSACTION ISOLATION LEVEL …` before `START TRANSACTION`. See [Locking reads](/api/transactions#locking-reads).
- **A generated id that collides is an error, not a conflict.** A duplicate on `PRIMARY` for a row that carried no primary key (a generated id, for instance an exhausted `AUTO_INCREMENT`) is rethrown as `CONFLICT`; it is never silently skipped. Duplicates of an explicit key or a unique index are the ignorable ones.
- **`NO_AUTO_VALUE_ON_ZERO`.** When the session `sql_mode` contains it, an explicit `0` / `"0"` primary key is a value, not a request for a generated id. The adapter reads `sql_mode` once per call (only when a row carries such a `0`), on the same connection as the inserts.
- **Strict `sql_mode` is assumed.** Ignore mode — like every write of this adapter — assumes `STRICT_TRANS_TABLES` (the MySQL 8 default) or `STRICT_ALL_TABLES`: a non-strict mode silently coerces a `NOT NULL` violation to the column default instead of failing. `Mysql2Driver` makes every session strict by default ([Strict mode per session](#strict-mode)), so the assumption holds. Only when you opt out with `strictMode: false` (or use another driver) and the adapter has a logger does it warn once per driver — at the first insert or schema sync — if the session `sql_mode` lacks a strict mode.

## Limitations

- **UUID generated client-side** — MySQL's `DEFAULT (UUID())` generates the value server-side, but the adapter cannot retrieve it via `insertId` (which only works for `AUTO_INCREMENT` columns). UUIDs are generated client-side via `crypto.randomUUID()` to ensure the generated ID is immediately available in the insert result
- **No transactional DDL** — DDL statements (`CREATE TABLE`, `ALTER TABLE`, `DROP TABLE`) cause an implicit `COMMIT`. Schema sync operations are not atomic; a failure mid-sync can leave the schema in a partially applied state
- **No RETURNING clause** — MySQL does not support `RETURNING` on INSERT. The adapter uses `insertId` from the result header for auto-increment columns and client-side IDs for everything else
- **`AUTO_INCREMENT` in a composite key must be the first key column** — InnoDB requires an auto-increment column to lead an index, so `(seq, tenantId)` works and `(tenantId, seq)` is refused at sync time (an `error` entry). The generated part is reported in `insertedId` for one-row inserts only; a multi-row insert reports `undefined` for it (see [Composite primary keys](/api/crud#insert-composite-id))
- **Auto-increment gaps in batch inserts** — with `innodb_autoinc_lock_mode=2` (the MySQL 8.0+ default), concurrent inserts may cause gaps in auto-increment sequences during multi-row inserts
- **No native boolean** — booleans are stored as `TINYINT(1)` (`0`/`1`)
- **A column's character set is not compared by schema sync** — a field's `@db.mysql.charset` is written into the column definition when the column is created, and into any `MODIFY COLUMN` that another change of the column triggers. Changing only the annotation on an existing column changes nothing in the database.
- **No vector search** — the search query fails on every current MySQL and MariaDB server, and on MySQL 9 and later and on MariaDB a vector cannot be written; see [Vector Support](#vector-support-mysql-9-0)
- **Key length prefix** — InnoDB limits an index key part to 3072 bytes (`ROW_FORMAT=DYNAMIC`/`COMPRESSED`, the default since 5.7.7), i.e. **768 characters on `utf8mb4`** (1024 on `utf8mb3`, 3072 on `latin1`). The adapter derives the prefix from the **mapped column type**: `VARCHAR(n)`/`CHAR(n)` within the limit get **no prefix**; longer ones get the full limit (`(768)` on utf8mb4); `TEXT`/`BLOB` families always get `(255)`; numeric, `ENUM`, `JSON`, `VECTOR`, geometry and `FULLTEXT` members never get one. The character set is the column's own (`@db.mysql.charset` on the field, a foreign-key column's referenced one), else the table's — a `latin1` `VARCHAR(1000)` is indexed in full. Live indexes whose prefix differs from the rule (`INFORMATION_SCHEMA.STATISTICS.SUB_PART`, with a prefix equal to the column's declared length treated as none) are rebuilt once; a column that changes to a type needing a prefix (a unique string losing its `@expect.maxLength`) has its full indexes dropped before the change and re-created with the prefix. Declare `@expect.maxLength` on unique string fields so they map to `VARCHAR(n)` and are indexed in full; a composite index whose members exceed 3072 bytes in total fails with the engine's `ER_TOO_LONG_KEY` as an `error` entry

## See Also

- [Adapter Overview](./) — feature comparison across all adapters
- [Schema Sync](/sync/) — automatic schema migration
- [CRUD Operations](/api/crud) — create, read, update, delete
- [Vector Search](/search/vector-search) — vector similarity search guide
- [Text Search](/search/) — fulltext search guide

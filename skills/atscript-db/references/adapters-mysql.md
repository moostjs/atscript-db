# adapters-mysql (`@atscript/db-mysql`)

`npm i @atscript/db-mysql mysql2`. MySQL 8 (8.0.28 for everything) and MariaDB 11.4 or newer, without a setting.

```ts
import { createAdapter, Mysql2Driver, MysqlAdapter } from "@atscript/db-mysql";

const db = createAdapter("mysql://user:password@localhost:3306/shop", {
  connectionLimit: 20,
  utcSession: true, // for every new database, see Dates
  ssl: { ca }, // or allowPublicKeyRetrieval: true on your own machine
}); // an address, then options

// own pool or driver options
new DbSpace(() => new MysqlAdapter(new Mysql2Driver(poolOrUrlOrOptions, { utcSession: true })));
```

`strictMode` (default `true`): a value that does not fit is a 400 instead of being cut. Own pool: leave `bigNumberStrings` off.

## Text ignores case AND accents

- **By default `Ann@x` = `änn@x`, and spaces at the end are ignored: in filters, unique indexes and primary keys.**
- Exact for a table: `@db.mysql.collate 'utf8mb4_0900_as_cs'` (a MariaDB without it: `utf8mb4_bin`), **before the table exists**. For a field: `@db.column.collate 'binary'`.
- `'nocase'` ignores accents too.
- `@db.index.unique` on a `string` without `@expect.maxLength` compares only the first 255 characters. Up to 768 with `@expect.maxLength`; longer texts → a unique hash field.
- A text key or a text used by a foreign key is `VARCHAR(255)`: longer is refused unless `@expect.maxLength` says so. Both sides of a text foreign key need the same collation; the referencing field takes it over.

## Dates

- `@db.default.now` (`.created`, `.updated`) → `TIMESTAMP`: **whole seconds**, 1970 to 2038-01-19, outside → 400. Milliseconds: `@db.mysql.type 'TIMESTAMP(3)'`; later dates: no default (`DOUBLE`, everything) or `@db.mysql.type 'DATETIME(3)'`.
- The session must be UTC (`utcSession: true`, also for `asc db sync`), else times set by the server read wrong. Turning it on over existing data changes how old times read: https://db.atscript.dev/adapters/mysql-time#existing-data
- `@db.mysql.onUpdate 'CURRENT_TIMESTAMP'` when other programs write the table.
- Calendar buckets in another zone than UTC need the zone tables: `mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root -p mysql`, else `BUCKET_TZ_UNAVAILABLE` (501). MariaDB: `mariadb-tzinfo-to-sql /usr/share/zoneinfo | mariadb -u root -p mysql`.

## Annotations (`MysqlPlugin()` from `@atscript/db-mysql/plugin`)

`@db.mysql.type`, `@db.mysql.unsigned` (integer types and `long` only), `@db.mysql.collate`, `@db.mysql.charset`, `@db.mysql.engine` (only InnoDB has transactions and foreign keys), `@db.mysql.onUpdate`.

## Sync

- No undo: steps before an error stay; run again after correcting the data. After a failed `'recreate'` the rows may be only in `<table>__tmp_…`: the message says so.
- A new required field without a default gets NO default in the database: an app that does not know it cannot insert. A new required `db.geoPoint` fails: make it optional.
- Type changes in place are strict; fewer digits are rounded silently.
- `@db.column.collate` changes are applied. **`@db.mysql.collate` / `.charset` changes on existing columns are not**: `ALTER TABLE … CONVERT TO CHARACTER SET …` yourself.
- `onDelete` / `onUpdate 'setDefault'` is refused. Cascades deeper than 15 levels too.
- A counted field in a key of several fields must be the first.
- Changing the type of a key used by foreign keys (e.g. to UUID): do it while the app does not write.
- `@db.schema 'x'` = another database on the server; create it yourself.
- `@db.view.materialized` is a normal view.

## Search

- Text: one matching word is enough (`@db.index.fulltext.match 'all'` requires all); no word forms, weights or snippets (`NOT_SUPPORTED`); `tea*` only with `'all'`; words of one or two letters and common English words are not indexed.
- **No vector search on any MySQL or MariaDB**, whatever `isVectorSearchable()` says on MySQL 9. To store vectors: `number[]` WITHOUT `@db.search.vector`.
- Geo: an index only for a required field; optional ones work, but slower.

MariaDB: with `innodb_snapshot_isolation` on (default of newer versions) a transaction over a row that somebody else changed fails with `SERIALIZATION_FAILURE`: retry it, or use `isolation: "read committed"` (waits, as MySQL does). Leave `ONLY_FULL_GROUP_BY` off.

Other limits: a write filtered by rows of the same table (`parent: { $some: … }`) needs a primary key (`REL_FILTER_NOT_SUPPORTED`). Foreign keys have an index.

Docs: https://db.atscript.dev/adapters/mysql , https://db.atscript.dev/adapters/mysql-schema , https://db.atscript.dev/adapters/mysql-time , https://db.atscript.dev/adapters/mysql-search

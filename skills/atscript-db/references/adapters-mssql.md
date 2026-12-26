# adapters-mssql (`@atscript/db-mssql`)

`npm i @atscript/db-mssql mssql` (`mssql` 12+, an optional peer: install it yourself). SQL Server 2022+ and Azure SQL Database; regex, typed JSON leaves, vectors and the Finnish / Hungarian word breakers are used where the server has them (SQL Server 2025, Azure SQL; regex and typed JSON only at compatibility level 170, the default of a new database there).

```ts
import { createAdapter, MssqlAdapter, MssqlDriver } from "@atscript/db-mssql";

const db = createAdapter("mssql://app:secret@localhost:1433/shop", {
  pool: { max: 20 }, // only `pool` ({ max 10, min 0, idleTimeoutMillis }) and `logger`; any other key throws
});
// URL keys: encrypt (default true), trustServerCertificate (false; true for a self-signed local server),
// instanceName, appName, connectTimeout, requestTimeout (ms; default: no limit). sqlserver:// and ADO strings work too.

// own driver: a settings object of mssql (other logins) or your own ConnectionPool;
// a DbSpace `logger` is what shows the warnings about database settings
const driver = new MssqlDriver(urlOrAdoOrConfigOrPool, { pool, logger });
const space = new DbSpace(() => new MssqlAdapter(driver), {
  onClose: () => driver.close(),
  logger: console,
});
```

- A settings object gets the driver's defaults (`requestTimeout: 0`, `options.abortTransactionOnError: false`, `options.useUTC: true`); your own `ConnectionPool` does NOT: give it the same values. `driver.close()` closes it too.
- Microsoft Entra ID: through a settings object (`authentication`). Tested only with SQL logins (user + password), on SQL Server and Azure SQL Database.
- Each open transaction holds one pool connection.

## Database settings

| Setting                                                                  | Needs                                                                     | Otherwise                                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `READ_COMMITTED_SNAPSHOT`                                                | **ON** (`ALTER DATABASE x SET READ_COMMITTED_SNAPSHOT ON`; Azure default) | readers and writers block each other, deadlocks; a row read with `lock: "update"` blocks plain reads                      |
| `XACT_ABORT`                                                             | OFF (driver default)                                                      | every failed statement ends the transaction; `onConflict: "ignore"` in a transaction throws `CONFLICT` and writes nothing |
| `QUOTED_IDENTIFIER`, `ANSI_NULLS`                                        | ON                                                                        | the first query throws                                                                                                    |
| `ANSI_WARNINGS`, `ARITHABORT`, `ANSI_PADDING`, `CONCAT_NULL_YIELDS_NULL` | ON                                                                        | filtered indexes (unique optional fields) need them                                                                       |

Warnings come at schema sync, only with a `DbSpace` `logger`, once per driver.

## Azure SQL Database

- A new database has compatibility level 170, `READ_COMMITTED_SNAPSHOT` ON and full-text search built in: everything works as on SQL Server 2025, same time zones.
- Optimized locking and ADR are ON: no change for the adapter; a row skipped by `onConflict: "ignore"` keeps no lock.
- No `USE`, no `sp_configure`, no names into another database: put the database in the URL.
- Schema sync with many changes is ~25× slower on a 50 eDTU pool than on a local server: allow for it in deploys.
- Full-text: a change is found after ~4 s, a new index of a small table is filled after ~25 s.

## Text ignores case

- **By default text compares by the database collation: case-INSENSITIVE on a stock server (accents count), and `=` ignores trailing spaces: in filters, unique indexes and primary keys** (as on MySQL).
- Exact: `@db.column.collate 'binary'` (`Latin1_General_100_BIN2`; trailing spaces still ignored). `'nocase'` AND `'unicode'` = `Latin1_General_100_CI_AS_SC` (ignores case, not accents).
- `@db.mssql.collate '<name>'` (field only) wins; an unknown name fails sync. A foreign key always takes its target's collation (its own is ignored, sync warns).
- `$regex` follows the column collation (`i` flag = ignore case). LIKE-expressible patterns (`^Ann`, `[ab]`) work everywhere; others need 2025 / Azure SQL at compatibility level 170; on 2022 or below 170 → 400 `This $regex pattern needs SQL Server 2025 or Azure SQL (REGEXP_LIKE)…`.

## Values

| Model                                                         | Column                                                                                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `string`                                                      | `NVARCHAR(MAX)`; `NVARCHAR(n)` with `@expect.maxLength` (≤ 4,000); **`NVARCHAR(255)` as key, with a default, in an index, or FK target** |
| uuid default / derived text / `string.char`                   | `NCHAR(36)` lower case / `NVARCHAR(4000)` / `NCHAR(1)`                                                                                   |
| `number` / `number.int` / `.int8`                             | `FLOAT` / `INT` / `SMALLINT` (`TINYINT` is unsigned: `uint8`)                                                                            |
| dates (with or without `@db.default.now`), `long`, increments | `BIGINT` (dates: epoch ms, server UTC for `now`)                                                                                         |
| `decimal`                                                     | `DECIMAL(10,2)` or `@db.column.precision`; exact as text                                                                                 |
| `boolean` / lists, `@db.json`, encrypted / `db.geoPoint`      | `BIT` / `NVARCHAR(MAX)` / `GEOGRAPHY`                                                                                                    |
| `@db.search.vector n`                                         | `VECTOR(n)` where the server has the type, else `NVARCHAR(MAX)`                                                                          |

- Too long text → 400, never cut. Keys: 900 bytes (PK) / 1,700 bytes (other index) → a key of 2+ text fields at 255 each can refuse a value (400 `Value too long for a key`); set `@expect.maxLength`.
- `@db.default.increment` ONLY on the primary key (one IDENTITY per table; sync refuses others). An insert with its own `id` moves the counter past it.
- Unique field that may be empty: many empty values allowed, EXCEPT a derived unique field or a unique field a FK points at (one empty value; a second → `CONFLICT`).
- Totals: `decimal` sums ≤ 38 digits (`decimal(38,18)` overflows past 10^20 → 400); `decimal` avg = column decimals + 4 (≥ 6), `long` avg 6 decimals; `long` sums exact.
- At most 2,100 values per statement: a long `$in` is fine (sent as one JSON value), but a filter over keys of several fields for > ~1,000 rows (loading related rows) → 400 `Too many values in one statement…`; `touchMany` ≤ 419 rows (4 key fields) / 349 (5).
- Own triggers are fine: inserts report the counted ids, a write counts only its own rows, whatever a trigger writes or returns. EXCEPT an `INSTEAD OF INSERT` trigger on a table with a counted id: `insertedId` is `0`, the trigger stores the rows under other ids.

## Dates

- Every date is `BIGINT` epoch ms (milliseconds kept, every year works); `@db.default.now` = server UTC time, no session zone to set.
- Calendar buckets need no setup: IANA names map to Windows zones (CLDR, same list as the Java adapter). `Antarctica/Troll` or a zone the server lacks → `BUCKET_TZ_UNAVAILABLE` (501). A few zones differ by an hour or a day in some years (Havana, Almaty, Chihuahua, …): https://db.atscript.dev/adapters/mssql-time#zone-differences

## Foreign keys

- SQL Server checks existence (`FK_VIOLATION`); **Atscript DB runs `cascade` / `setNull` / `setDefault`** inside the delete's transaction (FKs are `NO ACTION` in the database).
- `restrict` / `noAction` / none: refused → `CONFLICT` / `FK_RESTRICT`.
- **`@db.rel.onUpdate` is not applied**: changing a referenced key → `FK_VIOLATION`, children keep the old key. Insert the new parent, repoint children, delete the old one, in one transaction.
- A delete refused further down a multi-table cascade: siblings already cascaded are undone only by the rollback → inside your own `withTransaction` NEVER catch that `CONFLICT` and commit.
- A tree in one table: deleting a row with children and an ancestor of it, but not a row between them → `CONFLICT`, nothing changes. Delete the whole chain or leaf-first.
- A raw SQL `DELETE` of a referenced row is refused whatever the rule.

## Transactions and locks

- `lock` waits as on other SQL databases; `wait: "skipLocked"` in a `serializable` transaction → `LOCK_NOT_SUPPORTED` (501).
- Most refused writes (`CONFLICT`, a `CHECK`) leave the transaction open, as on MySQL. The server ENDS it after: a deadlock (`DEADLOCK`, retryable; `LOCK_TIMEOUT` is retryable too), a trigger's `THROW` (or `RAISERROR` + `ROLLBACK TRANSACTION`) → `RULE_VIOLATION`, any other error in a trigger (a failing `CAST` → `INVALID_QUERY`, not `RULE_VIOLATION`), any error under `XACT_ABORT ON`. Then every later call and `withTransaction` itself throw that error again → never catch these inside and go on.
- `RAISERROR` alone in a trigger → `RULE_VIOLATION`, but the row stays written: never use it without `ROLLBACK TRANSACTION`.
- Calls of one transaction run one at a time: `Promise.all` inside `withTransaction` is safe, they queue. Once the transaction is over, queued calls do not run: the server's ending error again, else (after a rollback) `The transaction has already ended`.
- `onConflict: "ignore"` in a transaction looks keys up first (locks no stored row), except when another tx stores the key in between or a stored value differs only by case / trailing spaces (that row stays locked to the end; with optimized locking, as on Azure SQL, no lock stays). `lockConflicts` on a table without a primary key locks only the unique-index entries.

## Sync

- Column changes of a table = one transaction: a failure leaves THAT table as it was; other tables keep their changes. `'recreate'` is one transaction too.
- A new required field keeps its empty fill value as its database default (an older app still inserts).
- Fewer decimals and float → decimal ROUND silently; fraction → int and non-0/1 → boolean are refused.
- A text field gaining its first index becomes `NVARCHAR(255)`: a stored value > 255 fails the index (nothing cut).
- Own index / CHECK constraint / schema-bound view on a column → SQL Server refuses its change; an own spatial index blocks a primary-key change (3734): drop, sync, recreate.
- `'recreate'` carries own triggers, CHECKs, rowstore indexes / unique constraints, other tables' foreign keys to it (untrusted / disabled as they were) and change tracking (history restarts at the rebuild: a reader that was behind must read in full, as `CHANGE_TRACKING_MIN_VALID_VERSION` says; converted values are not reported as changes). The table's own FKs and defaults follow the model (a hand-disabled FK comes back enabled and checked).
- `'recreate'` refuses up front, naming it: a sync login without `VIEW DEFINITION` on the table (`GRANT VIEW DEFINITION`), row-level security, dynamic data masking, a `DENY` on the table or a column (revoke, sync, deny again), a ledger table, change data capture, a trigger whose text or `CREATE TRIGGER … ON …` head can't be read (encrypted, CLR, a nested comment before it), XML / spatial / columnstore / vector indexes and a foreign full-text index.
- `'recreate'` loses GRANTs, extended properties, sensitivity classifications, own statistics, `NOT FOR REPLICATION` of other tables' FKs, index options but `IGNORE_DUP_KEY`: give them again after the sync.
- `@db.mssql.type` needs its size (`NVARCHAR(100)`, `DECIMAL(18,4)`), else a change on every run.
- `@db.mssql.collate` alone is not compared by sync; `@db.column.collate` changes are applied with their FKs.
- Moving `@db.default.increment` to another column: two runs.
- Optional unique field + a FK starts pointing at it while several rows are empty → that table's sync fails (table unchanged); fill or delete, sync again. Sync never drops FKs of tables outside the model: their table's sync fails instead, naming the FK.
- A new required vector field only on an empty table; optional → required only when every row has a vector (a vector has no empty value).
- `@db.schema 'x'`: created by sync. Default: the login's default schema (`dbo`).

## Views and JSON values

- JSON leaves (derived fields, view columns): 2025 / Azure at compatibility level 170+ read by JSON type (`"5"` in a number field → empty); 2022 or < 170 convert (`"5"` → 5). Lists / objects / strings > 4,000 chars → empty everywhere. Never lower the level below 170 afterwards (error 319). After raising to 170, views switch at the next applying sync; derived fields only when rebuilt (remove, sync, add, sync).
- Derived text: `NVARCHAR(4000)`; an indexed value > 850 chars → 400 on write.
- A view fails at sync: `min` / `max` of a boolean inside JSON; a join of text columns with different collations (468). A view in schema `s` over an unqualified table reads `s.<table>` if it exists.
- `@db.view.materialized` is a normal view.

## Search

- Needs the server's Full-Text Search feature (built into Azure SQL Database) and a **single-field primary key**; otherwise `$search` uses `@db.column.searchable` (substring), or the table is not searchable.
- **New / changed rows are searchable only a few seconds later** (deleted rows never return). Tests and imports: `await (db.getAdapter(T) as MssqlAdapter).waitForSearchIndex({ timeoutMs })` (default 60 s) — OUTSIDE a transaction (inside it waits for its own uncommitted changes until the timeout).
- One full-text index per table: all `@db.index.fulltext` groups share it; one language per column (first group wins, warning); `none` anywhere keeps stop words in every group.
- Default: any word matches; no word forms without `@db.index.fulltext.language` (`running` ≠ `run`); English stop words not indexed. `"phrase"`, `tea*`, `a|b` work; `AND` / `OR` / `NOT` / `-` / parentheses are plain text. Finnish / Hungarian need 2025 / Azure (2022: no forms, warning). Weights ignored. `$snippet` → `NOT_SUPPORTED`.
- Search text ≤ 4,000 chars written out (~100 words with forms, ~300 without) → else 400.
- Changing a searched field's type or length, dropping it, or changing the primary key rebuilds the index: searches miss rows until SQL Server has refilled it.
- Vectors: `VECTOR(n)` on 2025 / Azure SQL (≤ 1,998 dims), exact scan (no vector index), float32 (~7 digits), all three metrics. 2022: stored as JSON, `vectorSearch()` → `NOT_SUPPORTED`; the next sync after an upgrade converts the column.
- Geo on every version: `geography`, meters on the WGS 84 ellipsoid (as PostGIS); `@db.index.geo` = spatial index, also on optional fields, only with a primary key of ≤ 895 bytes by declared types (two plain `string` key fields are too big) — else a scan + sync warning. Pass `$maxDistance` on large tables, or SQL Server scans and sorts.

Related: [search.md](search.md), [schema-sync.md](schema-sync.md), [calendar-buckets.md](calendar-buckets.md), [relations.md](relations.md). Docs: https://db.atscript.dev/adapters/mssql , https://db.atscript.dev/adapters/mssql-connect , https://db.atscript.dev/adapters/mssql-transactions , https://db.atscript.dev/adapters/mssql-time , https://db.atscript.dev/adapters/mssql-schema , https://db.atscript.dev/adapters/mssql-rebuild , https://db.atscript.dev/adapters/mssql-views , https://db.atscript.dev/adapters/mssql-search

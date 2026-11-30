# adapters-postgres

`@atscript/db-postgres` — via `pg` (node-postgres) using a connection pool. Supports pgvector, CITEXT, tsvector FTS, and schemas.

## Wiring

```ts
import { PostgresAdapter, PgDriver, createAdapter } from "@atscript/db-postgres";

// URI string
const driver = new PgDriver("postgresql://user@localhost:5432/app");

// PoolConfig object
const driver2 = new PgDriver({ host: "localhost", database: "app", max: 10 });

// Driver options (second arg): { logger } receives broken-connection warnings (default console)
const driverWithLogger = new PgDriver("postgresql://user@localhost:5432/app", { logger });

// Pre-created pg.Pool (type parsers AND pool.on('error', …) become the caller's responsibility)
import pg from "pg";
const pool = new pg.Pool({ connectionString: "..." });
const driver3 = new PgDriver(pool);

const db = new DbSpace(() => new PostgresAdapter(driver));

// One-liner
const db2 = createAdapter("postgresql://user@localhost:5432/app", { max: 20 });
```

### Type parsers

`PgDriver` installs per-pool custom type parsers (does not mutate global `pg.types`):

- `TIMESTAMP` / `TIMESTAMPTZ` → epoch ms `number` (not `Date`); a `TIMESTAMP` (no zone) is read as a UTC wall time, independent of the process `TZ` (0.1.151; earlier: process-local)
- `NUMERIC` → `number` (not `string`)
- `INT8` / `BIGINT` → `number` when in safe-integer range, else `string`

Cross-adapter consistency: epoch-ms numbers, `number` decimals. When you pass a pre-created `pg.Pool`, install equivalents yourself.

### Broken connections

A connection killed while idle (server restart, `pg_terminate_backend`, failover, network reset) makes `pg.Pool` emit `'error'` — fatal with no listener. A pool `PgDriver` creates logs it via `logger.warn` and drops the connection; the next query reconnects (0.1.154; earlier: process crash). A client checked out for a transaction is covered too: its remaining statements reject, release discards it. A pre-created `pg.Pool` gets **no** listener — add `pool.on('error', …)` yourself.

## Register the plugin

```ts
// atscript.config.mts
import { PostgresPlugin } from "@atscript/db-postgres";
plugins: [ts(), dbPlugin(), PostgresPlugin()]; // unlocks @db.pg.*
```

## Capabilities

| Capability                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Transactions                             | Native. Pooled client checked out for the transaction's duration. Deadlock (40P01) / lock_not_available (55P03) / serialization_failure (40001) → `DbError` `DEADLOCK` / `LOCK_TIMEOUT` / `SERIALIZATION_FAILURE`, `retryable: true` (0.1.153; every statement + `COMMIT`, `cause` = pg error since 0.1.175). A `COMMIT` failing client-side (timeout, lost socket) discards the connection via optional `TPgConnection.destroy()` (custom driver without it → best-effort `ROLLBACK` + `release()`) (0.1.175). `lockConflicts` → `SELECT … FOR UPDATE` of stored conflicting rows ([crud.md](crud.md)). Locking reads `{ lock, wait }` → `FOR UPDATE/SHARE [NOWAIT\|SKIP LOCKED]`; `{ isolation }` → `BEGIN ISOLATION LEVEL …` (0.1.162). |
| Native FKs (`supportsNativeForeignKeys`) | Yes. Referential actions pushed to `FOREIGN KEY (…) REFERENCES … ON DELETE …`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Relational predicates (0.1.147)          | `$some`/`$none` → correlated `EXISTS` / `NOT EXISTS`, reads + mutation filters. PG does NOT index FK columns — add `@db.index.plain` on the `from`-side FK and both junction FKs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Full-text search                         | GIN expression index over `to_tsvector('english', coalesce(col, '') \|\| …)` for `@db.index.fulltext` (no generated column). `search()` uses `plainto_tsquery`. Integer members are excluded from the tsvector and matched `OR "col" = CAST(? AS BIGINT)` when the term is a whole number (0.1.150).                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Vector search                            | **pgvector extension required**. `@db.search.vector 1536, 'cosine', 'idx'` → `vector(1536)` column + HNSW index.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Geo search                               | **PostGIS extension** (auto: `CREATE EXTENSION IF NOT EXISTS postgis` at sync). `db.geoPoint` → `geography(Point,4326)` + GiST index; `ST_Distance`/`ST_DWithin` (WGS84 spheroid). Without PostGIS → JSONB fallback, geo queries throw `GEO_NOT_SUPPORTED`. No sync in this process → read-only catalog probe of the geo columns' type before the first statement writing/filtering a geo value: EWKT for `geography`/`geometry`, JSON for a JSONB column (e.g. created before PostGIS was installed) (0.1.151; `isGeoSearchable()` optimistic `true` until PostGIS presence is known — first geo search / `$geoWithin` throws `GEO_NOT_SUPPORTED` without it). → [geo-search.md](./geo-search.md)                                         |
| Collation                                | Portable: `@db.column.collate` → `binary: "C"`, `nocase: CITEXT column type` (no collation clause), `unicode: "und-x-icu"`. Override with native `@db.pg.collate 'tr-x-icu'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| CITEXT                                   | `@db.pg.type 'CITEXT'` → case-insensitive text (requires `CREATE EXTENSION citext`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Column modify                            | Yes (`supportsColumnModify: true`) — `ALTER TABLE ALTER COLUMN … TYPE …` in place.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Type conversion (ALTER + `'recreate'`)   | One rule (0.1.137): `col::text::<new type>`; TEXT/VARCHAR(n)/CHAR(n) targets stop at `::text` (over-long → `value too long`, ≤ 0.1.136 in-place ALTER truncated silently). Unparseable value → sync `error`, tx rolled back, rows kept. `'recreate'` copy converts only changed columns, then `COALESCE(…, fallback)` (≤ 0.1.136: required-column type change always failed, `invalid input syntax … ""`).                                                                                                                                                                                                                                                                                                                                 |
| Schemas                                  | `@db.schema 'auth'` (portable) or `@db.pg.schema 'auth'` (native override). Sync auto-creates the namespace on fresh DBs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| JSON                                     | `@db.json` → `JSONB`. Query a leaf via a typed view field → `tables-and-views.md § JSON leaf fields`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Calendar buckets                         | All units (since 0.1.132): `AT TIME ZONE '<tz>'` + date math, independent of session `TimeZone`. Zone unknown to server tzdata → `BUCKET_TZ_UNAVAILABLE` (501). → [calendar-buckets.md](calendar-buckets.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Native defaults                          | `supportsNativeValueDefaults: true`. `nativeDefaultFns`: `now`, `uuid`, `increment` — DB emits `DEFAULT` clauses for these.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Views (0.1.205): `@db.view.materialized` = native `CREATE MATERIALIZED VIEW` (populated on create; `view.refresh()` → `REFRESH MATERIALIZED VIEW`, plain — blocks reads while running; sync never refreshes an unchanged one; first sync after upgrading recreates each once → re-grant); `dropViewByName` drops the matching kind; view sources in a `@db.schema` render `"schema"."table" AS "table"`; removed views / tables dropped in their schema; views over a table sync rebuilds / retypes are recreated (no CASCADE). External `@db.view` over a materialized view: columns via `pg_attribute`.

Views (0.1.147): first-row joins → correlated subquery in `ON` (`pk = (SELECT pk … ORDER BY … LIMIT 1)`); computed columns → `CAST(x AS DOUBLE PRECISION)` (no integer division); first-row order keys render `ASC NULLS FIRST` / `DESC NULLS LAST` — index `(key, col NULLS FIRST, pk)` or keep keys required, `NULLIF(divisor, 0)`; out-of-range result → read error (`value out of range: overflow`); text order keys follow the DB locale collation. See `tables-and-views.md § First-row joins / Computed columns`.

## `@db.pg.*` annotations

| Annotation       | Target            | Args                | Effect                                                                                         |
| ---------------- | ----------------- | ------------------- | ---------------------------------------------------------------------------------------------- |
| `@db.pg.type`    | Field             | `type: string`      | Native column type override: `CITEXT`, `INET`, `MACADDR`, `TSVECTOR`, etc.                     |
| `@db.pg.schema`  | Interface         | `schema: string`    | PG schema (default: connection `current_schema()`, 0.1.147). FK `REFERENCES` schema-qualified. |
| `@db.pg.collate` | Interface / Field | `collation: string` | Native collation (e.g. `tr-x-icu`). Overrides `@db.column.collate`.                            |

## pgvector

```atscript
// requires the @atscript/db-postgres plugin in atscript.config
@db.table 'documents'
interface Document {
    @meta.id
    @db.default.uuid
    id: string

    @db.search.vector 1536, 'cosine', 'doc_vec'
    embedding: db.vector
    @db.search.filter 'doc_vec'
    category: string
}
```

- HNSW index: `CREATE INDEX atscript__doc_vec ON documents USING hnsw (embedding vector_cosine_ops)`.
- Distance ops + threshold (a minimum `$score`, 0.1.183) → max distance:

  | `similarity` | Operator | Kept when                             | `$score`      |
  | ------------ | -------- | ------------------------------------- | ------------- |
  | `cosine`     | `<=>`    | `distance <= 2 (1 − s)`               | `1 − d / 2`   |
  | `euclidean`  | `<->`    | `distance <= 1/s − 1` (`s <= 0`: all) | `1 / (1 + d)` |
  | `dotProduct` | `<#>`    | `<#> <= 1 − 2s` (`dot >= 2s − 1`)     | `(1 − d) / 2` |

  ≤ 0.1.182: euclidean `distance <= s`, dotProduct `<#> <= −s` (`dot >= s`). A row whose vector column is NULL is never returned or counted (≤ 0.1.182 it came last with `_distance: null`).

- Rows carry `$score`, kept under any `$select`; no `_distance` since 0.1.184 → [crud.md § Search](crud.md#search).
- Pre-filter fields (`@db.search.filter 'doc_vec'`) are added to the SQL `WHERE` before the vector op.
- Requires `CREATE EXTENSION IF NOT EXISTS vector;`.

## tsvector FTS

- `@db.index.fulltext 'search', 2` on two fields → one GIN expression index over their concatenated tsvector (no generated column). An integer member is left out of it (exact-number `OR`); an integer-only index creates nothing.
- `@db.index.fulltext.language` (0.1.168) = the text search config of index AND query (`none` → `simple`, unset → `english`); a changed config is detected from `pg_get_indexdef` and the index rebuilt.
- `textSearchConfigs` adapter option (0.1.175; `createAdapter(uri, { textSearchConfigs })` strips it from pool options / `new PostgresAdapter(driver, { textSearchConfigs })`): `{ russian: "ru_unaccent" }` maps a language to an app-created `CREATE TEXT SEARCH CONFIGURATION` (e.g. `COPY = russian` + `ALTER MAPPING FOR word, hword, hword_part WITH unaccent, russian_stem`; built-in `russian` already stems ASCII words with `english_stem`). Index + every query use it; the `english` entry also maps indexes without a language (english on PG). Name must match `^[a-z_][a-z0-9_]{0,62}$` (unquoted, on `search_path`, no schema prefix); else / non-language key → throw at construction. Keyword names (`select`) come back quoted from `pg_get_indexdef` and are unquoted for the drift check. In the schema hash → change rebuilds on next sync. The adapter never creates the configuration.
- `@db.index.fulltext.match` → `websearch_to_tsquery` (`all`: text as typed; `any`: terms joined with `or`, leading `-` dropped).
- `search(term, query, 'search')` matches with `plainto_tsquery('english', …)` (words AND-ed) when no `match` is set. No `$sort` → `ORDER BY ts_rank(…) DESC, <pk>` (0.1.165; ≤ 0.1.164 unordered; `$rank: false` (0.1.175) → no `ts_rank`, PK order); per-field weights apply to the rank via `setweight` buckets A–D (the GIN index keeps the unweighted expression — no rebuild; the rank recomputes `to_tsvector` per matched row before LIMIT). Index addressed by its DECLARED name; `atscript__fulltext__<name>` is an alias (≤ 0.1.164 only the key resolved).

## Known limits

- Schemas are auto-created by sync (`CREATE SCHEMA IF NOT EXISTS` in `ensureTable()`); the role needs `CREATE` privilege on the database.
- `pgvector` extension must be enabled per database.
- `CITEXT` extension is auto-provisioned for `@db.collate 'nocase'`; manual install required for explicit `@db.pg.type 'CITEXT'`.

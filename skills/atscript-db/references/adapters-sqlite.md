# adapters-sqlite

`@atscript/db-sqlite` — synchronous SQLite, wrapped in Promises. Default driver is `BetterSqlite3Driver`; `TSqliteDriver` is pluggable (e.g. `node:sqlite`, `sql.js` via a sync wrapper).

## Wiring

```ts
import { DbSpace } from "@atscript/db";
import { SqliteAdapter, BetterSqlite3Driver, createAdapter } from "@atscript/db-sqlite";

// Manual
const db = new DbSpace(() => new SqliteAdapter(new BetterSqlite3Driver("./app.db")));

// Or the one-liner
const db2 = createAdapter(":memory:", { verbose: console.log });
```

`BetterSqlite3Driver` accepts a path or a pre-created `Database` instance. Options: destructures `vector` / `loadExtensions` / `statementCacheSize`; everything else forwards to the `better-sqlite3` constructor.

- `vector: true` — load `sqlite-vec` on connect. Required for `@db.search.vector` to use a real `vec0` index (else falls back to JSON `TEXT`). Install peer: `pnpm add sqlite-vec`.
- `loadExtensions: string[]` — paths to loadable SQLite extensions.
- `statementCacheSize: number` — prepared statements reused per connection (LRU by SQL text, default 256, `0` disables). Safe across schema changes; `PRAGMA`s are never cached.

```ts
const db = createAdapter("./app.db", { vector: true });
```

`hasVectorExt` is optional on `TSqliteDriver`. `BetterSqlite3Driver` always exposes it (true only when `sqlite-vec` loaded). If a custom driver omits it, the adapter probes via `SELECT vec_version()` once at sync.

Custom `TSqliteDriver` errors: busy is recognised by `code` starting with `SQLITE_BUSY` (better-sqlite3) OR numeric `errcode` with `(errcode & 0xff) === 5` (node:sqlite) — a driver throwing neither gets no `LOCK_TIMEOUT` mapping (raw error, `retryable` loops never retry).

`run` / `all` / `get` take an optional third `opts: { bigInts?: boolean }` — INTEGERs (and `lastInsertRowid`) as `bigint` for that statement. The adapter sets it on row reads + inserts of a table/view with a `long` column only. better-sqlite3: `stmt.safeIntegers(flag)` (done by `BetterSqlite3Driver`); `node:sqlite`: `stmt.setReadBigInts(flag)` and return `changes` as a `number`. A custom driver ignoring it reads a long past ±2^53 **rounded, silently**.

`registerFunction?(name, fn, { deterministic })` is optional on `TSqliteDriver` — the adapter registers the deterministic UDF `atscript_bucket` through it at construction for [calendar buckets](calendar-buckets.md) (labels from Node ICU tzdata). `BetterSqlite3Driver` implements it; `node:sqlite` custom driver: `db.function(name, { deterministic }, fn)` (Node ≥ 22.13). Driver without it → no bucket units → `/meta` omits `bucketUnits`, bucket queries `BUCKET_NOT_SUPPORTED` (400). Don't define your own `atscript_bucket` on a shared connection.

## Capabilities

| Capability                                      | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transactions                                    | `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`, serialised per driver by a FIFO gate — see § Pragmas / concurrency. `SQLITE_BUSY*` → retryable `DbError("LOCK_TIMEOUT")` (`cause` = driver error) at `BEGIN IMMEDIATE`, every statement, schema steps and `COMMIT` — see § Pragmas / concurrency. Locking reads `{ lock }` = no-op, every `{ isolation }` satisfied (serializable) — except a nested `join: 'same'`, which compares the level the outermost call REQUESTED.                                                                                                                                                                  |
| Foreign keys (`supportsNativeForeignKeys`)      | Yes — `PRAGMA foreign_keys = ON` at connect. Referential actions enforced by SQLite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Relational predicates                           | `$some`/`$none` → correlated `EXISTS` / `NOT EXISTS`, reads (FTS / vector incl.) + mutation filters. SQLite does NOT index FK columns — add `@db.index.plain` on the `from`-side FK and both junction FKs.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Full-text search                                | **FTS5** virtual tables for `@db.index.fulltext`. `search()` uses `MATCH`. The term is quoted (no FTS5 syntax error possible; words AND-ed, `"phrase"`, trailing `*` prefix, `a\|b` → `(a OR b)`; `AND`/`OR`/`NOT`/column filters are plain words). Integer members are excluded from the FTS5 table and matched `OR "col" = ?` with a whole-number term (`'prefix'` member: `OR "col" BETWEEN ? AND ?` per range); schema sync recreates an FTS5 table whose columns drifted.                                                                                                                                                          |
| Collation (`@db.column.collate`)                | `'binary'` → `BINARY`, `'nocase'` → `NOCASE`, `'unicode'` → none (SQLite has no Unicode collation: code point order). Applied in `WHERE` via `COLLATE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| JSON columns (`@db.json`)                       | Stored as `TEXT` (`JSON()`/`json_extract`). Query a leaf via a typed view field → `tables-and-views.md § JSON leaf fields`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Vector search                                   | **sqlite-vec extension** — `vec0` virtual shadow table per `@db.search.vector` field. KNN with cosine / l2; partition push-down via `@db.search.filter`. Vectors stored as Float32 `BLOB` (JSON-text rows read too) → § Storage and sync.                                                                                                                                                                                                                                                                                                                                                                                               |
| Geo search                                      | Haversine in SQL over the JSON `[lng, lat]` tuple (needs math functions — default in better-sqlite3). No physical index; scan-based. → [geo-search.md](./geo-search.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Decimal precision                               | SQLite has no native DECIMAL — stored as `REAL`; `@db.column.precision` is advisory. **Exact to 15 significant digits only**: a decimal reads back as the double's shortest text (`"12.50"` → `"12.5"`, `"12345678901234567.89"` → `"12345678901234568"`; never exponent notation); a `sum`/`avg` of one — aggregate or view — with 15 significant digits (no `0.30000000000000004`). Numeric text is written/compared as its number, so `{ total: { $gt: "5" } }` on a view's decimal `sum` compares by value. Need every digit → PG/MySQL/Mongo.                                                                                      |
| `long`                                          | `INTEGER`, exact over 64 bits (increment key → `INTEGER PRIMARY KEY AUTOINCREMENT`). Written/compared as a bigint (filters, `$in`, `$having`, view sums). Row reads + inserts of a table/view with a long run with `bigInts` → its `number` fields get a bigint→number read formatter (only on such tables). `SUM` past 2^63 → `INVALID_QUERY` "Arithmetic overflow" (400) — checked on the RUNNING total, so a fitting final sum can still fail depending on scan order (PG / MySQL exact); `avg` → decimal text, 15 significant digits. `number.int.int64` (REAL) → `long` (INTEGER) is a type change → `@db.sync.method 'recreate'`. |
| Column modify in place (`supportsColumnModify`) | No — use `@db.sync.method 'recreate'` for type changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Views: first-row joins → correlated subquery in `ON` (`pk = (SELECT pk … ORDER BY … LIMIT 1)`); computed columns → `CAST(x AS REAL)`, `NULLIF(divisor, 0)`. See `tables-and-views.md § First-row joins / Computed columns`.

## In-memory for tests

```ts
const db = createAdapter(":memory:");
await syncSchema(db, allTypes);
// Fresh DB per spec — WeakMap caching in DbSpace is scoped to this instance.
```

Each `DbSpace` instance owns its adapters; create a new space per test to guarantee isolation.

## FTS5 specifics

- `@db.index.fulltext 'search', 3` on one field + `@db.index.fulltext 'search', 1` on another → one FTS5 virtual table backing both; the weights feed `bm25()` as column weights at query time (a changed weight needs no rebuild).
- `$snippet` ([crud.md § Snippets](crud.md#snippets)) = FTS5 `snippet()` of that column (the index's tokenizer decides the hits; the size counts its tokens — words for `unicode61` / `porter`, about one per character for `trigram`), page rows only.
- `search('term', query, indexName)` joins the FTS5 table on `rowid`; no `$sort` → `ORDER BY bm25(<fts>, w…), <pk>`; a whole-number term ranks integer-member hits (exact / prefix) first. `$sort` replaces it. `controls.$rank: false` → no `bm25`, `$sort` else PK order.
- Raw SQL against an FTS5 table: better-sqlite3 binds JS integers as REAL and FTS5 ignores `rowid = ?` with a REAL value (returns every match) — write `rowid = CAST(? AS INTEGER)` or bind a `BigInt`. atscript-db's own queries never bind a rowid.
- `isSearchable()` → `true` when any `@db.index.fulltext` is declared (an integer-only index counts, but has no FTS5 table).
- `@db.index.fulltext.language "english"` → `tokenize='porter unicode61'` (stemming); any other language → default `unicode61`, unstemmed, sync warning. Tokenizer drift → FTS5 table recreated.
- `ftsTokenizers` adapter option (`createAdapter(path, { ftsTokenizers })` / `new SqliteAdapter(driver, { ftsTokenizers })`): `{ russian: "snowball russian unicode61" }` — FTS5 `tokenize` per language, replaces the default (english too), silences that language's warning. Non-built-in tokenizers come from an extension loaded via the driver's `loadExtensions` (no Snowball dependency shipped). Value = words of `[A-Za-z0-9_]` separated by spaces (no quotes → no `tokenchars`); bad value or non-language key → throw at adapter construction. Part of the schema hash → a change recreates the FTS5 table on next sync. Unknown tokenizer at sync → error naming it + `loadExtensions`, probed (temp FTS5 table) BEFORE an existing table is dropped. Every writing connection must load the extension (sync triggers tokenize). An index without a language is not english on SQLite → no key applies (stays `unicode61`). `@db.index.fulltext.match "any"` → terms OR-ed (default AND).
- `ftsPrefix` adapter option (`createAdapter(path, { ftsPrefix: [2, 3] })` / `new SqliteAdapter(driver, { ftsPrefix })`): FTS5 prefix indexes (`prefix='2 3'`) on EVERY FTS5 table of that adapter/space — speeds up `$search: "qu*"` prefix terms of those lengths (prefix search works without it, just slower on big tables; costs index size). Integers 1–999, ≤ 31 distinct; order/duplicates ignored; anything else → throw at adapter construction. Unset or `[]` → no clause, schema hash unchanged. Part of the hash → a change (or removal) recreates the FTS5 tables on next sync. Per-index prefix: not available — use a separate space.
- FTS5 table + trigger create / rebuild / drop = one atomic unit → § Storage and sync.
- Pre-migration copy: `driver.exec("VACUUM INTO '/backups/x.db'")` (every SQLite driver, live db, target must not exist) before a `syncSchema` that recreates tables or runs data steps. No adapter API.

## sqlite-vec / vec0 specifics

```atscript
@db.table 'documents'
interface Document {
    @meta.id
    @db.default.uuid
    id: string

    title: string

    @db.search.vector 1536, 'cosine'
    @db.search.vector.threshold 0.7
    embedding: number[]

    @db.search.filter 'embedding'
    tenant: string
}
```

```ts
import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import { SqliteAdapter, BetterSqlite3Driver } from "@atscript/db-sqlite";

const db = new DbSpace(
  () => new SqliteAdapter(new BetterSqlite3Driver("./app.db", { vector: true })),
);
await syncSchema(db, [Document]);

const docs = db.getTable(Document);
await docs.insertOne({ title: "ship it", embedding: [0.1, 0.2 /* … 1536 dims */], tenant: "acme" });

const hits = await docs.vectorSearch(queryVec, {
  filter: { tenant: "acme" }, // partition push-down inside vec0
  controls: { $limit: 10, $threshold: 0.8 }, // query-time threshold overrides schema default
});
```

### Storage and sync

- Vector column = `BLOB` with sqlite-vec, `TEXT` without. A write with sqlite-vec stores Float32 (4 B/number, host byte order = what sqlite-vec reads). Reads (table, views over the vector, HTTP) decode BOTH Float32 and JSON text, vec0 seeds/indexes both; a whole-vector write stores Float32; an array patch op on the vector stores JSON text. Read-back is float32 precision (`0.1` → `0.10000000149011612`) → compare with a tolerance, never `toEqual(written)`. Raw SQL on the column gets `blob` or `text` (`typeof(col)`) → decode both. Without sqlite-vec: JSON `TEXT`, unchanged.
- Switching sqlite-vec on/off for an existing db flips the column type → sync refuses the table: `Type change on <t>.<col> (BLOB → json)` (extension gone) / `(TEXT → json)` (extension new) until `@db.sync.method 'recreate' | 'drop'` or a manual migration; rows of either form still read.
- Each `@db.search.vector` field gets a vec0 shadow virtual table named `<table>__vec__<indexName>` (where `indexName` defaults to the field name).
- Three AFTER triggers on the main table keep the shadow in lockstep: `__ai` (insert), `__au` (update — delete-then-insert; vec0 has no upsert), `__ad` (delete). Sync is transactional with the parent write.
- Shadow-table DDL is atomic, FTS5 and vec0 alike: create (table + 3 triggers + rebuild/seed), rebuild (drop + create — failure keeps the old index) and drop (triggers + table) run as ONE unit — own `BEGIN IMMEDIATE` (waits `busy_timeout` for the write lock) when no tx is open, a `SAVEPOINT` when nested (`recreateTable`, caller's tx). Failure → nothing left half-built, the table's sync `error` entry, next run retries; `SQLITE_BUSY` → retryable `LOCK_TIMEOUT`.
- Changed dimensions / similarity / `@db.search.filter` fields → sync rebuilds the vec0 table from the stored vectors; stored vectors of another length are left out (warning with the count) until rewritten.
- `similarity` maps to vec0 `distance_metric`: `cosine → cosine`, `euclidean → l2`, `dotProduct → cosine` (sqlite-vec has no native dot product — normalize vectors and use cosine).

### Search semantics

- `vectorSearch(vec, query?, indexName?)` and `vectorSearchWithCount(...)` implement KNN against the vec0 shadow, joined back to the main table on `rowid`.
- vec0 KNN always needs a `k`. The adapter computes `k = (limit + skip) × overfetch` where `overfetch = 4` when residual filters or a threshold are present (otherwise `1`), at most 4096 (`$skip + $limit` > 4096 → `DbError("INVALID_QUERY")`). `$limit: 0` → no rows, the count is still computed. The trailing `LIMIT $limit OFFSET $skip` is applied after post-filtering.
- **Partition push-down**: top-level equality filters on fields declared `@db.search.filter '<indexName>'` are emitted inside the vec0 `WHERE` (`partition key` columns in the vec0 DDL: string, `long` and boolean fields; a `number` field, `number.int` included, or a non-binary `@db.column.collate` one is a residual filter). Non-partition filters and operator nodes (`$or`, `$gt`, …) become outer residual filters on the joined main row.
- **Threshold**: `controls.$threshold` overrides `@db.search.vector.threshold`; it is a minimum `$score`: cosine (and dotProduct, which runs as cosine) `distance <= 2*(1 − s)`; l2 `distance <= 1/s − 1`, `s <= 0` = no cap.
- Without `{ vector: true }`: `typeMapper` falls back to JSON `TEXT`, no vec0 table is created, and `vectorSearch` throws `Vector search requires the sqlite-vec extension`.
- Result rows carry `$score` (`1 − d/2` cosine / `1/(1+d)` l2), kept under any `$select` → [crud.md § Search](crud.md#search). `count` returned by `vectorSearchWithCount` is approximate when residual filters or threshold trim heavily — same caveat as pgvector.
- `getSearchIndexes()` returns one entry per fulltext **and** per vector index (`type: 'text' | 'vector'`).

### Identifier safety

Partition-key columns are emitted unquoted in the `vec0` DDL (the extension's parser rejects quoted identifiers in that position). The adapter validates these physical names against `^[A-Za-z_][A-Za-z0-9_]*$`; arbitrary `@db.column` overrides containing spaces or special chars will throw at sync time rather than risk injection.

## `$regex` translation

SQLite has no native regex operator. The dialect translates a restricted regex subset to `LIKE … ESCAPE '\'` and throws `DbError("INVALID_QUERY")` (400) on anything outside that subset (silent fallbacks would corrupt pagination / sort / aggregation pushdown).

Supported:

- anchors `^` (start) and `$` (end) — only at the very ends of the pattern
- `.` (any single char) and `.*` (any run)
- escaped literals: `\.`, `\^`, `\$`, `\(`, `\)`, `\[`, `\]`, `\{`, `\}`, `\|`, `\/`, `\+`, `\*`, `\?`, `\-`, `\\`
- the `i` flag — accepted; `LIKE` ignores the case of ASCII letters with or without it

Throws (`Unsupported regex …`):

- shorthand classes: `\d`, `\D`, `\w`, `\W`, `\s`, `\S`, `\b`, `\B`, `\n`, `\t`, …
- character classes: `[abc]`, `[^a-z]`
- alternation / groups: `a|b`, `(abc)`, `(?:abc)`, lookarounds
- quantifiers other than `.*`: `*`, `+`, `?`, `{n,m}` on anything but `.`

Callers building regex from user input should pass it through `escapeRegex(literal)` before wrapping with anchors / `.*`. Literal `%` and `_` round-trip safely — the translator escapes them for `LIKE`.

## Prebuilt read-only file (search pack)

Serve a shipped SQLite file (e.g. a knowledge pack with FTS) next to the app's own database: a SECOND `DbSpace` over a read-only driver — no ATTACH.

```ts
const packDriver = new BetterSqlite3Driver("./pack.db", { readonly: true, fileMustExist: true }); // native options pass through
const pack = new DbSpace(() => new SqliteAdapter(packDriver, { ftsPrefix: [2, 3] }), {
  onClose: () => packDriver.close(),
});
provideDbSpace(pack, "pack"); // moost-db: models with @db.space 'pack' bind to it
const articles = pack.getTable(PackArticle);
await articles.search("quo*", {});
```

- Bind the pack models with `@db.space 'pack'`; leave them out of the app's `syncSchema` call (`modelsBySpace.default` only) — NEVER sync the read-only space (sync writes its store/lock tables and would fail).
- Build the file with atscript-db itself (`createAdapter(path, sameOptions)` + `syncSchema` + inserts, build script/CI) so the FTS5 tables, triggers and shadow tables match what the adapter queries. Use the same `.as` models and the same `ftsTokenizers`/`ftsPrefix` at build and serve time. A hand-written FTS5 schema is not supported.
- Writes on the read-only space fail with SQLite's `attempt to write a readonly database`. Reads, `search`, aggregates, relations within the pack work.
- Ship a new file to update it (swap + reopen); `VACUUM` the built file before shipping.

## Pragmas / concurrency / limits

- `PRAGMA foreign_keys = ON` (always); set WAL / `synchronous = NORMAL` via your driver options.
- One connection per driver → a per-driver FIFO gate: `withTransaction` takes it before `BEGIN IMMEDIATE`, releases on COMMIT/ROLLBACK; every plain read/write from another context WAITS for the open transaction (never runs inside it). Concurrent `withTransaction` calls queue instead of failing with "cannot start a transaction within a transaction".
- Contention is a LOCK WAIT (transactions take the write lock at `BEGIN IMMEDIATE`, writes outside one autocommit — a read snapshot is never upgraded): another connection/process holds the db lock past `busy_timeout` = `SQLITE_BUSY` (rarely another extended busy code) → retryable `DbError("LOCK_TIMEOUT")`, `cause` = driver error, moost-db 503. Where: `BEGIN IMMEDIATE` (opened nothing, callback not run → retry the whole `withTransaction`), every read/write in or out of a tx (statement did not run), schema steps + index create/drop (earlier statements of that schema call may have applied; inside `syncSchema` → the table's `error` entry, next run retries), capability probes (geo math fns, sqlite-vec — retried next call, not cached as "unsupported"), `COMMIT` (gate held until ROLLBACK). WAL mode: no busy COMMIT from readers → contention appears at `BEGIN IMMEDIATE` + autocommit writes after `busy_timeout`. `SQLITE_LOCKED` NOT mapped. Branch on `error.retryable` / `isRetryableDbError`, never `error.code === "SQLITE_BUSY"`.
- Options (`createAdapter(path, opts)` / `new SqliteAdapter(driver, opts)`): `transactionWaitTimeoutMs` (default unbounded; bounds the waiter's TOTAL wait; waiter rejects `DbError("TX_WAIT_TIMEOUT")` → moost-db 503; `0` = fail-fast: reject immediately when the connection is busy), `transactionWaitWarnMs` (default 5000; logs a warning through the adapter logger; 0 = off), `viewJoinPruning`, `ftsTokenizers`, `ftsPrefix` (see FTS5 specifics).
- NEVER await external I/O (self-HTTP call, another connection) inside `withTransaction` / `guardWrite` on SQLite — it waits for itself, forever by default. Set `transactionWaitTimeoutMs` if you cannot rule it out.
- Schema operations (`ensureTable`, `syncColumns`, `recreateTable`, `dropTablesByName`, …) take the same connection gate: they hold the connection exclusively WITHOUT a transaction, wait for an open transaction, make concurrent requests wait, and never land inside a request's transaction (where `PRAGMA foreign_keys` would be a no-op). The gate protects each STEP, not a whole `syncSchema` run (released between steps) — run schema sync before serving traffic.
- A transaction of another adapter family / driver is "no transaction of mine" (state branded by driver): SQLite statements inside it are still gated and a nested SQLite `withTransaction` opens its own (queued) transaction.
- One driver per `Database` — two `BetterSqlite3Driver` wrappers around one instance get two gates.
- A transaction on another adapter family is NOT a SQLite transaction: SQLite statements inside it queue behind SQLite transactions and run autocommit.
- No `ALTER COLUMN`; type changes need `@db.sync.method 'recreate'` or `'drop'`.
- No native `CHECK` from annotations — validation is server-side.
- Vector search requires `sqlite-vec` peer + `{ vector: true }`; without it vectors degrade to `TEXT` and `vectorSearch` throws.

## `recreateTable()` (SQLite override)

`@db.sync.method 'recreate'` is overridden in `sqlite-adapter.ts`. Flow (one block per table):

1. `PRAGMA foreign_keys = OFF`; `PRAGMA legacy_alter_table = ON` — outside the transaction (the FK pragma is a no-op inside one).
2. `withTransaction` (joins a caller's tx) around steps 3–6 → any failure rolls back everything: rows, FTS/vec, no `<table>__tmp_<ts>` left.
3. Drop FTS5 + vec0 shadow tables (`syncIndexes()` recreates them).
4. Create temp with new schema: `<table>__tmp_<ts>`.
5. `INSERT INTO <tmp> (commonCols) SELECT … FROM <table>` — copies the intersection of old × new physical names. Non-optional, non-PK columns use `COALESCE(col, <default>)` (from `@db.default.value` or type default).
6. `DROP TABLE <table>`, rename temp to `<table>`.
7. Restore pragmas.

Column rename (`@db.column.renamed`) is handled in `syncColumns`, not here — `recreateTable` only copies the intersection of physical names.

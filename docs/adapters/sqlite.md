---
outline: deep
---

# SQLite

<!--@include: ../_experimental-warning.md-->

The SQLite adapter (`@atscript/db-sqlite`) connects your `.as` models to SQLite databases. Zero-config, single-file storage, and no server process make SQLite the fastest way to get started with Atscript's DB layer. Best suited for development, testing, and lightweight production workloads.

Uses `better-sqlite3` by default, but any driver implementing the `TSqliteDriver` interface works — including Node.js built-in `node:sqlite`.

## Installation

```bash
pnpm add @atscript/db-sqlite better-sqlite3
```

`better-sqlite3` is an optional peer dependency. You can substitute any SQLite driver that implements the `TSqliteDriver` interface.

## Setup

Create a driver, wrap it in an adapter, and pass the adapter factory to `DbSpace`:

```typescript
import { DbSpace } from "@atscript/db";
import { SqliteAdapter, BetterSqlite3Driver } from "@atscript/db-sqlite";
import { User } from "./user.as.js";

// 1. Create driver
const driver = new BetterSqlite3Driver("./myapp.db");

// 2. Create DbSpace with adapter factory
const db = new DbSpace(() => new SqliteAdapter(driver));

// 3. Get typed tables
const users = db.getTable(User);
```

Or use the convenience shorthand:

```typescript
import { createAdapter } from "@atscript/db-sqlite";
import { User } from "./user.as.js";

const db = createAdapter("./myapp.db");
const users = db.getTable(User);
```

Once you have a table, run `npx asc db sync` to create or update the database schema, then use `users.insertOne(...)`, `users.findMany(...)`, etc. See [CRUD Operations](/api/crud) for the full API.

## Adapter-Specific Annotations

SQLite has **no adapter-specific annotations**. All generic `@db.*` annotations work as documented in the [Annotations Reference](./annotations). There is no `@db.sqlite.*` namespace.

## Type Mapping

Atscript types map to SQLite column types as follows:

| Atscript Type       | SQLite Type                           | Notes                                                                                                      |
| ------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `string`            | `TEXT`                                |                                                                                                            |
| `number`            | `REAL`                                | `INTEGER` for primary keys (aliases `rowid`)                                                               |
| `decimal`           | `REAL`                                | A string: the double's shortest text — exact to 15 significant digits; see [Exact numbers](#exact-numbers) |
| `long`              | `INTEGER`                             | A string, exact over 64 bits; `INTEGER PRIMARY KEY AUTOINCREMENT` with `@db.default.increment`             |
| `boolean`           | `INTEGER`                             | Stored as `0` / `1`                                                                                        |
| arrays              | `TEXT`                                | JSON-serialized                                                                                            |
| nested objects      | flattened columns                     | `parent__child` naming convention                                                                          |
| `T \| null`         | the column of `T`                     | nullable; see [Nullable and Union Fields](/api/storage#unions)                                             |
| `@db.json` fields   | `TEXT`                                | JSON-serialized                                                                                            |
| `@db.search.vector` | `BLOB` with `sqlite-vec`, else `TEXT` | Float32 with `sqlite-vec`, else JSON; see [Vector storage](#vector-storage)                                |
| `db.geoPoint`       | `TEXT`                                | JSON `[lng, lat]`; haversine-based [geo search](/search/geo-search)                                        |

### Exact numbers: `decimal` and `long` {#exact-numbers}

Both are strings in JS ([the shared rules](/api/tables#exact-numbers)); SQLite stores them differently:

- **A `long` is an `INTEGER`**, exact over the whole 64-bit range. It is written and compared as a bigint, so filters, `$in`, sorting and [`$having`](/api/aggregation#decimal-aggregates) work by value at ±2^63. The statements that read a table or view with a `long` column read its integers as bigints (the driver's [`bigInts`](#custom-drivers) option); the adapter turns them back into the long's text, `number`s and booleans. A `sum` past 2^63 fails with `INVALID_QUERY` (`Arithmetic overflow`, a 400) instead of a 500 — SQLite checks the running total, so a sum whose final value fits can still fail when an intermediate total passes ±2^63, depending on the order rows are scanned (PostgreSQL and MySQL sum exactly); an `avg` is a decimal with 15 significant digits.
- **A `decimal` is a `REAL`** (a double): exact to **15 significant digits**. It reads back as the double's shortest text — `"12.50"` reads `"12.5"`, `"12345678901234567.89"` reads `"12345678901234568"`. Keep values within 15 significant digits on SQLite, or use PostgreSQL / MySQL (exact `NUMERIC` / `DECIMAL`) or MongoDB (`Decimal128`) when every digit matters.

## Features

### Nested Objects

Nested object fields are automatically flattened into `__`-separated columns. You query with dot-notation and the adapter translates:

```atscript
@db.table 'contacts'
export interface Contact {
    @meta.id
    id: number

    name: string

    // Becomes columns: address__city, address__zip
    address: {
        city: string
        zip: string
    }
}
```

```typescript
// Insert — pass the nested structure naturally
await contacts.insertOne({
  id: 1,
  name: "Alice",
  address: { city: "Portland", zip: "97201" },
});

// Query — use dot-notation for nested fields
const results = await contacts.findMany({
  filter: { "address.city": "Portland" },
  controls: { $sort: { "address.zip": 1 } },
});

// Read — nested objects are reconstructed automatically
// results[0].address -> { city: 'Portland', zip: '97201' }
```

To store an entire nested object as a single JSON column instead of flattening, annotate it with `@db.json`. Arrays are always stored as JSON.

JSON-stored values are opaque to queries on SQLite: a descendant path (`preferences.theme`, `tags.0`) in a filter, `$sort`, `$select`, `$groupBy` or an aggregate field is rejected with `INVALID_QUERY` (HTTP 400 over moost-db) before any SQL is built; select the parent column and read the value client-side, or expose the leaf as a [typed view field](/views/#reading-json-leaves). `/meta.fields` lists JSON and array columns as `filterable: false, sortable: false, filterOps: ["$exists"]` and does not list their descendants: the column itself accepts only an [`$exists`](/api/queries#existence) entry (`IS [NOT] NULL`).

### Foreign Key Enforcement

SQLite foreign keys are enforced natively. The adapter enables `PRAGMA foreign_keys = ON` at connection time, so referential integrity is always active. Cascade and set-null behaviors are controlled via `@db.rel.onDelete` and `@db.rel.onUpdate` — see [Referential Actions](/relations/referential-actions).

### Fulltext Search (FTS5)

SQLite supports fulltext search through FTS5 virtual tables. When you annotate fields with `@db.index.fulltext`, the adapter automatically creates FTS5 virtual tables with sync triggers that keep the index up to date on inserts, updates, and deletes.

```atscript
@db.table 'articles'
export interface Article {
    @meta.id
    id: number

    @db.index.fulltext
    title: string

    @db.index.fulltext
    body: string
}
```

The adapter creates a companion `articles__fts__<indexName>` virtual table and triggers for automatic synchronization. Use the `search()` method to query:

```typescript
const results = await articles.search("database optimization", {});
```

Without a `$sort`, results are ordered by FTS5 `bm25()`, then the primary key. The per-field weights of `@db.index.fulltext` (`@db.index.fulltext "idx", 3`) are `bm25()`'s column weights, applied at query time — changing one needs no rebuild. With `$rank: false` no `bm25()` is computed and the order is the primary key — see [Unranked search](/search/#unranked).

**Snippets**: [`$snippet`](/search/snippets) excerpts come from FTS5's own `snippet()`, so the porter stemmer or the tokenizer of the index decides the hits. The size counts that tokenizer's tokens: words with the default tokenizers, about one per character with [`trigram`](#fulltext-trigram).

Schema sync creates, rebuilds and drops an FTS5 table together with its triggers as one unit: either all of it is there or none of it. A failure, contention included (the retryable `LOCK_TIMEOUT`), leaves the previous state, so a failed rebuild keeps the old index, and the next sync retries. The unit runs in a transaction of its own (`BEGIN IMMEDIATE`, which waits for the write lock up to `busy_timeout`), or as a savepoint when a transaction is already open. The `vec0` tables of [vector indexes](#vector-storage) are handled the same way.

::: warning Raw SQL against FTS5 tables: bind rowids as integers
better-sqlite3 binds a JavaScript integer as `REAL`, and FTS5 silently ignores a `rowid = ?` constraint whose value is `REAL` — the query returns every match. atscript-db's own queries never bind a rowid (they join on `rowid`), but in your own SQL write `rowid = CAST(? AS INTEGER)` or bind a `BigInt`.
:::

::: info Search term syntax
The `$search` text is quoted before it reaches FTS5's `MATCH`, so no input can raise an FTS5 syntax error (`-2946`, `a AND`, `title:x`, `(` are searched as plain text). Words are AND-ed (OR-ed under `@db.index.fulltext.match "any"`); a `"quoted phrase"` stays a phrase; a trailing `*` is a prefix match (`quok*`); `|` joins [alternatives](/search/#alternatives) into one group, `(a OR b)`. FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, column filters) are not available through `$search`.
:::

**Language**: `@db.index.fulltext.language "english"` builds the FTS5 table with `tokenize='porter unicode61'`, so `run` finds `running`. FTS5 ships no stemmer for other languages: with any other language words are indexed unstemmed (FTS5's default `unicode61`, which folds case for every script) and schema sync logs a warning — unless [`ftsTokenizers`](#fulltext-tokenizers) gives that language a tokenizer. Changing the language recreates the FTS5 table. See [Language and term matching](/search/#language-and-match).

#### Tokenizer per language {#fulltext-tokenizers}

The `ftsTokenizers` adapter option picks the FTS5 tokenizer for a `@db.index.fulltext.language`. A tokenizer FTS5 does not ship, such as a Snowball stemmer, comes from a SQLite extension your app loads through the driver's [`loadExtensions`](#driver-options):

```typescript
import { createAdapter } from "@atscript/db-sqlite";

const db = createAdapter("./data.db", {
  loadExtensions: ["/path/to/fts5stemmer"], // the extension that registers the tokenizer
  ftsTokenizers: { russian: "snowball russian unicode61" },
});
// or: new SqliteAdapter(driver, { ftsTokenizers: { russian: "snowball russian unicode61" } })
```

- The value is the FTS5 `tokenize` option: words of letters, digits and `_`, separated by spaces (`"trigram"`, `"unicode61 remove_diacritics 2"`, `"snowball russian unicode61"`). Anything else, including quoted arguments, is rejected when the adapter is created. A key that is not a `@db.index.fulltext.language` value is rejected too.
- It replaces the default for that language: `english` can be given another tokenizer too. Languages without an entry keep the default. An index without `@db.index.fulltext.language` is not `english` on SQLite (it has no stemmer), so no entry applies to it: it keeps `unicode61`.
- A configured language gets no "no stemmer" warning at sync.
- The tokenizer is part of the schema: changing an entry recreates the FTS5 tables of that language on the next schema sync, as a language change does.
- If SQLite does not know the tokenizer, schema sync fails with an error that names the tokenizer and points at `loadExtensions`, before it drops an existing FTS5 table.
- Every connection that writes the table must load the extension too: the triggers that keep the FTS5 table current run the tokenizer on each insert, update and delete.
- Search terms go through the same tokenizer as the indexed text, so a stemming tokenizer matches other forms of a word.

##### Part-of-word matching (trigram) {#fulltext-trigram}

FTS5's `trigram` tokenizer indexes every sequence of three characters, so a search term matches inside words: `$search: "Emm"` finds "Emma". Give it to a language in `ftsTokenizers`, and give that language to the indexes that should match parts of words — per index, with the index name in `@db.index.fulltext.language`:

```atscript
@db.table 'people'
@db.index.fulltext.language "none", "ft_name"
export interface Person {
    @meta.id
    id: number

    @db.index.fulltext "ft_name"
    name: string
}
```

```typescript
const db = createAdapter("./data.db", { ftsTokenizers: { none: "trigram" } });
```

- A term of 3 characters or more matches inside words (`Emm` → "Emma"), ignoring case. `"trigram case_sensitive 1"` matches case-sensitively.
- `"trigram remove_diacritics 1"` folds accents: `emil` finds "Émile".
- A term shorter than 3 characters matches nothing on its own, and is ignored in a search of several terms.
- Quoted phrases, all terms or any term (`@db.index.fulltext.match "any"`) and a trailing `*` work as with the other tokenizers.
- It is SQLite only, and an adapter option rather than an annotation: PostgreSQL (`pg_trgm`), MySQL (an ngram parser) and MongoDB Atlas (autocomplete) match parts of words with other kinds of index, so the `.as` model stays the same for every database.

#### Prefix indexes {#fulltext-prefix}

A search term with a trailing `*` (`$search: "quo*"`) is a prefix search. It works without any setting, but on a large table FTS5 scans its term list for every prefix. The `ftsPrefix` adapter option builds FTS5 prefix indexes of the lengths you list, so prefix searches of those lengths read a prebuilt index, which suits search-as-you-type:

```typescript
const db = createAdapter("./data.db", { ftsPrefix: [2, 3] });
// or: new SqliteAdapter(driver, { ftsPrefix: [2, 3] })
```

- The lengths are in characters: `[2, 3]` serves `qu*` and `quo*` from the prefix index. A longer prefix still works, through the main index.
- It applies to every FTS5 table of the adapter, so to every fulltext index of the space. Each length makes the index larger. To give only some tables prefix indexes, put them in a [space of their own](/sync/model-manifest#multi-database-apps-db-space).
- Each value is an integer from 1 to 999, with at most 31 values. Order and duplicates do not matter. Anything else is rejected when the adapter is created.
- The setting is part of the schema: adding, changing or removing it recreates the FTS5 tables on the next schema sync. Without it (or with `[]`) the FTS5 tables have no prefix indexes.

**Integer members** are left out of the FTS5 table (SQLite stores integers in `REAL` columns, so FTS5 would index `29461277.0` and a term `0` would match every row). They are matched by number instead: `(rowid IN (SELECT rowid FROM <fts> WHERE <fts> MATCH ?) OR "ref_no" = ?)`, which SQLite serves from the FTS5 lookup and the member's btree; a [`'prefix'`](/search/#integer-prefix) member adds `"code" BETWEEN ? AND ?` per range instead of the equality. A text-only search keeps the JOIN form. An index of integer members only creates no FTS5 table. Schema sync compares an existing FTS5 table's columns with the index's text members and recreates it on drift. See [Text Search — Integer fields](/search/#integer-fields).

`$regex` on an integer column compares the number's decimal text (`CAST(CAST(col AS INTEGER) AS TEXT) LIKE …`; the inner cast is needed because the column stores a `REAL`).

### Vector Search

SQLite supports vector similarity search through the optional [`sqlite-vec`](https://github.com/asg017/sqlite-vec) extension. Vector search is **opt-in** — you must install the peer dependency and tell the driver to load the extension.

#### Install and enable

```bash
pnpm add sqlite-vec
```

```typescript
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { DbSpace } from "@atscript/db";

const driver = new BetterSqlite3Driver("./data.db", { vector: true });
const db = new DbSpace(() => new SqliteAdapter(driver));
```

When using a custom driver, set `hasVectorExt = true` after the extension is loaded so the adapter skips its capability probe. If the flag is omitted, the adapter runs `SELECT vec_version()` once and caches the result.

#### Declaring a vector field

Use the portable `@db.search.vector` annotation:

```atscript
@db.table "documents"
export interface Document {
  @meta.id
  id: number

  title: string

  @db.search.vector 1536, "cosine"
  embedding: number[]
}
```

`dimensions` is any positive integer matching your embedding model ([Vector Search](/search/vector-search)). Similarity options: `cosine` (default), `euclidean`, `dotProduct`.

#### Storage {#vector-storage}

- **With `sqlite-vec` loaded** — the vector column is a `BLOB`, and each vector is written as Float32: 4 bytes per number, in the host's byte order, the form `sqlite-vec` reads. The adapter creates a companion `vec0` virtual table per index (`<table>__vec__<indexName>`) with sync triggers, and routes `vectorSearch()` through KNN queries on that shadow table.
- **Without the extension** — vector fields are stored as JSON `TEXT` on the main table. The data is preserved, but `vectorSearch()` throws because no indexed similarity search is available.

Reads accept both forms, a Float32 `BLOB` and JSON text, through the table, a view over the vector and the HTTP API alike, and rows of either form are searched and indexed. A write of the whole vector stores it as Float32. An [array patch operator](/api/update-patch#read-modify-write) on the vector stores the result as JSON text.

Schema sync rebuilds the `vec0` table from the stored vectors when the index's dimensions, similarity or [pre-filter fields](/search/vector-search#pre-filtering) change. A stored vector of another length than the new `dimensions` cannot be indexed: sync logs a warning with their number, and searches leave those rows out until you write them again.

**DO / DON'T**

- **Do expect float32 precision.** A Float32 vector reads back as the nearest float32 number, so a stored `0.1` reads as `0.10000000149011612`. Compare a read vector with the written one using a tolerance, not exact equality.
- **Do decode both forms in your own SQL.** A query that reads the column directly gets a `BLOB` for a vector written whole and JSON text for one written by an array patch operator; `typeof(<column>)` returns `'blob'` or `'text'`.
- **Don't switch `sqlite-vec` on or off for an existing database** and expect schema sync to follow. The column's type depends on the extension, so the next sync refuses the table as a type change, `Type change on <table>.<column> (BLOB → json)` when the extension is gone or `(TEXT → json)` when it is new, until you add `@db.sync.method 'recreate'` or `'drop'` or migrate the table yourself. Rows of either form still read back meanwhile.

#### Querying

```typescript
const results = await documents.vectorSearch(queryEmbedding, {
  filter: { status: "published" },
  controls: { $limit: 10, $threshold: 0.8 },
});
```

`$threshold` is a minimum `$score` (`0`–`1`, MongoDB Atlas semantics); the adapter converts it to the matching `sqlite-vec` distance for the index's metric:

- **Cosine** (and `dotProduct`, which runs as cosine on SQLite): `distance <= 2 × (1 − threshold)`.
- **Euclidean**: `distance <= 1 / threshold − 1`. A threshold of `0` or below caps nothing.

Each row carries `$score` (higher = closer). See [Result fields](/search/vector-search#result-fields).

A `@db.search.filter` field that is a string, a `long` or a boolean is a partition key of the `vec0` table: an equality on it narrows the search itself. Every other condition, one on a `number` filter field (`number.int` too) or on a string with `@db.column.collate 'nocase'` included, applies to the rows the search found. One search reads at most 4096 rows: a larger `$skip + $limit` is refused with `INVALID_QUERY`.

::: tip
`sqlite-vec` is a native module — make sure your build target matches the platform you deploy to.
:::

### Calendar buckets

[Calendar buckets](/api/calendar-buckets) run through a deterministic SQL function, `atscript_bucket`, that the adapter registers on the connection when it is constructed. It computes labels with the Node.js runtime's time zone data.

Registration goes through the driver's optional `registerFunction(name, fn, opts)` hook. `BetterSqlite3Driver` implements it. A [custom driver](#custom-drivers) without it reports no bucket units: `/meta` omits `bucketUnits`, and a bucket query fails with `BUCKET_NOT_SUPPORTED` (HTTP 400). Don't register a function of your own named `atscript_bucket` on a shared connection.

### Aggregate expressions {#aggregate-expressions}

[Arithmetic and `first` / `last`](/api/aggregation#arithmetic-expressions) run in SQL. `first` / `last` need window functions, so **SQLite 3.25+** (the bundled `better-sqlite3` is newer). A result past the double range is `±Infinity`.

### Filters

All standard filter operators are supported (`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$and`, `$or`, `$not`). SQLite has no regex engine, so `$regex` patterns are converted to SQL `LIKE` expressions, which **ignore the case of ASCII letters** whatever the flags:

| Regex Pattern | SQL LIKE | Matches           |
| ------------- | -------- | ----------------- |
| `^abc`        | `abc%`   | Starts with "abc" |
| `end$`        | `%end`   | Ends with "end"   |
| `^exact$`     | `exact`  | Exact match       |
| `mid`         | `%mid%`  | Contains "mid"    |

```typescript
// Pattern matching
await users.findMany({
  filter: { name: { $regex: "^Ali" } },
  controls: {},
});
// -> WHERE name LIKE 'Ali%'
```

Anchors, `.`, `.*` and escaped literals convert. Anything else (a character class, an alternation, `\d`, another quantifier) is refused with `INVALID_QUERY` (HTTP 400): the filter never matches something other than what the pattern says.

### Relational predicates {#relational-predicates}

[`$some` / `$none` filters](/api/queries#relational-filters) render as correlated `EXISTS (SELECT 1 FROM … WHERE …)` / `NOT EXISTS` subqueries, in reads (FTS and vector search included) and in mutation filters.

SQLite does not index foreign-key columns by itself. Add a `@db.index.plain` on the foreign-key column of the `@db.rel.from` side and on both foreign-key columns of a `@db.rel.via` junction — the same advice as for [PostgreSQL](./postgresql#relational-predicates) — or each predicate scans the related table per candidate row.

### Table Recreation

SQLite does not support `ALTER COLUMN` for type changes. When schema sync detects a column type change, the adapter performs a safe table recreation:

1. Creates a new table with the updated schema
2. Copies data from the old table (with `COALESCE` for new NOT NULL columns)
3. Drops the old table and renames the new one into place

These steps run in one transaction: a step that fails rolls them all back, so the table keeps its rows and its full-text and vector indexes. Foreign key checks are temporarily disabled during recreation to avoid constraint errors on intermediate states. To opt a table into this behavior, annotate it with `@db.sync.method 'recreate'`. See [Schema Sync](/sync/) for details.

::: tip Copy the database before a migration
`VACUUM INTO` writes a consistent copy of a live database to a new file, on every SQLite driver and without stopping writers. Take one before a schema sync that rebuilds tables or runs [data steps](/sync/programmatic#data-steps), so you can go back:

```typescript
driver.exec(`VACUUM INTO '/backups/app-${Date.now()}.db'`);
await syncSchema(db, types, { dataSteps });
```

The target file must not exist yet. There is no adapter API for it — run it on the driver you created.
:::

### Read-Only Database Files {#read-only-files}

An app can serve a prebuilt SQLite file next to its own database, for example a reference catalog or a knowledge pack with fulltext search that ships with each release. Open the file in a second `DbSpace` over a read-only driver. `BetterSqlite3Driver` passes `better-sqlite3`'s own options through, so `readonly` and `fileMustExist` work as they do there:

```atscript
@db.table 'pack_articles'
@db.space 'pack'
@db.index.fulltext.language "english"
export interface PackArticle {
    @meta.id
    id: number

    @db.index.fulltext 'ft_text'
    title: string

    @db.index.fulltext 'ft_text'
    body: string
}
```

```typescript
import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import { BetterSqlite3Driver, SqliteAdapter, createAdapter } from "@atscript/db-sqlite";
import { modelsBySpace } from "./atscript.models";

// The app's own database: synced as usual
const db = createAdapter("./app.db");
await syncSchema(db, modelsBySpace.default);

// The prebuilt file: read-only, never synced
const packDriver = new BetterSqlite3Driver("./pack.db", { readonly: true, fileMustExist: true });
const pack = new DbSpace(() => new SqliteAdapter(packDriver, { ftsPrefix: [2, 3] }), {
  onClose: () => packDriver.close(),
});

const articles = pack.getTable(PackArticle);
await articles.search("quo*", {});
```

- Bind the file's models with `@db.space`, so the [model manifest](/sync/model-manifest#multi-database-apps-db-space) keeps them out of the app's own list and moost-db controllers find the space you register with `provideDbSpace(pack, "pack")`.
- Never run schema sync against the read-only space. Sync writes its own bookkeeping rows and would fail.
- Build the file with atscript-db: a build script that opens it with `createAdapter(path, options)`, runs `syncSchema` for the pack models and inserts the rows. The FTS5 tables and the triggers that keep them current then match what the adapter queries. Use the same models and the same `ftsTokenizers` / `ftsPrefix` when you build the file and when you serve it. A hand-written FTS5 schema is not supported.
- Reads, `search()` and aggregates work as on any space. Writes fail with SQLite's `attempt to write a readonly database` error.
- To update the data, ship a new file and reopen the space on it.

### In-Memory Databases

Pass `':memory:'` as the path to create an in-memory database — useful for tests and ephemeral data:

```typescript
const driver = new BetterSqlite3Driver(":memory:");
const db = new DbSpace(() => new SqliteAdapter(driver));
```

In-memory databases are lost when the process exits or the driver is closed.

### Custom Drivers

The `SqliteAdapter` accepts any object implementing `TSqliteDriver`. This lets you use `node:sqlite`, `sql.js`, or any other SQLite binding:

```typescript
interface TSqliteDriver {
  run(
    sql: string,
    params?: unknown[],
    opts?: { bigInts?: boolean },
  ): { changes: number; lastInsertRowid: number | bigint };
  all<T>(sql: string, params?: unknown[], opts?: { bigInts?: boolean }): T[];
  get<T>(sql: string, params?: unknown[], opts?: { bigInts?: boolean }): T | null;
  exec(sql: string): void;
  close(): void;
  /** Optional — registers a scalar SQL function; needed for calendar buckets. */
  registerFunction?(
    name: string,
    fn: (...args: any[]) => unknown,
    opts?: { deterministic?: boolean },
  ): void;
  /** Optional — set to `true` if the driver has the `sqlite-vec` extension loaded. */
  readonly hasVectorExt?: boolean;
}
```

When `hasVectorExt` is omitted, the adapter probes the connection by running `SELECT vec_version()` on first vector access. Set the flag explicitly to skip the probe.

`opts.bigInts` asks for every INTEGER of that statement — and a `run`'s `lastInsertRowid` — as a `bigint`. The adapter sets it on the row reads and inserts of a table or view with a [`long`](#exact-numbers) column only. better-sqlite3: `statement.safeIntegers(true)`; `node:sqlite`: `statement.setReadBigInts(true)`. A driver that ignores it reads a long beyond ±2^53 rounded.

The adapter recognises [contention](#concurrency-and-transactions) by the errors your driver throws. An error whose `code` starts with `SQLITE_BUSY` (as `better-sqlite3` sets it), or whose numeric `errcode` has the primary result code `SQLITE_BUSY` (`(errcode & 0xff) === 5`, as `node:sqlite` sets it), becomes the retryable `DbError("LOCK_TIMEOUT")`. A driver that throws errors with neither property keeps them as they are, and a retry loop keyed on `retryable` never retries them.

Example using Node.js built-in `node:sqlite`:

```typescript
import { SqliteAdapter } from "@atscript/db-sqlite";
import { DatabaseSync } from "node:sqlite";

const nodeDb = new DatabaseSync(":memory:");
const prepare = (sql, opts) => {
  const stmt = nodeDb.prepare(sql);
  stmt.setReadBigInts(opts?.bigInts === true); // exact `long` columns
  return stmt;
};
const driver = {
  run(sql, params, opts) {
    const { changes, lastInsertRowid } = prepare(sql, opts).run(...(params ?? []));
    return { changes: Number(changes), lastInsertRowid };
  },
  all(sql, params, opts) {
    return prepare(sql, opts).all(...(params ?? []));
  },
  get(sql, params, opts) {
    return prepare(sql, opts).get(...(params ?? [])) ?? null;
  },
  exec(sql) {
    nodeDb.exec(sql);
  },
  close() {
    nodeDb.close();
  },
  // Optional — enables calendar buckets (Node.js ≥ 22.13)
  registerFunction(name, fn, opts) {
    nodeDb.function(name, { deterministic: opts?.deterministic ?? false }, fn);
  },
};

const adapter = new SqliteAdapter(driver);
```

### BetterSqlite3Driver

The built-in `BetterSqlite3Driver` accepts either a file path (string) or a pre-created `better-sqlite3` `Database` instance:

```typescript
// From file path
const driver = new BetterSqlite3Driver("./data.db");

// From existing instance
import Database from "better-sqlite3";
const instance = new Database("./data.db", { verbose: console.log });
const driver = new BetterSqlite3Driver(instance);
```

#### Driver options

The second constructor argument accepts a few extra options on top of the standard `better-sqlite3` `Database` options:

```typescript
new BetterSqlite3Driver("./data.db", {
  vector: true, // load the optional `sqlite-vec` extension
  loadExtensions: ["/path/to/ext1.so"], // pass each path to `Database.loadExtension`
  statementCacheSize: 256, // prepared statements kept for reuse (LRU); 0 disables
  // any other `better-sqlite3` Database options are forwarded
});
```

The driver keeps the statements it prepares in a bounded least-recently-used cache keyed by SQL text (default 256 per connection), so a repeated query or insert is not re-prepared. Cached statements stay valid across schema changes (SQLite re-prepares them on their next run); `PRAGMA` statements are never cached.

The driver uses `createRequire` internally, so `better-sqlite3` (and `sqlite-vec`) remain optional dependencies — they are only loaded when `BetterSqlite3Driver` is instantiated with the corresponding option.

#### WAL mode and pragma tuning

The adapter sets `PRAGMA foreign_keys = ON` at connection time (required for FK enforcement) and toggles `foreign_keys` / `legacy_alter_table` during `recreate`-mode schema sync. It does **not** override journaling, synchronous, or busy-timeout pragmas — configure those on the underlying `better-sqlite3` `Database` before wrapping it:

```typescript
import Database from "better-sqlite3";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const sqlite = new Database("./data.db");
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("synchronous = NORMAL");
sqlite.pragma("busy_timeout = 5000");

const driver = new BetterSqlite3Driver(sqlite);
const adapter = new SqliteAdapter(driver);
```

See the [better-sqlite3 README](https://github.com/WiseLibs/better-sqlite3) for the full list of pragmas.

## Concurrency and transactions {#concurrency-and-transactions}

A SQLite driver is **one synchronous connection**, shared by every table of the space. Two async contexts cannot each own a transaction on it, and — worse — a statement from another request that runs while a transaction is open executes _inside_ that transaction (it sees uncommitted rows and is undone by a rollback). The adapter serialises the connection through a per-driver FIFO gate:

- `withTransaction` takes the gate, runs `BEGIN IMMEDIATE` (the write lock is taken up front, so a concurrent _process_ waits on `busy_timeout` instead of failing mid-transaction), and releases the gate on `COMMIT` / `ROLLBACK`. Concurrent `withTransaction` calls queue and run one after the other, so none fails with `cannot start a transaction within a transaction`.
- **Contention throws the retryable `DbError("LOCK_TIMEOUT")`**, with the driver error as `cause`. Contention is a lock wait: transactions take the write lock at `BEGIN IMMEDIATE` and statements outside one autocommit, so a read snapshot is never upgraded to a write. When another connection (another process, or a second `Database` on the same file) holds the database lock past `busy_timeout`, SQLite fails with `SQLITE_BUSY` (rarely another extended busy code, such as `SQLITE_BUSY_RECOVERY`). The adapter maps it wherever it happens: at `BEGIN IMMEDIATE`, on every read and write inside or outside a transaction, in schema operations (index create and drop included) and at `COMMIT`. `SQLITE_LOCKED` is a conflict on the same connection, not contention, and is thrown as it is. In every case, [retry the whole transaction](/api/transactions#retrying):
  - A busy `BEGIN IMMEDIATE` opened nothing and did not run the callback, so the whole `withTransaction` can simply be retried.
  - A busy statement did not run.
  - A busy `COMMIT` keeps the gate held until the transaction is rolled back, so no queued statement runs inside it.
  - In WAL mode a reader does not make `COMMIT` busy. Contention then shows up at `BEGIN IMMEDIATE` and at autocommit writes, once `busy_timeout` expires.
- Every read and write outside a transaction waits until no transaction is open, then runs autocommit. Inside your own transaction, statements run immediately (nested calls join it).
- The gate is keyed by driver instance: construct **one driver per database** (two `BetterSqlite3Driver` wrappers around one `Database` would get two gates).

```typescript
const db = createAdapter("./data.db", {
  transactionWaitTimeoutMs: 10_000, // waiters give up after 10 s (default: wait forever)
  transactionWaitWarnMs: 2_000, // warn through the adapter logger after 2 s (default 5000; 0 = off)
});
// or: new SqliteAdapter(driver, { transactionWaitTimeoutMs, transactionWaitWarnMs })
```

The same options object takes `viewJoinPruning: false` to read managed views as stored instead of [skipping their unused joins](/views/querying-views#performance-unused-joins-are-skipped), and `ftsTokenizers` to pick the [FTS5 tokenizer per language](#fulltext-tokenizers).

A waiter that exceeds `transactionWaitTimeoutMs` rejects with `DbError("TX_WAIT_TIMEOUT")`, which `@atscript/moost-db` maps to **503**. The timeout bounds the waiter's _total_ wait, however many transactions run ahead of it. The default is unbounded (like the mysql2 / pg pool defaults): a slow bulk import then delays concurrent requests instead of failing them. `transactionWaitTimeoutMs: 0` is a fail-fast mode — a statement or transaction that finds the connection busy rejects immediately instead of queueing.

**DO / DON'T**

- **Don't await external I/O inside `withTransaction`** (or inside a `moost-db` [`guardWrite`](/http/customization#guardwrite)) — a self-call to your own API from inside a transaction waits for itself, forever by default. Set `transactionWaitTimeoutMs` when you cannot rule that out.
- **Schema operations take the same connection gate**: `ensureTable`, `syncColumns`, `recreateTable`, `dropTablesByName` and the other schema methods hold the connection exclusively _without_ opening a transaction — they wait for an open transaction to finish, requests wait for them, and their `PRAGMA foreign_keys` toggles stay effective because the DDL never lands inside a request's transaction. The gate protects each step, not a whole `syncSchema` run: a multi-step sync releases the connection between steps, so run schema sync before serving traffic. A step that meets another connection's lock throws `LOCK_TIMEOUT`. The failing statement did not run, but earlier statements of the same schema call may have. Inside `syncSchema`, a table step that fails this way becomes that table's `error` entry, and the next run retries it.
- **Do** keep `journal_mode = WAL` + `busy_timeout` for multi-process deployments (see [WAL mode and pragma tuning](#wal-mode-and-pragma-tuning)); the gate only covers one process, and `BEGIN IMMEDIATE` blocks the event loop for up to `busy_timeout` under cross-process contention. A wait that outlasts `busy_timeout` throws the retryable `LOCK_TIMEOUT` (see above), so branch on `error.retryable` / `isRetryableDbError(error)`, never on the driver's `SQLITE_BUSY` code.
- A transaction on another adapter family (MySQL, MongoDB) is **not** a SQLite transaction: SQLite statements issued inside it still queue behind SQLite's own transactions and run autocommit — see [Transactions](/api/transactions#transaction-state-is-per-adapter-family).
- **Locking reads and isolation:** `{ lock }` on `findOne` / `findMany` / `findById` is accepted and does nothing extra inside `withTransaction`, because `BEGIN IMMEDIATE` already holds the database write lock. Every `withTransaction(fn, { isolation })` level is satisfied, since these transactions are serializable. A nested call with [`join: 'same'`](/api/transactions#join) is still compared with the level the outermost call asked for. For example, `{ isolation: 'read committed', join: 'same' }` inside a transaction opened without a level fails here exactly as on PostgreSQL. See [Locking reads](/api/transactions#locking-reads).

## Views

Managed [views](/views/) are created with `CREATE VIEW IF NOT EXISTS`. SQLite has no materialized views: `@db.view.materialized` creates a plain view, always live, and [`refresh()`](/views/querying-views#refreshing-materialized-views) does nothing.

A [first-row join](/views/#first-row-joins) renders as a correlated scalar subquery in the join's `ON` (no window functions):

```sql
LEFT JOIN "issues" AS "OldestOpenIssue"
  ON "OldestOpenIssue"."id" = (SELECT "OldestOpenIssue"."id" FROM "issues" AS "OldestOpenIssue"
      WHERE <condition> ORDER BY "OldestOpenIssue"."raised_at" ASC, "OldestOpenIssue"."id" ASC LIMIT 1)
```

It runs once per entry row; an index on the condition's join key plus the order keys (`(ticket_id, raised_at, id)`) keeps each lookup an index scan. SQLite (and MySQL) sort `NULL` first in ascending order natively.

[Computed columns](/views/computed-columns) cast every field and literal operand with `CAST(x AS REAL)` and divide with `NULLIF(divisor, 0)`, so `7 / 2 = 3.5` and division by zero is `NULL`.

## Derived Columns

A [`@db.column.derived`](/api/storage#derived-columns) field is a `GENERATED ALWAYS AS (…) VIRTUAL` column: `json_type()` guards the declared type and `json_extract()` reads the leaf, so a missing key, JSON `null` or a value of another type is `NULL`. Nothing is stored unless the column is indexed (SQLite materializes indexed virtual columns). Booleans are `1` / `0` in the column and read back as `true` / `false`. `@db.column.collate` applies after the generated clause. Adding one to a populated table is a plain `ADD COLUMN`; a changed extraction is a `DROP COLUMN` + `ADD COLUMN` (managed indexes dropped first) — no table recreation. Introspection uses `PRAGMA table_xinfo` (`hidden` = 2 virtual, 3 stored); a `recreateTable` copies every column but the generated ones, which the new table recomputes.

## Conflict-ignoring inserts {#insert-ignore}

`insertMany(rows, { onConflict: "ignore" })` ([CRUD](/api/crud#insert-ignore)) runs one `INSERT … ON CONFLICT DO NOTHING` per row inside the call's transaction — in-process, so the extra statements are cheap. A one-row call is that one statement, without a transaction. `DO NOTHING` without a target covers the primary key and every unique index; `changes === 0` marks a skipped row. `NOT NULL`, `CHECK` and foreign-key errors still raise (never `INSERT OR IGNORE`, which would swallow them). Requires SQLite 3.24+. `lockConflicts` ([CRUD](/api/crud#insert-ignore-lock)) is accepted and has no effect: the database-level write lock already serializes writers.

## Limitations

- **No ALTER COLUMN type changes** — column type modifications require full table recreation. Use `@db.sync.method 'recreate'` to opt in. See [Schema Sync](/sync/) for details.
- **FTS5-based fulltext search** — fulltext indexes are managed automatically, but FTS5 uses its own match syntax rather than standard SQL pattern matching.
- **No database schemas** — the `@db.schema` annotation is ignored (SQLite has no schema namespaces).
- **Vector search is opt-in via `sqlite-vec`** — see [Vector Search](#vector-search). Without the extension, `@db.search.vector` fields are stored as JSON `TEXT` and `vectorSearch()` throws.
- **No native boolean type** — booleans are stored as `INTEGER` (`0`/`1`).
- **`decimal` is a double** — exact to 15 significant digits (see [Exact numbers](#exact-numbers)); `long` is exact.
- **No native array/JSON operations** — array patch operators (`$insert`, `$remove`, …) use generic [read-modify-write](/api/update-patch#read-modify-write) instead of native operations. In `updateMany` that is one `UPDATE` per matched row, in one transaction — see [Array operators in `updateMany`](/api/update-patch#array-ops-update-many).
- **Synchronous driver** — both `better-sqlite3` and `node:sqlite` are synchronous; the adapter wraps calls in promises for the async `BaseDbAdapter` contract.
- **No native UUID generation** — UUIDs must be generated application-side.

## Utilities

The package exports `buildWhere` for constructing SQL WHERE clauses from filter objects — useful when writing custom queries outside the standard CRUD flow:

```typescript
import { buildWhere } from "@atscript/db-sqlite";

const { sql, params } = buildWhere({ status: "active", age: { $gte: 18 } });
// sql -> 'WHERE "status" = ? AND "age" >= ?'
// params -> ['active', 18]
```

## Next Steps

- [PostgreSQL](./postgresql) — full-featured adapter with pgvector and transactional DDL
- [MongoDB](./mongodb) — document-oriented adapter with Atlas Search
- [Adapter Overview](./) — feature comparison across all adapters

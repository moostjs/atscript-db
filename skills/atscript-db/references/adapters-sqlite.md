# adapters-sqlite (`@atscript/db-sqlite`)

`npm i @atscript/db-sqlite better-sqlite3` (`sqlite-vec` comes along). One file, in the process, for one server.

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, createAdapter, SqliteAdapter } from "@atscript/db-sqlite";

const db = createAdapter("./shop.db", { vector: true }); // or ":memory:"; db.close() closes the file

// own driver: WAL (recommended for servers), a logger
const driver = new BetterSqlite3Driver("./shop.db", { timeout: 2000 });
driver.exec("PRAGMA journal_mode = WAL");
driver.exec("PRAGMA synchronous = NORMAL");
const db2 = new DbSpace(() => new SqliteAdapter(driver, { transactionWaitTimeoutMs: 10_000 }), {
  onClose: () => driver.close(),
});
```

**One driver per file in a process**: two do not wait for each other (`database is locked`).

| Option                                                                            | Default |                                                                                             |
| --------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `transactionWaitTimeoutMs`                                                        | none    | longest wait of a call for an open transaction → `TX_WAIT_TIMEOUT` (503); `0` = do not wait |
| `transactionWaitWarnMs`                                                           | 5000    | warning to the logger of the `DbSpace`                                                      |
| `ftsTokenizers`, `ftsPrefix`                                                      | none    | [below](#text-search)                                                                       |
| `viewJoinPruning`                                                                 | `true`  |                                                                                             |
| `vector`, `loadExtensions`, `statementCacheSize`, `timeout` (5000), `readonly`, … |         | go to the driver                                                                            |

## Transactions

- One connection: one transaction at a time, **every other call of the app waits meanwhile, reads too**. Never wait for another service or your own HTTP API inside a transaction or a `guard`.
- Another process that writes: wait up to `timeout`, then `LOCK_TIMEOUT` with `retryable: true`: repeat the whole transaction. The process stands still while it waits.
- `lock` has no effect, every `isolation` is accepted (always serializable).
- Sync before the server starts: requests between its steps see half-done tables.

## Values

|                               |                                                            |
| ----------------------------- | ---------------------------------------------------------- |
| `number`, `number.int`, dates | `REAL`; as key `INTEGER`                                   |
| `long`                        | `INTEGER`, exact                                           |
| `decimal`                     | `REAL`: **15 digits**, `"12.50"` reads `"12.5"`            |
| lists, `@db.json`, geo points | JSON text; no filter by their parts                        |
| vectors                       | `BLOB` of 32-bit floats: `0.1` reads `0.10000000149011612` |

- `@db.column.collate 'nocase'` ignores the case of a to z; `'unicode'` and none compare exactly, byte order.
- `$regex`: only `^`, `$`, `.`, `.*`, escaped signs; else 400; always ignores a–z case.
- Foreign keys are enforced but have no index: add `@db.index.plain` to those you load or filter by.
- `@db.schema`, `@db.view.materialized` have no effect.

## Sync

- A changed type needs `@db.sync.method 'recreate'` (copies the rows; a value that does not fit fails the sync and the old table stays) or `'drop'`. Nullable, default and collation changes rebuild the table by themselves. Own indexes and triggers survive a rebuild.
- Copy before a risky sync: `driver.exec("VACUUM INTO './backup.db'")` (target must not exist). Never `cp` a running database.

## Text search

FTS5 table `<table>__fts__<index>`, all words must match, `tea*` works. Rules: [search.md](search.md).

- **Fields searched together need the same index name**: `@db.index.fulltext 'catalog'` on each.
- Word forms only for `@db.index.fulltext.language 'english'`. Others: `createAdapter(path, { loadExtensions: ["…/fts5stemmer"], ftsTokenizers: { german: "snowball german unicode61" } })`; every writing connection must load the extension.
- Parts of words: language `'none'` + `ftsTokenizers: { none: "trigram" }` (three letters and more).
- `ftsPrefix: [2, 3]` speeds up prefixes of these lengths.
- Own SQL on the FTS table: bind a `rowid` as `BigInt` or `CAST(? AS INTEGER)`, else ALL rows match.

## Vector search

`{ vector: true }`. Without it vectors are stored as JSON text and `vectorSearch()` throws. Switching it later changes the column type: sync wants `'recreate'`. At most 4,096 rows for `$skip` + `$limit`. `'dotProduct'` runs as cosine: normalize the vectors. A `@db.search.filter` field is applied inside the search with `=` on text, `long` and boolean fields. After a change of the length, old rows are found again only when rewritten.

## Read-only file next to the app

Build it with the same models and options (`syncSchema` + inserts in a script), ship it, open it as a second space: `createAdapter("./catalog.db", { readonly: true, fileMustExist: true })`, models with `@db.space 'catalog'`, HTTP: `provideDbSpace(catalog, "catalog")`. Do not sync it in the app.

## Own SQL, own driver

- `driver.all(sql, params)`, `.get`, `.run`, `.exec`: names of columns, not fields. `buildWhere(filter)` → `{ sql, params }` without the word `WHERE`.
- `TSqliteDriver` (synchronous): `run`, `all`, `get` (null if none), `exec`, `close`, `registerFunction?` (needed for calendar buckets), `hasVectorExt?`; honour `opts.bigInts` or `long` values are rounded; errors need `code` (`SQLITE_BUSY…`) or `errcode`. Example for `node:sqlite`: https://db.atscript.dev/adapters/sqlite-drivers

Docs: https://db.atscript.dev/adapters/sqlite , https://db.atscript.dev/adapters/sqlite-concurrency , https://db.atscript.dev/adapters/sqlite-search

# adapters-postgres (`@atscript/db-postgres`)

`npm i @atscript/db-postgres pg`. PostgreSQL 10 or newer.

```ts
import { createAdapter, PgDriver, PostgresAdapter } from "@atscript/db-postgres";

const db = createAdapter("postgresql://user:password@localhost:5432/shop", {
  max: 20, // options of a pg pool; ssl: { ca } for hosted servers
  textSearchConfigs: { french: "french_plain" }, // own text search configuration per language
});
// own driver: new DbSpace(() => new PostgresAdapter(new PgDriver(urlOrConfig, { logger })), { onClose: () => driver.close() })
```

- **Give `PgDriver` an address or a settings object, not your own `pg.Pool`.** With a pool you must set the type parsers yourself (types 20, 1114, 1184 → numbers), else ids read as text and dates are wrong, and listen for `error`, else a lost connection ends the process: https://db.atscript.dev/adapters/postgresql#own-pool
- Each open transaction holds one connection of the pool.

## Annotations (`PostgresPlugin()` from `@atscript/db-postgres/plugin` in `atscript.config`)

`@db.pg.type 'INET'` (field; a string field in a non-text type such as `uuid` or `INET` takes no `$regex`: 400, and `/meta` lists its `filterOps`), `@db.pg.collate 'tr-x-icu'` (interface, field; wins over `@db.column.collate`), `@db.pg.schema 'analytics'` (= `@db.schema`).

## Values

| Model                                              | Column                                                                                 |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `string`                                           | `TEXT`; `VARCHAR(n)` with `@expect.maxLength`; `VARCHAR(255)` as key or with a default |
| `number` / `number.int`                            | `DOUBLE PRECISION` / `INTEGER`; `NUMERIC` with `@db.column.precision`                  |
| `long`, counted keys, dates with `@db.default.now` | `BIGINT`                                                                               |
| `decimal`                                          | `NUMERIC(10,2)` or `@db.column.precision`: more digits are rounded, too large is a 400 |
| lists, `@db.json`                                  | `JSONB`; no filter by their parts                                                      |

- Collation: `'nocase'` = `CITEXT`; `'unicode'` = `und-x-icu` (alphabetic order, still exact), `'binary'` = `"C"`.
- Ascending `$sort` puts empty values LAST (other SQL databases first): use `$nulls`.
- An error inside a transaction breaks it: every later statement fails, even if you catch it.
- A value that does not fit, a text with `\0`, a bad pattern → `INVALID_QUERY` (400).
- Foreign keys have no index: add `@db.index.plain`. A view with a first-row join needs an index made by hand: `("customerId", "shippedAt" NULLS FIRST, id NULLS FIRST)`.

## Extensions

Sync installs them if the user may; else an administrator runs `CREATE EXTENSION` once, and the next sync converts stored columns.

| Feature       | Extension           | Without it                                 |
| ------------- | ------------------- | ------------------------------------------ |
| `'nocase'`    | `citext`            | the sync of the table fails                |
| vector search | `vector` (pgvector) | stored as `JSONB`, `vectorSearch()` throws |
| geo search    | `postgis`           | stored as `JSONB`, `GEO_NOT_SUPPORTED`     |

## Sync

- **Not one transaction**: steps before an error stay. Correct the data and run again. Only `@db.sync.method 'recreate'` is all or nothing.
- Types change in place through their text: one value that does not fit fails the sync; fewer digits are ROUNDED silently.
- The fill value of a new required column stays as its default in the database, so an older app can still insert.
- Never `CASCADE`: an own view or a foreign key of another table blocks a drop or a type change.
- A changed view is dropped and created again: `GRANT`s on it are lost.
- After an import with own ids the counter is behind: `asc db sync --force`.
- `@db.schema`: created by sync (needs `CREATE` on the database).
- `@db.view.materialized` is a real one: `view.refresh()`.

## Search

- Language English when none is given (`cup` finds "cups"); all words must match; no `tea*`.
- Ranking reads every match: for broad terms add a filter, a `$sort`, or `$rank: false`.
- Vectors: HNSW index only up to 2,000 numbers, above that a warning and a full scan; the length cannot change while vectors are stored (set them to `null` first). The search is approximate.
- `buildWhere(filter)` returns `?` placeholders.

Related: [search.md](search.md), [schema-sync.md](schema-sync.md). Docs: https://db.atscript.dev/adapters/postgresql , https://db.atscript.dev/adapters/postgresql-schema , https://db.atscript.dev/adapters/postgresql-search

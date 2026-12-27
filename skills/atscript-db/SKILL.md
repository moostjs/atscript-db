---
name: atscript-db
description: >-
  Use for @atscript/db, @atscript/db-{sqlite,postgres,mysql,mssql,mongo,memory,sql-tools},
  @atscript/moost-db, @atscript/db-client, or .as models with @db.* annotations.
  Covers DbSpace, adapters, CRUD, filters, patch/array ops, relations + nested
  writes, $some/$none, views (@db.alias, @db.compute), writable
  views (@db.view.writable), host-computed fields (@db.compute.host),
  @db.column.derived, text, vector and geo search ($search, @db.index.fulltext),
  schema sync (asc db sync, dataSteps, atscriptModels), transactions, locks,
  BaseDbAdapter, moost-db REST, security hooks (prepareRequest, hasField,
  transformFilter, guardWrite, checkWrite), actions (@DbAction, query targets,
  @DbActionsFrom, @InputForm), URL syntax, Client, validateRows, DbError, i18n,
  row versions ($cas), @db.table.ownedBy, @db.encrypted, @db.writeOnly, $groupBy/$having, calendar
  buckets, decimal/long, @db.writable.*, provideDbSpace, provideTestDbSpace.
  Out of scope (moostjs/atscript skill): .as syntax, @meta.*, @expect.*, asc,
  unplugin.
---

# atscript-db

Models in `.as` files become typed tables, a REST API and a typed client. `.as` syntax, `@meta.*`, `@expect.*`, `asc`: skill `moostjs/atscript` (`npx skills add moostjs/atscript`).

| Package                                                                                                                                                                     |                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `@atscript/db`                                                                                                                                                              | `DbSpace`, tables, views, relations, schema sync |
| `@atscript/db-sqlite` + `better-sqlite3`, `@atscript/db-postgres` + `pg`, `@atscript/db-mysql` + `mysql2`, `@atscript/db-mssql` + `mssql`, `@atscript/db-mongo` + `mongodb` | pick one adapter and its driver                  |
| `@atscript/db-memory`                                                                                                                                                       | tests, runtime data as a table                   |
| `@atscript/moost-db` + `moost` `@moostjs/event-http`                                                                                                                        | REST controllers                                 |
| `@atscript/db-client`                                                                                                                                                       | HTTP client for browser and Node.js              |
| `@atscript/db-sql-tools`                                                                                                                                                    | SQL builders, only for authors of adapters       |

Also `@atscript/core` and `@atscript/typescript`. Keep all `@atscript/*` packages up to date together.

## Quick start

```atscript
// src/todo.as
@db.table 'todos'
export interface Todo {
    @meta.id
    @db.default.increment
    id: number

    title: string

    @db.default false
    completed: boolean

    createdAt: number.timestamp.created
}
```

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Todo } from "./todo.as"; // never `import type`

const db = createAdapter("./app.db");
await syncSchema(db, [Todo]); // the list must hold ALL models: a table missing in it is dropped
const todos = db.getTable(Todo);

const { insertedId } = await todos.insertOne({ title: "ship it" });
await todos.findMany({
  filter: { completed: false },
  controls: { $sort: { createdAt: -1 }, $limit: 20 },
});
await todos.updateOne({ id: 1, completed: true }); // key (or a unique field) + changes; { matchedCount: 0 } if missing
await todos.deleteOne(1);
```

Configuration (`atscript.config`, plugins, build): [getting-started.md](references/getting-started.md).

**The model first:** everything true about one field stands in its `.as` model; a rule over several fields is code in `checkWrite`, on purpose; a meaning of your own app gets its own type or annotation. The page for it: https://atscript.dev/packages/typescript/idea

## Rules that prevent damage

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Schema sync drops what is not in the models**: tables missing in the list, removed or renamed fields (without `@db.column.renamed`). Use the generated list (`dbPlugin({ manifest })` → `atscriptModels`), `--dry-run` first, `--safe` in deployments. Treat `failed` and `refused` as a failed start. → [schema-sync.md](references/schema-sync.md)                                                                                                             |
| 2   | **Every REST controller is open until you close it.** Row rules need `transformFilter` AND `onWrite` AND `guardWrite` (`PATCH` / `PUT` do not see the filter); hidden fields need `hasField` AND `transformProjection`; `$with` and other controllers over the same table are ways around both. `/meta` protects nothing. → [moost-db.md](references/moost-db.md) Rows that belong to a customer: [`@db.table.ownedBy`](references/row-owner.md) instead of hooks. |
| 3   | A write that finds no row is no error: check `matchedCount` / `deletedCount` (over HTTP `PATCH` / `PUT` 200 with `matchedCount: 0`, `DELETE` 404).                                                                                                                                                                                                                                                                                                                 |
| 4   | To change a value by itself use `$inc` / `$dec` / `$mul`; to save an edited row send its version (`@db.column.version`, `$cas`). Never read, change and write back without one of them. → [patch.md](references/patch.md), [versioning.md](references/versioning.md)                                                                                                                                                                                               |
| 5   | A patch replaces a nested object and a list as a whole, unless `@db.patch.strategy 'merge'` or list operators. `replaceOne` / `PUT` clears what is left out.                                                                                                                                                                                                                                                                                                       |
| 6   | Several writes that belong together → `withTransaction`; nothing is undone on memory and on MongoDB without a replica set. No external calls inside; repeat the whole transaction when `isRetryableDbError(error)`. → [crud.md](references/crud.md)                                                                                                                                                                                                                |
| 7   | An id names ONE row, primary key first, then unique fields. Over HTTP an action may get a unique field instead of `id`: pass `...id` on.                                                                                                                                                                                                                                                                                                                           |
| 8   | `$limit` is not capped over HTTP (default 1,000 rows, none for totals and related rows); set a limit in `validateControls`.                                                                                                                                                                                                                                                                                                                                        |
| 9   | Related rows come only with `$with`. A filter by related rows is `{ customer: { $some: { … } } }`, never `"customer.name"`. → [relations.md](references/relations.md)                                                                                                                                                                                                                                                                                              |
| 10  | Nested writes of related rows need `@db.depth.limit N` on the model; over HTTP leave it out unless you check the related rows.                                                                                                                                                                                                                                                                                                                                     |
| 11  | `$search` on a table without search returns ALL rows over HTTP: check `searchable`. → [search.md](references/search.md)                                                                                                                                                                                                                                                                                                                                            |
| 12  | `decimal` and `long` are text in JavaScript: compare with `compareExact`, never `===`, `<` or `Number()`.                                                                                                                                                                                                                                                                                                                                                          |
| 13  | `@db.writeOnly` hides a field over HTTP only; `@db.encrypted` protects it in the database only. Secrets usually need both, passwords a hash. → [encryption.md](references/encryption.md)                                                                                                                                                                                                                                                                           |
| 14  | **Filters and data keep one form on every database, results do not**: equal text and unique keys (MySQL ignores case and accents, SQL Server case), `$ne` with empty values, order of empty values, `$regex`, `noAction`, locks, search. Test on the real database. → https://db.atscript.dev/adapters/differences                                                                                                                                                 |
| 15  | Import models as values: `import type` breaks decorators, forms and services injected by type. Switch off lint rules that rewrite such imports.                                                                                                                                                                                                                                                                                                                    |
| 16  | `@db.column 'name'` only for an existing schema or a naming convention of the database: queries and data always use the names of the model, own SQL those of the columns.                                                                                                                                                                                                                                                                                          |
| 17  | Generated files (`*.as.d.ts`, `atscript.d.ts`, the model list) come from `npx asc`: never edit them.                                                                                                                                                                                                                                                                                                                                                               |

## References: load only what you need

| Task                                                                                              | File                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| install, configure, connect, close                                                                | [getting-started.md](references/getting-started.md)                                                                                                                                                                                                                     |
| look up a `@db.*` annotation, defaults, indexes, collation                                        | [annotations.md](references/annotations.md)                                                                                                                                                                                                                             |
| tables, how fields are stored, views, joins, computed columns, materialized views                 | [tables-and-views.md](references/tables-and-views.md)                                                                                                                                                                                                                   |
| one model to read a view and write its table                                                      | [writable-views.md](references/writable-views.md)                                                                                                                                                                                                                       |
| view fields filled by the server (`computeHost`)                                                  | [host-computed.md](references/host-computed.md)                                                                                                                                                                                                                         |
| insert, update, replace, delete, bulk, skip existing rows, guards, transactions, locks, `DbError` | [crud.md](references/crud.md)                                                                                                                                                                                                                                           |
| `$inc`, list operators, merge, nested writes in a patch                                           | [patch.md](references/patch.md)                                                                                                                                                                                                                                         |
| filters, `$select`, `$sort`, paging, `$some` / `$none`, value types                               | [queries.md](references/queries.md)                                                                                                                                                                                                                                     |
| text search, snippets, vector search                                                              | [search.md](references/search.md)                                                                                                                                                                                                                                       |
| places on a map, `$distance`, `$geoWithin`                                                        | [geo-search.md](references/geo-search.md)                                                                                                                                                                                                                               |
| totals, `$groupBy`, conditions, `first` / `last`, totals of totals                                | [aggregation.md](references/aggregation.md)                                                                                                                                                                                                                             |
| groups by hour, day, week, month                                                                  | [calendar-buckets.md](references/calendar-buckets.md)                                                                                                                                                                                                                   |
| foreign keys, delete rules, `$with`, many-to-many, nested writes                                  | [relations.md](references/relations.md)                                                                                                                                                                                                                                 |
| validation, `validateRows`, `@normalize.*`                                                        | [validation.md](references/validation.md)                                                                                                                                                                                                                               |
| fields set only at create or only by updates                                                      | [write-lifecycle.md](references/write-lifecycle.md)                                                                                                                                                                                                                     |
| rows of many customers (tenants) in one table: `@db.table.ownedBy`, `of()`, `rowOwner()`          | [row-owner.md](references/row-owner.md)                                                                                                                                                                                                                                 |
| versions, `$cas`, retries, `touchMany`, conflicts                                                 | [versioning.md](references/versioning.md)                                                                                                                                                                                                                               |
| encrypted fields, keys, rotation                                                                  | [encryption.md](references/encryption.md)                                                                                                                                                                                                                               |
| `asc db sync`, `syncSchema`, renames, type changes, data steps, model list, errors of sync        | [schema-sync.md](references/schema-sync.md)                                                                                                                                                                                                                             |
| controllers, routes, hooks, permissions, `/meta`, errors, value help                              | [moost-db.md](references/moost-db.md)                                                                                                                                                                                                                                   |
| buttons: `@DbAction`, rules, forms                                                                | [actions.md](references/actions.md)                                                                                                                                                                                                                                     |
| an action on every matching row, `resolveQuery`                                                   | [query-targets.md](references/query-targets.md)                                                                                                                                                                                                                         |
| actions of a table on a view                                                                      | [view-actions.md](references/view-actions.md)                                                                                                                                                                                                                           |
| URLs: filters, settings, quoting                                                                  | [http-query-syntax.md](references/http-query-syntax.md)                                                                                                                                                                                                                 |
| `Client`, types, checks before sending, `/meta` in the client, work offline                       | [db-client.md](references/db-client.md)                                                                                                                                                                                                                                 |
| translated labels and errors, all lists of codes                                                  | [i18n.md](references/i18n.md)                                                                                                                                                                                                                                           |
| tests of tables and controllers                                                                   | [testing.md](references/testing.md)                                                                                                                                                                                                                                     |
| SQLite / PostgreSQL / MySQL / SQL Server / memory specifics                                       | [adapters-sqlite.md](references/adapters-sqlite.md), [adapters-postgres.md](references/adapters-postgres.md), [adapters-mysql.md](references/adapters-mysql.md), [adapters-mssql.md](references/adapters-mssql.md), [adapters-memory.md](references/adapters-memory.md) |
| MongoDB: driver, `_id`, collation, time series                                                    | [adapters-mongo.md](references/adapters-mongo.md)                                                                                                                                                                                                                       |
| `@db.mongo.*`, Atlas Search                                                                       | [mongo-annotations.md](references/mongo-annotations.md)                                                                                                                                                                                                                 |
| write an adapter, `SqlDialect` for engines without `LIMIT` or booleans                            | [creating-adapters.md](references/creating-adapters.md)                                                                                                                                                                                                                 |

## Where things are imported from

| From                                          |                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@atscript/db`                                | `DbSpace`, `DbError`, `isConflict`, `isRetryableDbError`, `withOptimisticRetry`, `parseArith`, `isDbEntityType`, `BaseDbAdapter`, types `FilterExpr`, `DbRow`, `DbPatch` |
| `@atscript/db/sync`                           | `syncSchema`, `planSchema`, `rewriteRowsStep`                                                                                                                            |
| `@atscript/db/ops`                            | `$inc`, `$insert`, `$remove`, … as functions                                                                                                                             |
| `@atscript/db/plugin`                         | `dbPlugin()` for `atscript.config`                                                                                                                                       |
| `@atscript/db/meta`, `@atscript/db/validator` | browser-safe helpers: `compareExact`, `serializeMetaType`, `planHostSelect`, `writableViewReadOnlyFields`; `writableIn`, `isDefaultedOnInsert`                           |
| `@atscript/db-<adapter>`                      | `createAdapter`, the adapter and driver classes; `/plugin` for its annotations (`PostgresPlugin`, `MysqlPlugin`, `MssqlPlugin`, `MongoPlugin`)                           |
| `@atscript/moost-db`                          | controllers, `provideDbSpace`, action decorators, refusals (`badRequest`, `notFoundError`); `/testing`                                                                   |
| `@atscript/db-client`                         | `Client`, `offlineInfo`, error classes, `bucketSeries`; `/validator`, `/offline`                                                                                         |

Documentation: https://db.atscript.dev

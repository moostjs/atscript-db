# getting-started

## Install

```bash
pnpm add @atscript/core @atscript/typescript @atscript/db   # @atscript/core is a RUNTIME dependency, not dev
pnpm add @atscript/db-sqlite better-sqlite3                  # one adapter with its driver
```

| Adapter                 | Driver                                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------- |
| `@atscript/db-sqlite`   | `better-sqlite3` (Node.js 22+); `sqlite-vec` for vectors comes with the package                      |
| `@atscript/db-postgres` | `pg` (`@types/pg` comes with the package); server extensions `vector`, `postgis`, `citext` as needed |
| `@atscript/db-mysql`    | `mysql2`                                                                                             |
| `@atscript/db-mssql`    | `mssql` 12+ (optional peer, install it); the server's Full-Text Search feature for `$search`         |
| `@atscript/db-mongo`    | `mongodb` 7 or 8 (8 needs Node.js 22.24)                                                             |
| `@atscript/db-memory`   | none, no plugin, no `asc db sync`                                                                    |

TypeScript also needs `@types/node` and `"types": ["node"]`, else errors inside the drivers' types.

## Configure

`atscript.config.js` (or `.mts`) at the project root:

```ts
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  // without a bundler: ts({ moduleExtension: ".as.js" }) and `npx asc -f dts,js`
  plugins: [ts(), dbPlugin({ manifest: "atscript.models.ts" })], // manifest: schema-sync.md § Model manifest
  // only for the command `asc db sync`; the app opens its own connection
  db: { adapter: "@atscript/db-sqlite", connection: "./app.db" },
});
```

- `include` / `exclude` patterns count from `rootDir`: with `rootDir: "src"` write `schema/**/*.as`, not `src/schema/**/*.as`. A pattern that matches nothing exits 1: no models found.
- Annotations of one database need its plugin: `PostgresPlugin()` from `@atscript/db-postgres/plugin` (`@db.pg.*`), `MysqlPlugin()` from `@atscript/db-mysql/plugin` (`@db.mysql.*`), `MssqlPlugin()` from `@atscript/db-mssql/plugin` (`@db.mssql.*`), `MongoPlugin()` from `@atscript/db-mongo/plugin` (`@db.mongo.*`, `mongo.objectId`).
- The `…/plugin` entries and `@atscript/db/shared` load the compiler: import them in the config and build scripts only, never in server code.

## Compile

| Project                                                 | Command                | Import         |
| ------------------------------------------------------- | ---------------------- | -------------- |
| with a bundler (`unplugin-atscript`)                    | `npx asc` (types only) | `./todo.as`    |
| without a bundler (`ts({ moduleExtension: ".as.js" })`) | `npx asc -f dts,js`    | `./todo.as.js` |

Run it again after each change of a model. Details: skill `moostjs/atscript`.

## Model, space, first call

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
import { Todo } from "./todo.as";

const db = createAdapter("./app.db"); // a DbSpace; ":memory:" in tests
await syncSchema(db, [Todo]); // ALL models: a tracked table missing here is dropped with its rows
const todos = db.getTable(Todo);

const { insertedId } = await todos.insertOne({ title: "ship it" });
const open = await todos.findMany({ filter: { completed: false } });
await todos.updateOne({ id: insertedId as number, completed: true });
await todos.deleteOne(insertedId as number);
```

`createAdapter(connection, driverOptions?)` exists in every adapter package. MongoDB: name the database in the address, else it is `test`. From the command line: `npx asc db sync` ([schema-sync.md](schema-sync.md)).

Own driver or pool: `new DbSpace(() => new SqliteAdapter(driver), options)`. The factory runs once per table; all adapters share one driver.

| `DbSpace` option | Default   |                                                          |
| ---------------- | --------- | -------------------------------------------------------- |
| `onClose`        | none      | runs at the end of `close()`: close your own driver here |
| `logger`         | silent    | `{ log, info, warn, error, debug }`                      |
| `encryption`     | none      | [encryption.md](encryption.md)                           |
| `unwritable`     | `"strip"` | [write-lifecycle.md](write-lifecycle.md)                 |

`db.getTable(Type)`, `db.getView(Type)` (a table there throws), `db.get(Type)` = either, read methods only. None of them creates anything in the database.

### Closing a space {#closing-a-space}

`await db.close()` after the server stopped taking requests (it does not wait for running queries). Idempotent; `await using db = createAdapter(…)` in scripts. A space from `createAdapter()` closes its driver, your own driver only through `onClose`. Afterwards every call throws `DbError("SPACE_CLOSED")` (503); `db.closed` is `true`. Several failures → one `AggregateError`. moost-db: `closeDbSpaces()` ([moost-db.md](moost-db.md#insert-ignore-and-closing-spaces)).

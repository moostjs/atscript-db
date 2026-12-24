---
outline: deep
description: Install Atscript DB, register the plugin, configure an adapter and create a DbSpace.
---

# Setup

This page is the canonical setup reference for Atscript's DB layer. It covers package installation, plugin registration, adapter configuration, and how to create a `DbSpace` — the entry point for all database operations.

::: warning Runtime build setup required
Application code that imports compiled `.as` files (`import { User } from "./schema/user.as"`) needs [`unplugin-atscript`](https://atscript.dev/packages/typescript/build-setup) wired into your bundler or dev server (Vite, Webpack, Rollup, esbuild, etc.). With `format: "dts"`, as in the config below, the CLI generates type declarations only — the runtime code is produced by the plugin.
:::

## Installing Packages

Every project needs the core trio plus one adapter package for your database:

```bash
# Core packages (always required)
pnpm add @atscript/core @atscript/typescript @atscript/db
```

Then add the adapter for your database:

::: code-group

```bash [SQLite]
pnpm add @atscript/db-sqlite better-sqlite3
```

```bash [PostgreSQL]
pnpm add @atscript/db-postgres pg
```

```bash [MongoDB]
pnpm add @atscript/db-mongo mongodb
```

```bash [MySQL]
pnpm add @atscript/db-mysql mysql2
```

```bash [Memory]
pnpm add @atscript/db-memory
```

:::

The memory adapter needs no driver and no plugin — it speaks only the portable `@db.*` layer. See [Memory](/adapters/memory) for its provider-backed and stored modes.

## Registering the DB Plugin

The `dbPlugin()` function registers all `@db.*` annotations (`@db.table`, `@db.index.*`, `@db.column.*`, `@db.default.*`, `@db.rel.*`, `@db.view.*`, `@db.search.*`, `@db.agg.*`, `@db.amount.currency.*`, `@db.unit.*`, `@db.patch.*`, etc.) and the `db.vector` and `db.currencyCode` primitive types. Call it in your config **before** compiling `.as` files:

```typescript
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  plugins: [ts(), dbPlugin()],
  // ...
});
```

`@atscript/db/plugin` loads the Atscript compiler (`@atscript/core`, which brings rolldown and its native binding). Import it only in `atscript.config.*` and other build-time code, never in server code. The adapters' `/plugin` entries and `@atscript/db/shared` (helpers for Atscript plugins) load it too. The runtime entries — `@atscript/db`, `@atscript/db/sync`, `@atscript/db/meta`, the adapters' main entries and `@atscript/moost-db` — never load it, so a bundled server does not pull in the compiler.

::: info Adapter-Specific Plugins
PostgreSQL, MySQL, and MongoDB ship their own plugins for adapter-specific annotations:

- **PostgreSQL**: `PostgresPlugin()` from `@atscript/db-postgres/plugin` — registers `@db.pg.*` annotations
- **MySQL**: `MysqlPlugin()` from `@atscript/db-mysql/plugin` — registers `@db.mysql.*` annotations
- **MongoDB**: `MongoPlugin()` from `@atscript/db-mongo/plugin` — registers `@db.mongo.*` annotations and the `mongo.objectId` primitive

Add them alongside `dbPlugin()` if you use adapter-specific features.
:::

## Configuration File

Create `atscript.config.mts` (or `atscript.config.ts`) in your project root:

::: code-group

```typescript [SQLite]
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-sqlite",
    connection: "./myapp.db",
  },
});
```

```typescript [PostgreSQL]
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";
import { PostgresPlugin } from "@atscript/db-postgres/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), PostgresPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-postgres",
    connection: "postgresql://user@localhost:5432/mydb",
  },
});
```

```typescript [MongoDB]
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";
import { MongoPlugin } from "@atscript/db-mongo/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), MongoPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-mongo",
    connection: "mongodb://localhost:27017/mydb",
  },
});
```

```typescript [MySQL]
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";
import { MysqlPlugin } from "@atscript/db-mysql/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), MysqlPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-mysql",
    connection: "mysql://root@localhost:3306/mydb",
  },
});
```

:::

The `db` section tells the CLI which adapter to use for [schema sync](/sync/) and how to connect. It accepts either a declarative object:

```typescript
db: {
  adapter: '@atscript/db-sqlite',   // adapter package name
  connection: './myapp.db',          // connection string or factory
  options: { /* adapter-specific */ },
  include: ['src/schema/**/*.as'],   // optional: limit which .as files are synced
  exclude: [],
}
```

Or a factory function for advanced setups:

```typescript
db: () => createCustomDbSpace();
```

## Creating a DbSpace

`DbSpace` is the runtime entry point. It manages adapter lifecycle, table/view instances, and cross-table discovery for relations.

```typescript
import { DbSpace } from "@atscript/db";
```

The constructor takes an **adapter factory** — a function that returns a new `BaseDbAdapter` instance. Share the driver / client across the factory so all tables in the space talk to the same connection.

::: code-group

```typescript [SQLite]
import { SqliteAdapter, BetterSqlite3Driver } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./myapp.db");
const db = new DbSpace(() => new SqliteAdapter(driver));
```

```typescript [PostgreSQL]
import { PostgresAdapter, PgDriver } from "@atscript/db-postgres";

const driver = new PgDriver("postgresql://user@localhost:5432/mydb");
const db = new DbSpace(() => new PostgresAdapter(driver));
```

```typescript [MongoDB]
import { MongoAdapter } from "@atscript/db-mongo";
import { MongoClient } from "mongodb";

const client = new MongoClient("mongodb://localhost:27017");
await client.connect();
const db = new DbSpace(() => new MongoAdapter(client.db("mydb"), client));
```

Pick the DB name explicitly via `client.db("name")` — calling `client.db()` without an argument returns the default DB from the URI, which is easy to forget when the URI is built dynamically.

```typescript [MySQL]
import { MysqlAdapter, Mysql2Driver } from "@atscript/db-mysql";

const driver = new Mysql2Driver("mysql://root@localhost:3306/mydb");
const db = new DbSpace(() => new MysqlAdapter(driver));
```

```typescript [Memory]
import { MemoryAdapter } from "@atscript/db-memory";

// No driver, no connection — storage is an in-process Map per table.
const db = new DbSpace(() => new MemoryAdapter());
```

:::

::: tip createAdapter Shorthand
Each adapter package exports a `createAdapter()` function that creates the driver and `DbSpace` in one call:

```typescript
import { createAdapter } from "@atscript/db-sqlite";
const db = createAdapter("./myapp.db");

import { createAdapter } from "@atscript/db-postgres";
const db = createAdapter("postgresql://user@localhost:5432/mydb");

import { createAdapter } from "@atscript/db-mongo";
const db = createAdapter("mongodb://localhost:27017/mydb");

import { createAdapter } from "@atscript/db-mysql";
const db = createAdapter("mysql://root@localhost:3306/mydb");

import { createAdapter } from "@atscript/db-memory";
const db = createAdapter(); // in-memory, no connection string
```

:::

## Ownership and Closing the Space {#closing}

A `DbSpace` closes only what it was handed. Adapters it creates through the factory are always its own; a driver or client you pass in through the factory stays yours unless you give the space an `onClose` hook:

```typescript
const driver = new PgDriver("postgresql://user@localhost:5432/mydb");
const db = new DbSpace(() => new PostgresAdapter(driver), {
  onClose: () => driver.close(), // the space closes what you hand it
});
```

The `createAdapter()` shorthand (above) builds the driver itself and wires this hook, so `db.close()` ends its pool / client / file handle.

```typescript
await db.close(); // idempotent: later calls return the same promise
db.closed; // true

// or scoped, with explicit resource management:
await using db = createAdapter("./myapp.db");
```

`close()` marks the space closed, calls `dispose()` on every adapter the space created, then runs `onClose`. Every step is attempted; failures are collected into one `AggregateError`. Afterwards `getTable` / `getView` / `get` / `getAdapter` and every operation on an existing table or view handle throw `DbError("SPACE_CLOSED")` (HTTP 503 in moost-db).

`close()` does not cancel or drain running queries — call it after the server stopped accepting requests (pool shutdown waits for connections that are checked out; SQLite closes synchronously). With moost-db use [`closeDbSpaces()`](/http/#closing-spaces).

## Registering Types

Get typed table and view instances by passing compiled `.as` types to the space:

```typescript
import { User } from "./schema/user.as";
import { ActiveUsers } from "./schema/active-users.as";

const users = db.getTable(User); // AtscriptDbTable<typeof User>
const activeUsers = db.getView(ActiveUsers); // AtscriptDbView<typeof ActiveUsers>
```

If you don't know whether a type is a table or view, use `get()` — it auto-detects by checking for `@db.view` or `@db.view.for` metadata:

```typescript
const readable = db.get(SomeType); // table or view, auto-detected
```

All three methods are **lazy** — the table/view and its adapter are created on first access and cached (via `WeakMap`) for subsequent calls.

## Accessing the Adapter

Use `db.getAdapter(Type)` when you need the underlying adapter — for example, to start a [transaction](/api/transactions) or call adapter-specific helpers:

```typescript
import { User } from "./schema/user.as";

const adapter = db.getAdapter(User);
await adapter.withTransaction(async () => {
  // ...
});
```

`table.getAdapter()` returns the same instance. Any adapter in the space can drive a transaction — all tables in the same async context automatically join it.

## Next Steps

- [Tables & Fields](/api/tables) — Field types, nested objects, column mappings
- [Storage & Nested Objects](/api/storage) — How nested objects are stored
- [CRUD Operations](/api/crud) — Insert, read, update, delete
- [Schema Sync](/sync/) — Automatic schema migrations
- [Adapters](/adapters/) — Adapter-specific configuration and features

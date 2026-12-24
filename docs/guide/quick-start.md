---
outline: deep
description: Build a typed, database-backed app from one .as model on SQLite, PostgreSQL, MySQL or MongoDB.
---

# Quick Start

<!--@include: ./_experimental-warning.md-->

This guide builds on the [TypeScript Quick Start](https://atscript.dev/packages/typescript/quick-start) — you will use the same `.as` model-driven workflow to create a database-backed application with typed CRUD operations.

::: tip What You Will Build
A **Todo app** backed by a single database table. At the end, a brief two-table example shows how relations work.
:::

::: info Recommended Reading
If you are new to Atscript, start with the [TypeScript Quick Start](https://atscript.dev/packages/typescript/quick-start) first. This guide assumes you are familiar with `.as` syntax and the compilation workflow.
:::

## 1. Install Dependencies

You need Node.js 20.19+ or 22.12+. In an empty folder, create an ES module project first:

```bash
pnpm init
pnpm pkg set type=module
```

Then install Atscript, the adapter and its driver:

::: code-group

```bash [SQLite]
pnpm add @atscript/core @atscript/typescript @atscript/db @atscript/db-sqlite better-sqlite3
```

```bash [PostgreSQL]
pnpm add @atscript/core @atscript/typescript @atscript/db @atscript/db-postgres pg
```

```bash [MongoDB]
pnpm add @atscript/core @atscript/typescript @atscript/db @atscript/db-mongo mongodb
```

```bash [MySQL]
pnpm add @atscript/core @atscript/typescript @atscript/db @atscript/db-mysql mysql2
```

```bash [Memory]
pnpm add @atscript/core @atscript/typescript @atscript/db @atscript/db-memory
```

:::

::: info Following along with the memory adapter?
The memory adapter has no persistence, no driver, and no CLI sync step — it is meant for runtime-owned surfaces and tests, not the persisted Todo app this tutorial builds. Leave the `db` block out of the config in step 2 and skip step 5: call `syncSchema(db, [Todo])` at runtime instead of `npx asc db sync`, and construct the space with `createAdapter()` from `@atscript/db-memory`. See the [Memory adapter page](/adapters/memory) for the full flow.
:::

`.as` files are compiled by your bundler: neither TypeScript nor Node.js can import them on its own. This guide uses Vite. For other tools, see [Build Setup](https://atscript.dev/packages/typescript/build-setup).

```bash
pnpm add -D vite unplugin-atscript
```

## 2. Configure Atscript

Create `atscript.config.mts` in your project root:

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

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-postgres",
    connection: "postgresql://user:password@localhost:5432/myapp",
  },
});
```

```typescript [MongoDB]
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-mongo",
    connection: "mongodb://localhost:27017/myapp",
  },
});
```

```typescript [MySQL]
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  format: "dts",
  db: {
    adapter: "@atscript/db-mysql",
    // allowPublicKeyRetrieval: for a local server without TLS
    connection: "mysql://user:password@localhost:3306/myapp?allowPublicKeyRetrieval=true",
  },
});
```

:::

The `db` section tells the CLI which adapter to use for schema sync and where to find your database.

For Vite, create `vite.config.ts` next to it:

```typescript
import { defineConfig } from "vite";
import atscript from "unplugin-atscript/vite";

export default defineConfig({
  plugins: [atscript()],
});
```

## 3. Define Your Schema

Create `src/schema/todo.as`:

```atscript
@db.table 'todos'
export interface Todo {
    @meta.id
    @db.default.increment
    id: number

    title: string

    description?: string

    @db.default false
    completed?: boolean

    @db.default.now
    createdAt?: number.timestamp
}
```

This defines a `todos` table with an auto-incrementing primary key, a required `title`, an optional `description`, a `completed` flag that defaults to `false` when omitted, and a `createdAt` timestamp set automatically on insert.

## 4. Compile

```bash
npx asc
```

This generates type declarations (`.as.d.ts`) from your `.as` files so TypeScript can resolve types in `.ts` imports. Runtime code (`.as.js`) is not needed here — the bundler generates it in-memory via [unplugin-atscript](https://atscript.dev/packages/typescript/build-setup).

## 5. Sync Your Schema

```bash
npx asc db sync
```

Schema sync inspects your `@db.*` annotations, compares them against the live database, and applies any changes — creating tables, adding columns, and syncing indexes. See [Schema Sync](/sync/) for details.

For the model above, the first run creates the table:

```text
Tables:
  + todos — created
```

## 6. Use in Your Application

Create `src/main.ts`:

::: code-group

```typescript [SQLite]
import { createAdapter } from "@atscript/db-sqlite";
import { Todo } from "./schema/todo.as";

const db = createAdapter("./myapp.db");
```

```typescript [PostgreSQL]
import { createAdapter } from "@atscript/db-postgres";
import { Todo } from "./schema/todo.as";

const db = createAdapter("postgresql://user:password@localhost:5432/myapp");
```

```typescript [MongoDB]
import { createAdapter } from "@atscript/db-mongo";
import { Todo } from "./schema/todo.as";

const db = createAdapter("mongodb://localhost:27017/myapp");
```

```typescript [MySQL]
import { createAdapter } from "@atscript/db-mysql";
import { Todo } from "./schema/todo.as";

const db = createAdapter("mysql://user:password@localhost:3306/myapp?allowPublicKeyRetrieval=true");
```

:::

`createAdapter()` opens the connection and returns a `DbSpace`, the entry point to your tables. To pass a driver or a client of your own, see [Setup](/guide/setup#creating-a-dbspace).

Then use the table API in the same file — it is the same regardless of adapter:

```typescript
// Get a typed table
const todos = db.getTable(Todo);

// Insert
await todos.insertOne({ title: "Learn Atscript" });

// Query with filter and sort
const pending = await todos.findMany({
  filter: { completed: false },
  controls: { $sort: { createdAt: -1 } },
});
console.log(pending);

// Update
await todos.updateOne({ id: 1, completed: true });

// Delete
await todos.deleteOne(1);

await db.close();
```

Build it and run it:

```bash
npx vite build --ssr src/main.ts
node dist/main.js
```

It prints the row it found, with the generated key and the defaults filled in:

```text
[
  {
    id: 1,
    title: 'Learn Atscript',
    description: null,
    completed: false,
    createdAt: 1798115124066
  }
]
```

Every operation is fully typed — `insertOne` requires `title` (the only non-optional, non-defaulted field), and `findMany` returns `Todo[]` with the correct shape.

## 7. Bonus: Adding Relations

Suppose each todo belongs to a category. Add a second `.as` file:

```atscript
@db.table 'categories'
export interface Category {
    @meta.id
    @db.default.increment
    id: number

    name: string
}
```

Then update `todo.as` to reference it:

```atscript
import { Category } from './category'

@db.table 'todos'
export interface Todo {
    @meta.id
    @db.default.increment
    id: number

    title: string
    description?: string

    @db.default false
    completed?: boolean

    @db.default.now
    createdAt?: number.timestamp

    @db.rel.FK
    categoryId?: Category.id

    @db.rel.to
    category?: Category
}
```

Run `npx asc` and `npx asc db sync` again: sync creates the `categories` table and adds the `categoryId` column with its foreign key.

Now you can write a todo together with its category, and load both in a single call. Put this before `db.close()` in `src/main.ts`, then build and run again:

```typescript
await todos.insertOne({ title: "Ship it", category: { name: "Work" } });

const todosWithCategory = await todos.findMany({
  controls: { $with: [{ name: "category" }] },
});
// todosWithCategory[0].category?.name → 'Work'
```

See [Relations](/relations/) for the full guide on TO, FROM, and VIA relation types.

## Next Steps

- [Tables & Fields](/api/tables) — field types, primary keys, column mappings
- [Storage & Nested Objects](/api/storage) — how nested objects and arrays are stored
- [Defaults & Generated Values](/api/defaults) — auto-generated values and static defaults
- [Relations](/relations/) — foreign keys, reverse relations, and many-to-many
- [Queries & Filters](/api/queries) — advanced filtering, sorting, and pagination
- [HTTP API](/http/) — expose your tables as REST endpoints

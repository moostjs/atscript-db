---
description: Add Atscript DB to a project - packages per database, the configuration file, TypeScript settings, and what may be loaded at build time only.
---

# Installation

For a first try, take the [Quick Start](/guide/quick-start). This page is for adding Atscript DB to a project that you already have, with the database of your choice.

## Packages

You need Node.js 20.19 or newer (with Node.js 22: 22.12 or newer). The current SQLite driver needs Node.js 22. Install the packages for your database, each with its driver:

::: code-group

```bash [SQLite]
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-sqlite better-sqlite3
```

```bash [PostgreSQL]
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-postgres pg
```

```bash [MySQL, MariaDB]
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-mysql mysql2
```

```bash [SQL Server]
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-mssql mssql
```

```bash [MongoDB]
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-mongo mongodb@7
```

:::

::: warning `@atscript/core` is a normal dependency here
`@atscript/db` loads a small part of it at runtime. As a dev dependency it is missing in production, and the app stops with `Cannot find package '@atscript/core'`.
:::

With TypeScript, also install the types of Node.js:

```bash
npm install -D typescript @types/node
```

For tests, `@atscript/db-memory` keeps the tables [in memory](/adapters/memory). It has no driver, and you create its tables [from your code](/sync/at-startup), not with `asc db sync`.

## Configuration file

`atscript.config.js` stands in the root of your project. `dbPlugin()` adds the `@db.*` annotations, and `db` says which database `asc db sync` works on. The other fields are those of [Atscript](https://atscript.dev/packages/typescript/configuration):

```js
// atscript.config.js
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  db: {
    adapter: "@atscript/db-postgres",
    connection: () => process.env.DATABASE_URL,
  },
});
```

| Database       | `adapter`                 | `connection`, for example                          |
| -------------- | ------------------------- | -------------------------------------------------- |
| SQLite         | `"@atscript/db-sqlite"`   | `"./shop.db"`                                      |
| PostgreSQL     | `"@atscript/db-postgres"` | `"postgresql://user:password@localhost:5432/shop"` |
| MySQL, MariaDB | `"@atscript/db-mysql"`    | `"mysql://user:password@localhost:3306/shop"`      |
| SQL Server     | `"@atscript/db-mssql"`    | `"mssql://user:password@localhost:1433/shop"`      |
| MongoDB        | `"@atscript/db-mongo"`    | `"mongodb://localhost:27017/shop"`                 |

`connection` is the address, or a function that returns it, such as the one above. More settings, such as options of the driver, a choice of files or a [`DbSpace`](/guide/connect) of your own, are in [Connect the Command](/sync/configuration).

`db` is only for the command. Your app opens [its own connection](/guide/connect).

### Annotations of one database

PostgreSQL, MySQL, SQL Server and MongoDB have annotations of their own. Add the plugin when you use them:

| Annotations                     | Plugin                                                 |
| ------------------------------- | ------------------------------------------------------ |
| `@db.pg.*`                      | `PostgresPlugin()` from `@atscript/db-postgres/plugin` |
| `@db.mysql.*`                   | `MysqlPlugin()` from `@atscript/db-mysql/plugin`       |
| `@db.mssql.*`                   | `MssqlPlugin()` from `@atscript/db-mssql/plugin`       |
| `@db.mongo.*`, `mongo.objectId` | `MongoPlugin()` from `@atscript/db-mongo/plugin`       |

```js
plugins: [ts(), dbPlugin(), PostgresPlugin()],
```

## Compile the models

Neither Node.js nor TypeScript can read `.as` files. There are two ways:

| Your project      | Setting in `atscript.config.js`     | Command             | You import       |
| ----------------- | ----------------------------------- | ------------------- | ---------------- |
| with a bundler    | `ts()`                              | `npx asc`           | `"./shop.as"`    |
| without a bundler | `ts({ moduleExtension: ".as.js" })` | `npx asc -f dts,js` | `"./shop.as.js"` |

- **With a bundler**, add [`unplugin-atscript`](https://atscript.dev/packages/typescript/build-setup) to Vite, webpack, Rollup or esbuild. It makes the running code. `npx asc` only writes the types.
- **Without a bundler**, [`asc`](https://atscript.dev/packages/typescript/cli) writes both, as in the [Quick Start](/guide/quick-start).

Run the command again after each change of a model. The [VS Code extension](https://atscript.dev/packages/vscode/) updates the types when you save.

The `tsconfig.json` is the one that [Atscript needs](https://atscript.dev/packages/typescript/installation#typescript-settings), with `"types": ["node"]` in its `compilerOptions`. Without it, TypeScript reports errors inside the packages of the drivers. The REST API needs [two more settings](/http/setup) for decorators.

## For the build only {#build-only}

These entries load the whole compiler. Import them only in `atscript.config.js` and in build scripts, never in the code of your server:

- `@atscript/db/plugin`, and `/plugin` of `@atscript/db-postgres`, `@atscript/db-mysql`, `@atscript/db-mssql` and `@atscript/db-mongo`
- `@atscript/db/shared`, which has helpers for authors of Atscript plugins

All other entries are made for your server: `@atscript/db`, `@atscript/db/sync`, the packages of the databases, and `@atscript/moost-db`.

## Next steps

- [Connect to the Database](/guide/connect): open the connection in your app
- [Tables](/api/tables): describe your data
- [Schema Sync](/sync/): what happens when a model changes, on your laptop and in production

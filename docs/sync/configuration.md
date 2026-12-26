---
description: "Tell asc db sync which database and which models to use: an address or a function, include and exclude, models from packages, several databases."
---

# Connect the Command

`asc db sync` reads the field `db` of `atscript.config.js`. [Installation](/guide/setup#configuration-file) shows a complete file, and the [docs of Atscript](https://atscript.dev/packages/typescript/configuration) explain its other fields.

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

| Field        | Meaning                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `adapter`    | the package for your database                                                                                            |
| `connection` | the address as text, or a function that returns it. The function may be `async`                                          |
| `options`    | options for the driver and the adapter, the second argument of [`createAdapter()`](/guide/connect#options-of-the-driver) |
| `include`    | only these `.as` files. Replaces `include` of the whole configuration                                                    |
| `exclude`    | not these files. Replaces `exclude` of the whole configuration                                                           |

The address is a text for every database, for MySQL too: `"mysql://user:password@localhost:3306/shop"`. More settings, such as `ssl`, go into `options`. On SQL Server, encryption and time limits are [keys of the address](/adapters/mssql-connect#url) instead, and `options` takes only `pool` and `logger`. [Installation](/guide/setup#configuration-file) has an address for each database.

A function runs only when you sync. So a build without `DATABASE_URL` still works.

::: tip Not for the memory database
`@atscript/db-memory` lives in your process, so the command cannot reach it. Create its tables [from your code](./at-startup).
:::

## Your own connection

`db` can be a function that returns a [`DbSpace`](/guide/connect#creating-a-dbspace). You need this for an option of the space, above all for the keys of [encrypted fields](/api/encryption). With `@db.encrypted` in a model and without keys the command stops:

```js
import { DbSpace } from "@atscript/db";
import { PgDriver, PostgresAdapter } from "@atscript/db-postgres";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  db: () => {
    const driver = new PgDriver(process.env.DATABASE_URL);
    return new DbSpace(() => new PostgresAdapter(driver), {
      encryption: { defaultKeyId: "k1", keys: { k1: process.env.DB_KEY_1 } },
      onClose: () => driver.close(),
    });
  },
});
```

`include` and `exclude` of the whole configuration hold then.

## Choose the files {#scoping-sync-to-specific-files}

Without a setting, sync takes all `.as` files of the project. Files without tables or views do no harm. With `include` you name the files yourself:

```js
db: {
  adapter: "@atscript/db-sqlite",
  connection: "./shop.db",
  include: ["db/**/*.as"], // the files in src/db
},
```

::: danger Two mistakes with `include` and `exclude`
- **The patterns count from `rootDir`.** With `rootDir: "src"`, the pattern `src/db/**/*.as` matches nothing. The command says that it found no model and ends with exit code 1.
- **A file that you exclude is a table that you delete.** If `orders` was synced before and you exclude its file, the plan says `- orders — drop table`.
:::

## Models from packages {#packaged-models}

If a package brings tables of its own, add its models in the field `models`, next to `db`:

```js
export default defineConfig({
  // …
  models: () => import("some-package/models"),
});
```

The function returns a list of models, a module, or lists of these. Every table and view in it is taken once. The command prints `Loaded 2 packaged model(s) from config.models`. If the function throws, the command ends with exit code 1.

A package that has only `.as` files cannot be imported by Node.js. [Export its model again](https://atscript.dev/packages/typescript/ad-hoc-annotations#export-rules) from an `.as` file of yours:

```atscript
import { PackagedModel } from 'some-package/models'

export annotate PackagedModel {}
```

If you use a model of a package and do not add it, the command says so: `Not managed by this sync, declared in a package: …`. A table that was synced before is deleted then, as with `exclude`.

## Several databases {#several-databases}

The command works on one database, and [`@db.space`](./model-manifest#multi-database-apps-db-space) means nothing to it: it creates the tables of all spaces there. Write one configuration per database, and give each its own files:

```bash
npx asc db sync -c atscript.shop.config.js
npx asc db sync -c atscript.analytics.config.js
```

```js
// atscript.analytics.config.js
export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin()],
  db: {
    adapter: "@atscript/db-postgres",
    connection: () => process.env.ANALYTICS_URL,
    include: ["analytics/**/*.as"],
  },
});
```

The first one gets `exclude: ["analytics/**"]`. Or [sync from your code](./model-manifest#multi-database-apps-db-space), where the spaces are lists of their own.

## Next steps

- [The Sync Command](./cli)
- [Deploy](./ci-cd)

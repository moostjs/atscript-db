---
description: "Let Atscript DB write the list of all your tables and views, so that syncSchema() never misses one: turn it on, leave models out, several databases."
---

# Generated List of Models

`syncSchema()` needs all your models. One that you forget is not created, or deleted if it was synced before. Let `asc` write the list:

```js
// atscript.config.js
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [
    ts({ moduleExtension: ".as.js" }),
    dbPlugin({ manifest: { path: "models.ts", moduleExtension: ".as.js" } }),
  ],
});
```

```bash
npx asc -f dts,js
```

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { atscriptModels } from "./models.ts";

export const db = createAdapter("./shop.db");

await syncSchema(db, atscriptModels, { onError: "throw" });
```

- **The path counts from `rootDir`.** `"models.ts"` is `src/models.ts` here.
- [`moduleExtension`](https://atscript.dev/packages/typescript/plugin-options#moduleextension) is the same as in `ts()`. With a [bundler](/guide/setup#compile-the-models) leave out both, and write `dbPlugin({ manifest: "models.ts" })`.
- `npx asc` and `npx asc -f dts` write the file. `asc -f js` alone does not, and neither does `asc db sync`.
- Commit the file, and do not edit it.

## What is in it

```ts
// src/models.ts
import { Visit } from "./analytics.as.js";
import { Customer } from "./shop.as.js";
import { OpenOrder } from "./shop.as.js";
import { Order } from "./shop.as.js";

export const dbTables = [Visit, Customer, Order] as const;
export const dbViews = [OpenOrder] as const;
/** Every @db.table / @db.view model in this project. */
export const atscriptModels = [...dbTables, ...dbViews] as const;
/** Models grouped by @db.space (absent annotation → "default"). */
export const modelsBySpace = {
  default: [Customer, OpenOrder, Order] as const,
  analytics: [Visit] as const,
} as const;
```

It has every exported interface with `@db.table` or `@db.view`. If two files export the same name, the second one is `Order_1`.

## Leave out or add models

The file is only a list. What you do with it is up to you:

```ts
// a table that another app takes care of
await syncSchema(
  db,
  atscriptModels.filter((model) => model !== Visit),
);

// a model from a package
await syncSchema(db, [...atscriptModels, PackagedModel]);
```

A table that you leave out is deleted if this database had it in an earlier sync. If a model that stays still refers to it, the run is refused instead: `Cannot drop "customers": it is still referenced by orders.customerId (@db.rel.FK)`.

## Several databases: `@db.space` {#multi-database-apps-db-space}

`@db.space` says to which database a model belongs. The name is up to you:

```atscript
// src/analytics.as
@db.table 'visits'
@db.space 'analytics'
export interface Visit {
    @meta.id
    id: number.int

    page: string
}
```

`modelsBySpace` has one list for each name. Models without the annotation are in `default`:

```ts
await syncSchema(shopDb, modelsBySpace.default);
await syncSchema(analyticsDb, modelsBySpace.analytics);
```

- A view does not take the space of its table. Write the annotation above the view too.
- The REST API uses [the same names](/http/setup#several-spaces).
- [`asc db sync`](./configuration#several-databases) ignores the annotation.

## Is every model served? {#assert-exposed}

If you have a [REST API](/http/), the list can also tell you about a controller that you forgot. Call `assertExposed()` after `app.init()`:

```ts
import { assertExposed } from "@atscript/moost-db";

await app.init();

const missing = assertExposed(app, atscriptModels, { all: true, exclude: [Visit] });
if (missing.length > 0 && process.env.CI) throw new Error("models without a controller");
```

It returns the models that have no controller, and writes a warning for each. Without `all: true` it looks only at models with [`@db.http.path`](/http/routes). A controller that gets its table [from a function](/http/setup#build-the-table-yourself) is not recognized: put its model into `exclude`.

## Next steps

- [Sync When the App Starts](./at-startup)
- [Several databases in the REST API](/http/setup#several-spaces)

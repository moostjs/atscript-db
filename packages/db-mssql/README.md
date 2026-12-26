<p align="center">
  <img src="https://db.atscript.dev/logo.svg" alt="Atscript" width="120" />
</p>

<h1 align="center">@atscript/db-mssql</h1>

<p align="center">
  <strong>Define your models once</strong> — get TypeScript types, runtime validation, and DB metadata from a single <code>.as</code> model.
</p>

<p align="center">
  <a href="https://db.atscript.dev">Documentation</a> · <a href="https://db.atscript.dev/adapters/mssql">SQL Server Adapter</a>
</p>

---

SQL Server adapter for `@atscript/db` using the `mssql` driver. It runs on SQL Server 2022 and newer and on Azure SQL Database, with full schema sync, full-text search, and vector search where the server has it.

Includes `MssqlPlugin` for `@db.mssql.*` annotations (column type override, collation).

## Installation

```bash
npm install @atscript/core @atscript/typescript @atscript/db
npm install @atscript/db-mssql mssql
```

`mssql` (12 or newer) is an optional peer dependency, so install it yourself. The adapter loads it at the first query.

## Quick Start

Describe a table:

```atscript
// src/shop.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @expect.maxLength 100
    product: string

    @expect.min 1
    quantity: number.int

    @db.default 'new'
    status: 'new' | 'shipped'
}
```

Tell `asc` where the models are and which database to sync:

```js
// atscript.config.js
import { defineConfig } from "@atscript/core";
import ts from "@atscript/typescript";
import { dbPlugin } from "@atscript/db/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts({ moduleExtension: ".as.js" }), dbPlugin()],
  db: {
    adapter: "@atscript/db-mssql",
    connection: () => process.env.DATABASE_URL,
  },
});
```

```bash
npx asc -f dts,js   # the code and the types of shop.as
npx asc db sync     # creates the table orders
```

Then write and read rows:

```ts
// src/main.ts
import { createAdapter } from "@atscript/db-mssql";
import { Order } from "./shop.as.js";

const db = createAdapter("mssql://app:secret@localhost:1433/shop", {
  pool: { max: 20 },
});
const orders = db.getTable(Order);

await orders.insertOne({ product: "Green tea", quantity: 2 });

const open = await orders.findMany({
  filter: { status: "new" },
  controls: { $sort: { product: 1 } },
});
await orders.updateOne({ id: open[0].id, status: "shipped" });

await db.close();
```

`createAdapter()` returns a `DbSpace` with a pool of connections. Nothing connects before the first query. It takes the options `pool` (`max`, default `10`; `min`, default `0`; `idleTimeoutMillis`) and `logger`; any other key throws. An ADO connection string (`Server=localhost,1433;Database=shop;…`) works too. A server on your own computer usually has a self-signed certificate: add `?trustServerCertificate=true` to the address there.

## Before you create tables

- [Text ignores upper and lower case](https://db.atscript.dev/adapters/mssql#text) by default, also in unique indexes and keys.
- [Atscript DB runs the delete rules](https://db.atscript.dev/adapters/mssql#foreign-keys), and a key that other rows refer to cannot change.
- [Search finds a new row a few seconds](https://db.atscript.dev/adapters/mssql-search#delay) after it is written.
- Turn on [`READ_COMMITTED_SNAPSHOT`](https://db.atscript.dev/adapters/mssql-transactions#read-committed-snapshot) for the database. Without it, reads and writes wait for each other.

## Versions

SQL Server 2022 and newer, and Azure SQL Database. Where the server has the newer features of SQL Server 2025 (Azure SQL Database has them too), the adapter uses them: `$regex` patterns that a `LIKE` cannot express (at the compatibility level 170), and vector search. See [Versions](https://db.atscript.dev/adapters/mssql#versions).

## Documentation

- [SQL Server](https://db.atscript.dev/adapters/mssql)
- [Connect to SQL Server](https://db.atscript.dev/adapters/mssql-connect)
- [Transactions and Locks](https://db.atscript.dev/adapters/mssql-transactions)
- [Dates and Time Zones](https://db.atscript.dev/adapters/mssql-time)
- [Schema Changes](https://db.atscript.dev/adapters/mssql-schema)
- [Rebuild a Table](https://db.atscript.dev/adapters/mssql-rebuild)
- [Views and Derived Fields](https://db.atscript.dev/adapters/mssql-views)
- [Full-Text and Vector Search](https://db.atscript.dev/adapters/mssql-search)
- [Full Documentation](https://db.atscript.dev)

## License

MIT

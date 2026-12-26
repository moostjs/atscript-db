---
description: Open a database in your app with createAdapter or your own driver, get typed tables, set the options of a DbSpace, and close it.
---

# Connect to the Database

Your app opens its database once, when it starts. `createAdapter()` connects and returns a `DbSpace`, the object that gives you the tables:

::: code-group

```ts [SQLite]
// src/db.ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("./shop.db");
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

```ts [PostgreSQL]
// src/db.ts
import { createAdapter } from "@atscript/db-postgres";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("postgresql://user:password@localhost:5432/shop");
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

```ts [MySQL]
// src/db.ts
import { createAdapter } from "@atscript/db-mysql";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("mysql://user:password@localhost:3306/shop");
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

```ts [SQL Server]
// src/db.ts
import { createAdapter } from "@atscript/db-mssql";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("mssql://user:password@localhost:1433/shop");
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

```ts [MongoDB]
// src/db.ts
import { createAdapter } from "@atscript/db-mongo";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("mongodb://localhost:27017/shop");
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

```ts [Memory]
// src/db.ts
import { createAdapter } from "@atscript/db-memory";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter();
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

:::

With a bundler you import `./shop.as` instead of `./shop.as.js` ([why](/guide/setup#compile-the-models)).

::: warning MongoDB: name the database
Without a name in the address (`/shop` above), MongoDB uses a database called `test`.
:::

## Get a table or a view

| Method              | Returns                                                               |
| ------------------- | --------------------------------------------------------------------- |
| `db.getTable(Type)` | the table of an interface with `@db.table`                            |
| `db.getView(Type)`  | the [view](/views/) of an interface with `@db.view` or `@db.view.for` |
| `db.get(Type)`      | one or the other, with the methods for reading only                   |

The object is made at the first call. Later calls return the same one. Neither of them creates anything in the database: that is the work of [schema sync](/sync/).

## Options of the driver

`createAdapter()` takes options as its second argument:

```ts
import { createAdapter } from "@atscript/db-postgres";

const db = createAdapter("postgresql://user:password@localhost:5432/shop", { max: 5 });
```

Which options there are depends on the database: see [SQLite](/adapters/sqlite), [PostgreSQL](/adapters/postgresql), [MySQL](/adapters/mysql), [SQL Server](/adapters/mssql) and [MongoDB](/adapters/mongodb).

## Use your own driver {#creating-a-dbspace}

Create the `DbSpace` yourself if your app already has a pool or a client, or if you need one of the [options below](#space-options). Its first argument is a function that returns a new adapter. All adapters share one driver:

::: code-group

```ts [SQLite]
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db");

export const db = new DbSpace(() => new SqliteAdapter(driver), {
  onClose: () => driver.close(),
});
```

```ts [PostgreSQL]
import { DbSpace } from "@atscript/db";
import { PgDriver, PostgresAdapter } from "@atscript/db-postgres";

const driver = new PgDriver("postgresql://user:password@localhost:5432/shop");

export const db = new DbSpace(() => new PostgresAdapter(driver), {
  onClose: () => driver.close(),
});
```

```ts [MySQL]
import { DbSpace } from "@atscript/db";
import { Mysql2Driver, MysqlAdapter } from "@atscript/db-mysql";

const driver = new Mysql2Driver("mysql://user:password@localhost:3306/shop");

export const db = new DbSpace(() => new MysqlAdapter(driver), {
  onClose: () => driver.close(),
});
```

```ts [SQL Server]
import { DbSpace } from "@atscript/db";
import { MssqlAdapter, MssqlDriver } from "@atscript/db-mssql";

const driver = new MssqlDriver("mssql://user:password@localhost:1433/shop");

export const db = new DbSpace(() => new MssqlAdapter(driver), {
  onClose: () => driver.close(),
});
```

```ts [MongoDB]
import { DbSpace } from "@atscript/db";
import { MongoAdapter } from "@atscript/db-mongo";
import { MongoClient } from "mongodb";

const client = new MongoClient("mongodb://localhost:27017");

export const db = new DbSpace(() => new MongoAdapter(client.db("shop"), client), {
  onClose: () => client.close(),
});
```

:::

Instead of an address, the drivers for SQLite, PostgreSQL, MySQL and SQL Server also take a database or pool that you opened yourself.

## Options of a `DbSpace` {#space-options}

| Option       | Default   | Meaning                                                                                                                           |
| ------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `onClose`    | none      | runs at the end of `db.close()`. Close your own driver here                                                                       |
| `logger`     | no output | an object with `log`, `info`, `warn`, `error` and `debug`, for example `console`                                                  |
| `encryption` | none      | the keys for [encrypted fields](/api/encryption)                                                                                  |
| `unwritable` | `"strip"` | what a write does with a field that it [may not set](/api/write-lifecycle): `"strip"` leaves it out, `"reject"` refuses the write |

## Close the connection {#closing}

Call `close()` when your app ends. Do it after the server has stopped taking requests, because `close()` does not wait for queries that are still running:

```ts
await db.close();
```

- **It closes what it opened.** A `DbSpace` from `createAdapter()` closes its driver. Your own driver stays open unless you close it in `onClose`.
- **Afterwards the tables cannot be used.** Each call throws a `DbError` with the code `SPACE_CLOSED`, which is a 503 in the REST API. `db.closed` is `true`.
- **You can call it twice.** The second call returns the same promise. If something fails while closing, you get one `AggregateError` with all errors.

In a script, `await using` closes the space at the end of the block, also after an error. Node.js runs this syntax from version 24, older versions need a compiler:

```ts
await using db = createAdapter("./shop.db");
```

With the REST API, call [`closeDbSpaces()`](/http/setup#closing-spaces) instead.

## Reach the adapter

`db.getAdapter(Order)` returns the adapter behind a table. You need it for functions of one database, and to start a [transaction](/api/transactions). A transaction that you start on one adapter includes all tables of the space:

```ts
await db.getAdapter(Order).withTransaction(async () => {
  const { insertedId } = await customers.insertOne({ name: "Eve", email: "eve@example.com" });
  await orders.insertOne({ product: "Cup", quantity: 4, customerId: insertedId as number });
});
```

## Next steps

- [Tables](/api/tables): describe your data
- [Insert, Update, Delete](/api/crud) and [Read Rows](/api/queries)
- [Schema Sync](/sync/): create the tables

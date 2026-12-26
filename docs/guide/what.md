---
description: What Atscript DB does with your .as models - tables, checked writes, related rows, schema sync and a REST API - what it is not, and which packages it has.
---

# What is Atscript DB

You describe your tables in an `.as` file. Atscript DB creates them in your database, and gives your code typed functions to read and write them. It works with SQLite, PostgreSQL, MySQL, MariaDB, SQL Server and MongoDB.

## One model, a few lines of code

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string
    email: string.email
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    product: string

    @expect.min 1
    quantity: number.int

    @db.rel.FK
    customerId: Customer.id

    @db.rel.to
    customer: Customer
}
```

The command `asc db sync` creates the two tables. Then you save an order together with its customer, and read both back:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

await orders.insertOne({
  product: "Teapot",
  quantity: 1,
  customer: { name: "Bob", email: "bob@example.com" },
});

const rows = await orders.findMany({
  filter: { quantity: { $gte: 1 } },
  controls: { $with: ["customer"] },
});
console.log(rows[0].customer.name); // Bob
```

To try it, follow the [Quick Start](/guide/quick-start).

The `.as` language is a project of its own. If you do not know it, read [What is Atscript](https://atscript.dev/packages/typescript/what) first.

## What it does for you

- **Creates and changes tables.** [Schema sync](/sync/) compares the models with the database and makes the difference.
- **Checks every write** against the rules of the model, [before it reaches the database](/api/validation).
- **Loads and saves [related rows](/relations/)**: an order with its customer and its items in one call.
- **Makes [views](/views/) and [totals](/api/aggregation)**: joins, sums per group, computed columns.
- **Searches** [texts](/search/), [vectors](/search/vector-search) and [places](/search/geo-search), as far as the database can do it.
- **Serves tables as a [REST API](/http/)** with the framework [Moost](https://moost.org/moost/what), and brings a [typed client](/http/client) for it.

## What it is not

- **Not a database.** Your rows are in ordinary tables that other tools can read.
- **Not a query builder for any SQL.** You filter, sort, group and load relations. Joins belong in a [view](/views/).
- **Not a web framework.** The REST API is made of Moost controllers.
- **Not a login or a role system.** [Aooth](https://aooth.moost.org/guide/what) adds users, roles and permissions.
- **Not a user interface.** [Atscript UI](https://ui.atscript.dev/guide/what) builds tables and forms from the same models.

## Packages

| Package                 | What it is for                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `@atscript/db`          | tables, views, relations, schema sync, and the `@db.*` annotations                     |
| `@atscript/db-sqlite`   | [SQLite](/adapters/sqlite)                                                             |
| `@atscript/db-postgres` | [PostgreSQL](/adapters/postgresql)                                                     |
| `@atscript/db-mysql`    | [MySQL and MariaDB](/adapters/mysql)                                                   |
| `@atscript/db-mssql`    | [SQL Server and Azure SQL Database](/adapters/mssql)                                   |
| `@atscript/db-mongo`    | [MongoDB](/adapters/mongodb)                                                           |
| `@atscript/db-memory`   | [tables in memory](/adapters/memory), for tests and for data that is not in a database |
| `@atscript/moost-db`    | the [REST API](/http/)                                                                 |
| `@atscript/db-client`   | the [client](/http/client) for this API, for browsers and servers                      |

## See a whole application

The Teahouse demo is the back office of a small tea trader: tables, forms, users, roles, and an order that waits for an approval. There is one [with Vue](https://github.com/moostjs/atscript-vue-demo) and one [with React](https://github.com/moostjs/atscript-react-demo).

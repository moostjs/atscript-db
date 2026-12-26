---
description: The words that the Atscript DB documentation uses - model, table, DbSpace, adapter, filter and controls, relation, view, schema sync.
---

# Core Concepts

These are the words the rest of the documentation uses. Each has its own page with the details.

One `.as` file is used twice: schema sync makes the tables from it, and your code reads and writes them through it.

```text
              ┌── asc db sync ──▶ tables in the database
src/shop.as ──┤                          ▲
              └── DbSpace ───────────────┘
                    ▲
                    └── your code, or a REST controller
```

## Model and annotation

A model is an interface in an `.as` file. An annotation is a line that starts with `@` and adds a fact to what stands below it. Annotations for the database start with `@db.`:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.index.unique
    email: string.email
}
```

The language itself has [its own documentation](https://atscript.dev/packages/typescript/). All database annotations are in the [annotations reference](/adapters/annotations).

## Table

A table is an interface with `@db.table`. Its fields become columns, on MongoDB fields of a document. In your code, a table is an object with methods such as `insertOne` and `findMany`:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer } from "./shop.as.js";

const db = createAdapter("./shop.db");
const customers = db.getTable(Customer);
```

See [Tables](/api/tables) for the model, and [Insert, Update, Delete](/api/crud) for the methods.

## `DbSpace`

A `DbSpace` is the connection to one database, together with the tables that use it. It is `db` in the example above. An app usually has one, creates it at start and closes it at the end. Tables of one space find each other, so that relations and transactions work across them. See [Connect to the Database](/guide/connect).

## Adapter

An adapter translates for one kind of database: SQLite, PostgreSQL, MySQL, MariaDB, SQL Server, MongoDB, or tables in memory. Your code for reading and writing stays the same. Some features depend on the database, search for example. See [Databases](/adapters/) for what each of them can do.

## Filter and controls

A read has two parts. `filter` says which rows you want. `controls` says how you want them, and all its names start with `$`:

```ts
const found = await customers.findMany({
  filter: { name: "Ada" },
  controls: { $sort: { email: 1 }, $limit: 10 },
});
```

Requests to the REST API have the same two parts, written in the URL. See [Read Rows](/api/queries).

## Relation

Two things make a relation. A **foreign key** is a column with the key of another row, such as `customerId` in an order. A **relation field** is a name under which you load the other row or rows, such as `customer` in an order, or `orders` in a customer. A relation field is not a column, and is loaded only when you ask for it with `$with`. See [Relations](/relations/).

## View

A view is a query with a name that you describe in an `.as` file: some columns of several joined tables, or totals per group. You read it like a table. See [Views](/views/).

## Schema sync

Schema sync compares the models with the database, and creates or changes what differs: tables, columns, indexes, foreign keys and views. You run it with `npx asc db sync`, or from your code. There are no migration files. See [Schema Sync](/sync/).

## REST controller

With [Moost](https://moost.org/moost/what), a small class turns a table or a view into a REST API, with endpoints to filter, sort, page and write. See [HTTP API](/http/).

## Next steps

- [Installation](/guide/setup): add Atscript DB to your project
- [Tables](/api/tables): write your own models

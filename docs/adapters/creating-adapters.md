---
description: "Use Atscript DB with a database that has no adapter: what an adapter does, what the library does for you, and which methods you write."
---

# Write an Adapter

An adapter connects Atscript DB to one kind of database. If yours is not on [the list](./), you write a class with twelve methods, and your models, queries, relations and the REST API work on it.

You need these pages only to write an adapter. To use a database, start with [its own page](./).

## What an adapter does

```text
your app  →  table  →  adapter  →  database
```

A table takes the call of the app and does everything that is the same for all databases. The adapter gets a small, checked order, and carries it out:

```ts
await orders.updateOne({ id: 1, note: "gift", quantity: { $inc: 2 } });

// what your adapter gets
adapter.updateOne({ id: 1 }, { note: "gift" }, { inc: { quantity: 2 } });
```

**The table does:** checking rows against the model, defaults, names of columns, encryption, nested writes and loading related rows. It also refuses queries that name an unknown field, or that your adapter cannot run.

**The adapter does:** reading and writing rows, transactions, creating tables, and turning the errors of the database into a `DbError`.

Each table and each view has an adapter object of its own. In it, `this._table` tells you everything about the model: name, columns, keys and indexes. All adapters of a [`DbSpace`](/guide/connect#creating-a-dbspace) share one driver.

## Start small

You extend `BaseDbAdapter`. Only these methods have no default:

| You write                                                              | For                   |
| ---------------------------------------------------------------------- | --------------------- |
| `insertOne`, `insertMany`                                              | adding rows           |
| `findOne`, `findMany`, `count`                                         | reading               |
| `updateOne`, `updateMany`, `replaceOne`, `replaceMany`                 | changing rows         |
| `deleteOne`, `deleteMany`                                              | deleting rows         |
| `ensureTable`, and `_syncIndexes`, which the compiler does not ask for | [schema sync](/sync/) |

These methods must keep [their contract](./creating/writes) completely. Everything else is optional: what you leave out is either done by the library in another way, for example with more queries, or refused with a clear error. [All Members](./creating/capabilities) lists each one with its default.

::: warning Some things fail without an error
[Row versions](./creating/versions), [columns that a replace must keep](./creating/writes#columns-to-keep), [transactions](./creating/transactions) and [views](./creating/views#supports-native-views): if you leave them out, reads and writes still report success. Look at these pages in any case.
:::

Everything for SQL comes from the package `@atscript/db-sql-tools`, and all other functions on these pages from `@atscript/db`, unless a page names another package.

## The pages

**Begin**

- [Your First Adapter](./creating/first-adapter): a complete one that runs, and how to test and publish it
- [A SQL Adapter](./creating/sql-adapter): let the shared builders write the SQL
- [Other SQL Dialects](./creating/sql-engines): for engines without `LIMIT` or `true`

**Rows**

- [Writes](./creating/writes), [Row Versions](./creating/versions), [Patches](./creating/patches)
- [Transactions and Locks](./creating/transactions), [Errors](./creating/errors)
- [Keys, Types and Values](./creating/values)

**Queries**

- [Filters and Sorting](./creating/filters), [Related Rows](./creating/relations)
- [Aggregates](./creating/aggregates), [Search](./creating/search)

**Tables**

- [Schema Sync](./creating/sync), [Indexes and Foreign Keys](./creating/sync-indexes), [Views](./creating/views)

**Look up**

- [All Members](./creating/capabilities), [`SqlDialect` Reference](./creating/sql-dialect)

## Report a failing store {#store-failures}

An adapter for a remote service, such as the one of [Atscript OData](https://odata.atscript.dev/api/db-odata), has codes for a store that fails, is slow or limits requests: see [Errors](./creating/errors#store-failures).

## Create views again after a fix {#view-render-revision}

`viewRenderRevision()` is explained on [Views](./creating/views#view-render-revision).

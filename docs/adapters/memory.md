---
description: "Keep tables in memory for fast tests without a database server, and what such a test cannot show: rollback, search, comparison of text."
---

# In-Memory Database

`@atscript/db-memory` keeps your tables in the memory of the process. It needs no server and no driver, starts empty, and is gone at the end. That fits tests, and [showing data that is not in a database](./memory-provider) as a table.

```bash
npm install @atscript/db-memory
```

```ts
// src/shop.test.ts
import { createAdapter } from "@atscript/db-memory";
import { syncSchema } from "@atscript/db/sync";
import { Customer, Order } from "./shop.as.js";

const db = createAdapter();
await syncSchema(db, [Customer, Order]);

const customers = db.getTable(Customer);
await customers.insertOne({ email: "ada@example.com", name: "Ada" }); // { insertedId: 1 }
await customers.count(); // 1
```

- **Do not leave out `syncSchema()`.** Without it you can write and read, but unique indexes are not checked.
- Every `createAdapter()` is an empty database of its own. Make one per test, and the tests cannot disturb each other.
- The model needs no change and no plugin. Pass related tables in the same call.
- To test a REST controller, give the space to [the services of your app](/http/setup).

## What works {#features}

Insert, update, delete, patches with all operators, filters, sorting, relations, [totals](/api/aggregation) and calendar periods, [row versions](/api/versioning), generated ids and defaults, validation, unique indexes, foreign keys and their delete rules.

Over HTTP, `$search` works for fields with [`@db.column.searchable`](/search/fallback).

## What a test cannot show {#limitations}

A test in memory can pass while the same code fails on your real database. If your code uses one of these, test it with [SQLite](/adapters/sqlite) and `":memory:"`, or with your real database:

| Topic                                          | In memory                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Transactions](/api/transactions)              | **nothing is undone.** After an error, what was written before stays, also in one `insertMany()`                                                                                      |
| [Upper and lower case](/api/collation)         | `@db.column.collate` does nothing, every comparison is exact                                                                                                                          |
| Text, vector and geo search                    | `search()`, `vectorSearch()` and `geoSearch()` throw an error                                                                                                                         |
| [Views](/views/)                               | only those that show rows of one table under their own names, with a filter. A view with a join, a total, a computed column or a renamed field is refused, by sync and by `getView()` |
| [Schema sync](/sync/)                          | creates and deletes tables. It does not change rows when the model changes, and `@db.table.renamed` gives an empty table                                                              |
| [Delete rules](/relations/referential-actions) | with `noAction`, a row that others point to can be deleted. SQL databases refuse that                                                                                                 |
| [Locks](/api/locking-reads)                    | `lock: "update"` is one lock for all tables. `"share"`, `"nowait"`, `"skipLocked"` and isolation levels do nothing                                                                    |
| Speed                                          | there are no indexes, so each query reads all rows                                                                                                                                    |

- Sorting and comparing differ in details too, for example empty values in `$sort`: see [What Differs Between Databases](./differences).
- A row has no `null` for a field without a value: the field is missing, as on MongoDB.
- Filters may look [into JSON values and lists](/api/list-filters). SQL databases refuse that.
- A regular expression runs in your process. Patterns that could block it, such as `(a+)+b`, are refused with `INVALID_QUERY`.

It is no database for production: nothing is saved, and other processes do not see the rows.

## Next steps

- [Show Runtime Data as a Table](./memory-provider)
- [Sync When the App Starts](/sync/at-startup)
- [What Differs Between Databases](./differences)

---
description: Insert, update and delete rows of a table - the methods, what they answer, what null and undefined mean, and all options of a write.
---

# Insert, Update, Delete

A table has methods that write rows. Each row is checked against the model before it reaches the database.

```ts
// src/customers.ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer } from "./shop.as.js";

const db = createAdapter("./shop.db");
const customers = db.getTable(Customer);

const { insertedId } = await customers.insertOne({ email: "dan@example.com", name: "Dan" });
const id = insertedId as number;

await customers.updateOne({ id, name: "Daniel" });
await customers.deleteOne(id);
```

The examples use the tables of [the shop](/api/queries#shop).

## Which method when {#methods}

| You want to                              | Method                                                 | Answer                            |
| ---------------------------------------- | ------------------------------------------------------ | --------------------------------- |
| add a row                                | `insertOne(row)`                                       | `{ insertedId }`                  |
| add several rows                         | `insertMany(rows)`                                     | `{ insertedCount, insertedIds }`  |
| change some fields of one row            | `updateOne(patch)`                                     | `{ matchedCount, modifiedCount }` |
| change several rows, each in its own way | `bulkUpdate(patches)`                                  | the same, added up                |
| change all rows that match a filter      | `updateMany(filter, patch)`                            | `{ matchedCount, modifiedCount }` |
| write a row anew, with all its fields    | [`replaceOne(row)`, `bulkReplace(rows)`](/api/replace) | `{ matchedCount, modifiedCount }` |
| delete one row                           | `deleteOne(id)`                                        | `{ deletedCount }`                |
| delete all rows that match a filter      | `deleteMany(filter)`                                   | `{ deletedCount }`                |

A call with several rows writes all of them or none. The exceptions are MongoDB without a replica set and the memory adapter, which have no [transactions](/api/transactions).

## Insert

```ts
await customers.insertOne({ email: "dan@example.com", name: "Dan" });
// { insertedId: 4 }
```

You leave out what the database or the model fills in: the generated `id`, and every field with a [default](/api/defaults). TypeScript lets you leave out any field, so a forgotten `name` is found when the row is checked, not by the compiler.

`insertedId` has the type `unknown`, because a key can be a number, a text or [several fields](/api/row-ids#composite). Cast it: `insertedId as number`.

### Get the stored row back {#insert-returning}

`returning` answers the row as it was stored, with its defaults. `true` means all fields, a list means only these:

```ts
const { row } = await orders.insertOne(
  { status: "new", total: 12 },
  { returning: ["id", "createdAt"] },
);
row.createdAt; // the time that the default filled in
```

Only `insertOne` has this option.

### Several rows {#insert-many}

```ts
await customers.insertMany([
  { email: "dan@example.com", name: "Dan" },
  { email: "eve@example.com", name: "Eve", address: { city: "Rome", country: "IT" } },
]);
// { insertedCount: 2, insertedIds: [4, 5] }
```

The rows may have different fields. When one row is wrong, none is stored, and the error names the position: `[1].email: Expected string, got undefined`.

### Rows that may exist already {#upsert}

A row whose key or unique value is taken throws a `CONFLICT`. To skip such rows, or to update them instead, see [Skip or Update Existing Rows](/api/upsert).

## Update

`updateOne` finds the row by its primary key, or by a unique field, and changes only the other fields that you name:

```ts
await customers.updateOne({ id: 1, name: "Ada Lovelace" });
// { matchedCount: 1, modifiedCount: 1 }

await customers.updateOne({ email: "bob@example.com", name: "Robert" });
```

`bulkUpdate` takes a list of such changes:

```ts
await products.bulkUpdate([
  { id: 1, price: 13 },
  { id: 2, price: 10 },
]);
// { matchedCount: 2, modifiedCount: 2 }
```

To add to a number, or to change one item of a list, see [Change Parts of a Row](/api/update-patch).

::: warning A missing row is no error
`matchedCount: 0` means that there is no such row, or that its [version](/api/versioning) has changed. Look at `matchedCount`, not at `modifiedCount`: MySQL and MongoDB do not count a row whose values stay the same.
:::

### `null`, `undefined` and fields left out {#null-and-undefined}

| In a patch                | What happens                                                    |
| ------------------------- | --------------------------------------------------------------- |
| the field is left out     | it keeps its value                                              |
| `note: undefined`         | the same: it keeps its value                                    |
| `note: null`              | the field becomes empty; only for optional fields               |
| only the key: `{ id: 1 }` | nothing is written. `matchedCount` tells whether the row exists |

A required field refuses `null`. So does an optional field with [`@meta.required`](https://atscript.dev/packages/typescript/validation-rules#required-values): it can stay empty, but you cannot empty it. In an insert, `null` stores an empty value [instead of the default](/api/defaults).

### All rows that match {#update-many}

```ts
await orders.updateMany({ status: "new" }, { status: "paid" });
// { matchedCount: 2, modifiedCount: 2 }
```

The first argument is a [filter](/api/filters). An empty one, `{}`, changes every row. `updateMany` writes fields of the table itself, no related rows. It cannot change the primary key: a key in the patch is ignored.

### Many rows in steps {#bounded-writes}

For a very large number of rows, let each call write only a part of them: see [Change Many Rows in Steps](/api/bounded-writes).

## Replace {#keep-fields}

`replaceOne` writes the whole row anew: a field that you leave out becomes empty. What else to know, and how to keep single fields, is in [Replace a Row](/api/replace).

## Delete

```ts
await products.deleteOne(4); // { deletedCount: 1 }
await customers.deleteOne("dan@example.com"); // by a unique field
await orders.deleteMany({ status: "shipped" }); // { deletedCount: 2 }
```

`deleteOne` takes the same ids as `findById`: see [Name a Row](/api/row-ids).

What happens to rows that refer to the deleted one, such as the orders of a customer, is up to the model: see [Delete and Update Rules](/relations/referential-actions). Without a rule, SQL databases refuse the delete with `CONFLICT`. MongoDB and the memory adapter delete the row, and the orders keep a key that names nobody.

::: warning An empty value in a filter does not mean "all"
`deleteMany({ customerId: undefined })` deletes the orders **without** a customer. `deleteMany({})` deletes all rows.
:::

## Options {#options}

Options are the last argument.

| Option                 | Works in                           | What it does                                                                                                                        |
| ---------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `returning`            | `insertOne`                        | [answers the stored row](#insert-returning)                                                                                         |
| `onConflict: "ignore"` | inserts                            | [skips rows](/api/upsert) that exist already                                                                                        |
| `lockConflicts`        | inserts                            | [locks the skipped rows](/api/upsert#insert-ignore-lock) until the transaction ends                                                 |
| `keep`                 | `replaceOne`, `bulkReplace`        | names fields that a replace [leaves as stored](/api/replace#keep-fields)                                                            |
| `guard`                | writes of single rows, `deleteOne` | [your check before](/api/write-guards) the write, in its transaction                                                                |
| `check`                | writes of single rows              | [your check after](/api/write-guards#write-check) the write, in its transaction                                                     |
| `limit`, `sort`        | `updateMany`, `deleteMany`         | writes [only the first rows](/api/bounded-writes)                                                                                   |
| `scope`                | `deleteOne`                        | a filter that the row [must match](/api/row-ids#scope)                                                                              |
| `isFieldVisible`       | writes of single rows, `deleteOne` | [ignores unique fields](/api/row-ids#scope) that the caller may not see                                                             |
| `maxDepth`             | writes of single rows              | how many levels of [related rows](/relations/nested-write-rules#levels) one call may write; 3 by default                            |
| `countToLevels`        | writes of single rows              | counts a nested `customer: { … }` as a level too. [Set it](/relations/deep-operations#to-objects) when the data comes from a client |

"Writes of single rows" are `insertOne`, `insertMany`, `updateOne`, `bulkUpdate`, `replaceOne` and `bulkReplace`. In your own function the types are `TInsertOneOptions`, `TInsertOptions`, `TWriteOptions`, `TBulkWriteOptions` (`limit` and `sort`) and `TDeleteOptions`, all from `@atscript/db`.

## Types of a row {#types}

`DbInsert<Customer>` is a row to insert, `DbPatch<Customer>` a patch, and `DbRow<Customer>` a row for a replace. With related rows inside, name them too:

```ts
import type { DbInsert, NavPropsOf } from "@atscript/db";

const order: DbInsert<Order, NavPropsOf<typeof Order>> = {
  status: "new",
  total: 12,
  customer: { email: "dan@example.com", name: "Dan" },
};
await orders.insertOne(order);
```

## Next steps

- [Change Parts of a Row](/api/update-patch): counters, nested objects, lists
- [Write Related Rows](/relations/deep-operations): an order with its items in one call
- [Transactions](/api/transactions): several calls, all or nothing
- [Handle Errors](/api/db-errors): what a refused write throws

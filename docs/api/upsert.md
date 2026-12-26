---
description: Import rows of which some exist already - skip them with onConflict ignore, or update them with the upsert pattern in one transaction.
---

# Skip or Update Existing Rows

An insert fails with `CONFLICT` when its key or a unique value is already stored. For an import you often want something else: skip such a row, or update the stored one.

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer } from "./shop.as.js";

const db = createAdapter("./shop.db");
const customers = db.getTable(Customer);

const result = await customers.insertMany(
  [
    { email: "dan@example.com", name: "Dan" }, // new
    { email: "bob@example.com", name: "Bob" }, // stored already
    { email: "dan@example.com", name: "Dan again" }, // twice in this list
  ],
  { onConflict: "ignore" },
);
// { insertedCount: 1, insertedIds: [4], inserted: [0], conflicts: [1, 2] }
```

`email` is unique in [the shop](/api/queries#shop). The answer has the positions in your list:

- `inserted`: the rows that were written, with their ids in `insertedIds`, in the same order,
- `conflicts`: the rows that were skipped.

`insertOne` answers `{ insertedId, conflict: false }`, or `{ conflict: true }` without an id.

## What counts as a conflict {#insert-ignore}

- A row whose **primary key or any unique value** is taken: by a stored row, or by an earlier row of the same list. The first one wins.
- An empty unique field never collides: any number of customers may have no phone number. On SQL Server, a unique derived field and a unique field that a foreign key refers to allow [only one](/adapters/mssql-schema#unique-optional).
- **All other mistakes still throw**, and then nothing is written: a wrong value, a foreign key to a missing row, an error of your [guard](/api/write-guards). The rules of the model are checked for the skipped rows too.
- **Related rows:** a skipped row writes none of its `items`. A row cannot create its `customer` in this mode, as the new customer would be left over: name an existing one with `customerId`.
- The ids of new rows may have gaps.

::: warning A skipped row says that the value exists
Whoever sends the list learns that `bob@example.com` is stored, even if they may not read that row. When several tenants share a table, make the value unique [per tenant](/api/indexes#unique-index), with an index over both fields.
:::

## Update the rows that exist: upsert {#insert-ignore-lock}

There is no single call for "insert or update". Insert first, then update what was skipped, in one [transaction](/api/transactions):

```ts
const rows = [
  { email: "bob@example.com", name: "Robert" }, // updates Bob
  { email: "eve@example.com", name: "Eve" }, // is added
];

await db.getAdapter(Customer).withTransaction(async () => {
  const { conflicts } = await customers.insertMany(rows, {
    onConflict: "ignore",
    lockConflicts: true,
  });
  await customers.bulkUpdate(conflicts.map((i) => rows[i]));
});
```

`bulkUpdate` finds each row by its unique `email`. The patch can also be another one than the inserted row, for example `{ email, visits: { $inc: 1 } }`.

- **`lockConflicts`** locks the stored rows until the transaction ends, so that nobody changes them between the two steps. PostgreSQL, MySQL and SQL Server need it. The other databases accept it and do nothing. It has an effect only inside a transaction, and only together with `onConflict: "ignore"`.
- **Leave out a new primary key.** If a row in your list has its own new `id` and collides by `email`, update it without the `id`. Otherwise the update looks for the new `id` and finds nothing.
- **Try again on a deadlock.** Two imports at the same time can still block each other. Then one of them fails with an error that you can [retry](/api/transactions#retrying).

## Next steps

- [Name a Row](/api/row-ids): how an update finds its row
- [Skip conflicts over HTTP](/http/crud#post-insert-ignore)
- [Validate Rows](/api/validation): check an import before you write it

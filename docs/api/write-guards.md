---
description: Decide with the stored row whether a write may happen, add values to it, or check the result - inside the transaction of the write, with guard and check.
---

# Check a Write in Its Transaction

Some rules need more than the new values: "a closed order cannot be changed", "only your own orders". With `guard` you give such a rule to the write itself. It runs in the same [transaction](/api/transactions), and when it throws, nothing is written:

```ts
await orders.updateOne(
  { id: 1, total: 30 },
  {
    guard: async (ctx) => {
      const before = await ctx.current(0); // the row as it is stored
      if (before?.status === "closed") throw new Error("This order is closed");
      ctx.rows[0].editor = "ada"; // you can also add to the new values
    },
  },
);
```

Your error comes out of `updateOne` unchanged. The orders of this page:

```atscript
// src/order.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    shop: string

    status: 'open' | 'closed'

    total: number

    editor?: string
}
```

There are two such options:

| Option  | Runs                                           | Sees                            | Use it to                               |
| ------- | ---------------------------------------------- | ------------------------------- | --------------------------------------- |
| `guard` | before the write, after the values are checked | the new values, the stored rows | refuse by the old state, fill in fields |
| `check` | after the write, also of its related rows      | the rows as they are now        | refuse when the result breaks a rule    |

Both work for `insertOne`, `insertMany`, `updateOne`, `bulkUpdate`, `replaceOne` and `bulkReplace`. `deleteOne` has [a guard too](#delete). They run **once per call**, not once per row, and not for the related rows that the call writes.

::: warning Without transactions, a throw does not undo
In memory, and on MongoDB without a replica set, a `guard` still prevents the write. But a `check` comes too late there, and what your guard wrote to other tables stays too. In a `check`, `ctx.transactional` is `false` then.
:::

## The guard {#write-guards}

| In the context        | What it is                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `action`              | `"insert"`, `"insertMany"`, `"update"`, `"updateMany"` (from `bulkUpdate`), `"replace"` or `"replaceMany"` (from `bulkReplace`) |
| `rows`                | the new values, a patch in an update. Change them in place                                                                      |
| `await current(i)`    | the stored row that `rows[i]` will change, or `null`                                                                            |
| `await currentAll()`  | all of them in one query. Better than `current(i)` in a loop                                                                    |
| `filterFor(i)`        | a filter for the row that `rows[i]` will change, or `null` for a new row without a key                                          |
| `keptFields(i)`       | fields that a replace [leaves as stored](/api/replace#keep-fields), although `rows[i]` does not contain them                    |
| `expectedVersions[i]` | the version from [`$cas`](/api/versioning), if there is one                                                                     |

- The new values are [normalized](/api/normalization), checked, and have their [defaults](/api/defaults). Values that the database itself fills in are missing, such as a counted `id`, and on some databases the creation time.
- What you add is checked again, but not normalized.
- On MongoDB the guard can run more than once, when the driver repeats the transaction.

::: warning Reading in a guard does not lock the row
On PostgreSQL, MySQL and SQL Server, somebody else can close the order between `ctx.current(0)` and the write. If that must not happen, read the row [with a lock](/api/locking-reads) instead: `await orders.findById(1, { lock: "update" })`. In a guard you are in a transaction already. A [row version](/api/versioning) with `$cas` helps too.
:::

### Only rows of the caller {#row-rule}

`filterFor` lets the database do the check for a whole list, without loading the rows:

```ts
import type { TDbWriteGuardContext } from "@atscript/db";

function onlyShop(shop: string) {
  return async (ctx: TDbWriteGuardContext<Order>) => {
    const filters = ctx.rows.map((_, i) => ctx.filterFor(i)).filter((filter) => filter !== null);
    const ids = new Set(filters.map((filter) => JSON.stringify(filter)));
    const own = await orders.count({ filter: { $and: [{ $or: filters }, { shop }] } });
    if (own !== ids.size) throw new Error("Not an order of this shop");
  };
}

await orders.bulkUpdate(
  [
    { id: 1, total: 10 },
    { id: 2, total: 20 },
  ],
  { guard: onlyShop("north") },
);
```

A missing row counts as a foreign one, so the caller cannot find out which ids exist.

## The check {#write-check}

The guard above looks at the old row. It does not notice an update that moves an order to another shop. The `check` sees the rows after the write:

```ts
import type { TDbWriteCheckContext } from "@atscript/db";

const stayInShop = async (ctx: TDbWriteCheckContext) => {
  if (ctx.filters.length === 0) return;
  const own = await ctx.count({ $and: [{ $or: ctx.filters }, { shop: "north" }] });
  if (own !== ctx.filters.length) throw new Error("The order must stay in this shop");
};

await orders.updateOne({ id: 1, total: 12 }, { check: stayInShop });
await orders.updateOne({ id: 1, shop: "south" }, { check: stayInShop }); // throws
```

| In the context        | What it is                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `action`              | as above                                                                                                     |
| `filters`             | one filter by primary key for each row that was written, new rows too. Rows that did not match are not in it |
| `await count(filter)` | counts rows inside the transaction                                                                           |
| `transactional`       | whether a throw undoes the write                                                                             |

## Before a delete {#delete}

```ts
await orders.deleteOne(1, {
  guard: async (ctx) => {
    const order = await ctx.current();
    if (order?.status === "closed") throw new Error("This order is closed");
  },
});
```

`ctx.id` is the id from the call, `ctx.filter` the filter for the row. The guard also runs if there is no such row. Then `ctx.current()` is `null`, so write `order?.status` and not `order!.status`. An id of the wrong type does not reach the guard.

`updateMany`, `replaceMany` and `deleteMany` have neither option: put the rule into their filter.

## In a REST controller

The controllers have methods for the same purpose, `guardWrite`, `checkWrite` and `guardRemove`: see [Check and Change Writes](/http/write-hooks).

## Next steps

- [Lock Rows While You Read](/api/locking-reads)
- [Name a Row](/api/row-ids)
- [Handle Errors](/api/db-errors)

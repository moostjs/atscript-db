---
description: Insert or replace a row together with its related rows in one call, allow it with @db.depth.limit, and know what that opens to API clients.
---

# Write Related Rows

Put the related rows into the row that you save. Atscript DB writes all of them in the right order, and fills in the keys that connect them:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

await orders.insertOne({
  customer: { name: "Cleo" }, // a new customer
  items: [
    { quantity: 2, productId: 1 }, // new items, for products that exist
    { quantity: 1, productId: 2 },
  ],
  labels: [
    { id: 1 }, // link the label 1
    { name: "fragile" }, // create a label and link it
  ],
});
```

You do not write `customerId` in the order or `orderId` in the items. To use a customer that exists, write `customerId: 1` instead of `customer`. The model is [the shop](/relations/#shop).

Everything is checked first, and then written in one [transaction](/api/transactions): either all of it or nothing. MongoDB needs a replica set for that, and tables in memory have no transactions.

## Allow it: `@db.depth.limit` {#depth-limit}

Writing related rows through a list is off by default. The table must allow it, with the number of levels:

```atscript
@db.table 'orders'
@db.depth.limit 1
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.from
    items: OrderItem[]
}
```

Without it, the write is refused with `DEPTH_EXCEEDED`, a 400 in the REST API:

```text
Nested write depth 1 exceeds declared @db.depth.limit 0 at 'items'
```

Each relation that you go down is one level: from the order to its items is one, on to the notes of an item would be the second. An entry that only links an existing row by its key, such as `labels: [{ id: 1 }]`, is no level and needs no permission. The exact counting is in [Nested Write Rules](/relations/nested-write-rules#levels).

::: warning With the limit, API clients can write the related tables too
Who may write an order may then also create, change and delete its items, and change its customer and its labels. **No hook, guard or field rule of the controllers for those tables runs.** Refuse what you do not want in [`onWrite`](/http/write-hooks#onwrite) of the order controller, or use a permission layer such as [Aooth](https://aooth.moost.org/moost/db-relations#nested-writes), which refuses nested writes unless a role allows the relation.
:::

### The one related row {#to-objects}

An object such as `customer: { name: "Cleo" }` counts differently in your code and in a request:

- **In your own code** it needs no permission.
- **In a request to the REST API** it is a level, like a list. Otherwise a client that may write orders could change any customer with an order. On a table without `@db.depth.limit`, only `customerId` is accepted.

If a route of your own passes the data of a client to a table, ask for the strict counting:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

export async function createOrder(body: Order) {
  await orders.insertOne(body, { countToLevels: true });
}
```

## Replace a row with its lists

In `replaceOne`, a list is the complete new state:

```ts
await orders.replaceOne({
  id: 1,
  status: "paid",
  customerId: 1,
  items: [
    { id: 1, quantity: 5, productId: 1 }, // item 1 is changed
    { quantity: 1, productId: 3 }, // a new item
  ], // item 2 is not in the list: it is deleted
});
```

| In the payload                                 | What happens                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| an entry with the key of an item of this order | the item is replaced and keeps its key                            |
| an entry without a key, or with an unknown one | the item is inserted                                              |
| an item that is not in the list                | it is deleted                                                     |
| `items: []`                                    | all items are deleted                                             |
| no `items`                                     | the items stay as they are                                        |
| an item of another order                       | the call is refused with `CONFLICT`: nothing moves between orders |

For `labels`, the list says which labels are linked. Missing ones are unlinked, not deleted. An entry with a key and more fields also replaces the label itself, on all orders that use it.

To add or change single items, use a [patch](/relations/patches).

## Several rows in one call

`insertMany` and `bulkReplace` take related rows in each entry. All of them are written in one transaction. With [`onConflict: "ignore"`](/api/upsert#insert-ignore), a skipped row writes none of its related rows, and an entry cannot create its `customer`: write `customerId`.

## Check the data of a request

A mistake in a related row has its path in the error, such as `items.0.quantity`:

```ts
await orders.insertOne(JSON.parse('{ "items": [{ "productId": 1 }] }'));
// ValidatorError: items.0.quantity: Expected number, got undefined
```

## Next steps

- [Patch Related Rows](/relations/patches): add, change or remove single rows
- [Nested Write Rules](/relations/nested-write-rules): levels, keys and errors
- [Transactions](/api/transactions)

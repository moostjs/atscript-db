---
description: Add, change, remove or replace single related rows with $insert, $update, $upsert, $remove and $replace, link and unlink many-to-many rows, and change the one related row.
---

# Patch Related Rows

`updateOne` changes a row and leaves the rest as it is. For a list of related rows, you say with an operator what should happen to it:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

await orders.updateOne({
  id: 1,
  status: "shipped",
  items: {
    $update: [{ id: 1, quantity: 3 }], // change item 1
    $remove: [{ id: 2 }], // delete item 2
    $insert: [{ quantity: 1, productId: 3 }], // add an item
  },
});
```

All of it happens in one transaction, always in the order `$remove`, `$update`, `$upsert`, `$insert`. `bulkUpdate` takes the same for several rows. The model is [the shop](/relations/#shop).

::: tip The table must allow it
Changing items through an order needs [`@db.depth.limit`](/relations/deep-operations#depth-limit) on `Order`. Only linking and unlinking many-to-many rows works without it.
:::

## Lists of related rows {#from}

| Operator   | What it does with an item of the order                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$insert`  | adds new items. The key of the order is filled in                                                                                                                   |
| `$update`  | changes the given fields of an item. The entry needs the `id` of the item                                                                                           |
| `$upsert`  | changes the item if its `id` is one of this order, otherwise adds it                                                                                                |
| `$remove`  | deletes the item. The entry needs only its `id`                                                                                                                     |
| `$replace` | sets the complete list: known items are replaced, missing ones deleted, others added, as in [`replaceOne`](/relations/deep-operations#replace-a-row-with-its-lists) |

- **An unknown `id`** in `$update` or `$remove` changes nothing, and is no error. In `$upsert` and `$replace` it is added with this `id`.
- **An item of another order** is never touched. The call is refused with `CONFLICT`. To move an item, change its `orderId` in the table of the items.
- **`modifiedCount` counts only the order itself.** It is 0 when only items changed.

A plain array is refused, because it could mean "add these" or "keep only these":

```ts
await orders.updateOne(JSON.parse('{ "id": 1, "items": [{ "quantity": 1, "productId": 1 }] }'));
// ValidatorError: items: Cannot patch 1:N relation 'items' with a plain value
//   — use patch operators ({ $insert, $remove, $replace, $update, $upsert })
```

## Many-to-many {#many-to-many}

For labels, the operators work on two things: the link between order and label, and the label itself.

```ts
await orders.updateOne({
  id: 2,
  labels: {
    $insert: [
      { id: 1 }, // link the label 1
      { name: "fragile" }, // create a label and link it
    ],
  },
});
```

| Operator   | Entry with the key of a label                                                      | Entry without a key       |
| ---------- | ---------------------------------------------------------------------------------- | ------------------------- |
| `$insert`  | links the label. Other fields of the entry are ignored                             | creates and links a label |
| `$remove`  | removes the link. The label stays                                                  | refused                   |
| `$update`  | changes the label, for all orders that use it. It must be linked to this order     | refused                   |
| `$upsert`  | the same as `$update`                                                              | creates and links a label |
| `$replace` | sets the complete list of links. An entry with more fields also replaces the label | creates and links a label |

A link to a label that does not exist is refused with `FK_VIOLATION`. `$update` and `$upsert` of a label that is not linked to this order are refused with `CONFLICT`, and `$remove` of such a label changes nothing.

## The one related row {#to-relation-patches}

`customer` is a single row, so you write only the fields to change:

```ts
await orders.updateOne({
  id: 2,
  customer: { name: "Robert" },
});
```

This changes the customer that the order has now. To give the order another customer, change `customerId` instead. These are refused:

| Patch                                            | Error           |
| ------------------------------------------------ | --------------- |
| the order has no customer                        | `FK_VIOLATION`  |
| `customerId` changes in the same call            | `INVALID_QUERY` |
| `customer` contains the `id` of another customer | `INVALID_QUERY` |

You can go on from there. Lists below the customer take operators again:

```ts
await orders.updateOne({
  id: 2,
  customer: { orders: { $insert: [{ status: "new" }] } },
});
```

## When the order is not found

If no row matches, or its [version](/api/versioning) has changed, no related row is written either.

## Next steps

- [Nested Write Rules](/relations/nested-write-rules): the rules and errors in one place
- [Change Parts of a Row](/api/update-patch): the same operators for lists inside a row
- [Write Related Rows](/relations/deep-operations)

---
description: Raise the version of a row without changing its fields, so that others notice a change that happened in related rows - one row, or many with touchMany.
---

# Raise a Version Without a Change

Sometimes a change happens next to the row: an item is added to an order, but the order itself stays the same. Whoever has the order open should notice it all the same. So you raise the [version](/api/versioning) of the order, without changing anything in it. This page calls it a touch.

```ts
await db.getAdapter(Order).withTransaction(async () => {
  const { matchedCount } = await orders.updateOne({
    id: order.id,
    $cas: { version: order.version }, // nothing else: only the version changes
  });
  if (matchedCount === 0) throw new Error("The order has changed meanwhile");
  await items.insertOne({ orderId: order.id, product: "Teapot" });
});
```

The call checks the version and raises it by 1. In a [transaction](/api/transactions) it also keeps other writers of this order out until the end, on every database with transactions. So all code that changes items this way runs one after the other.

The model needs a version field in the parent:

```atscript
// src/order.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    status: string

    @db.column.version
    version: number.int
}

@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.default.increment
    id: number

    product: string

    @db.rel.FK
    orderId: Order.id
}
```

::: warning Do not touch a row for nothing
Each touch makes the version of everybody else old. A form that saves without a change should send nothing at all, not the key and the version.
:::

- Without `$cas`, a patch with only the key writes nothing and raises nothing.
- An empty `updateMany(filter, {})` raises nothing either.
- A touch also sets the [update time](/api/update-stamps) of the row.

## Many rows: `touchMany` {#touch-many}

`touchMany` takes a list with the primary key and the version of each row, and nothing else:

```ts
await orders.touchMany([
  { id: 1, version: 4 },
  { id: 2, version: 0 },
]);
// { matchedCount: 2, modifiedCount: 2 }
```

| `require`         | When a row has another version, or is gone            |
| ----------------- | ----------------------------------------------------- |
| `"all"` (default) | throws a `CasMismatchError`, and no version is raised |
| `"any"`           | raises the others. `matchedCount` says how many       |

```ts
import { CasMismatchError } from "@atscript/db";

const list = [
  { id: 1, version: 4 },
  { id: 2, version: 3 }, // old
];
try {
  await orders.touchMany(list);
} catch (error) {
  if (!(error instanceof CasMismatchError)) throw error;
  console.log(`${error.matched} of ${error.expected} orders are unchanged`);
}
```

`CasMismatchError` is a `DbError` with the code `CAS_MISMATCH`, a `409` in the REST API.

- On MongoDB without a replica set and in memory, a row that changes during the call can leave some versions raised.
- The rows are named by the primary key, not by a unique field. A key twice in the list, a missing version, or any other field is an `INVALID_QUERY` error.
- There is no `guard` for this call, and no request in the REST API.

## Next steps

- [Row Versions](/api/versioning)
- [Transactions](/api/transactions)
- [Lock Rows While You Read](/api/locking-reads): the same effect without a version field

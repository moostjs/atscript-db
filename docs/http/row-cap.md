---
description: Allow at most N rows per customer, order or tenant, so that also two requests at the same time cannot pass the limit.
---

# Limit the Number of Rows

"At most 20 items per order." There is no option for this. You count the rows in [`guardWrite()`](./write-hooks#guardwrite), but first you lock the order:

```ts
import { AsDbController, TableController, type TDbWriteGuardContext } from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { orders } from "./db"; // db.getTable(Order)
import { OrderItem } from "./shop.as";

const MAX_ITEMS = 20;

@TableController(OrderItem)
export class OrderItemsController extends AsDbController<typeof OrderItem> {
  protected override async guardWrite(ctx: TDbWriteGuardContext<OrderItem>) {
    if (!ctx.action.startsWith("insert")) return;
    for (const orderId of new Set(ctx.rows.map((row) => row.orderId))) {
      await orders.findById(orderId, { lock: "update" }); // others wait here
      const stored = await this.table.count({ filter: { orderId } });
      const added = ctx.rows.filter((row) => row.orderId === orderId).length;
      if (stored + added > MAX_ITEMS) {
        throw new HttpError(409, `An order can have at most ${MAX_ITEMS} items`);
      }
    }
  }
}
```

**Counting alone is not enough.** Two requests at the same time each see 19 items, each add one, and the order has 21. With the [lock](/api/locking-reads) the second request waits until the first one is stored, and then counts its item too.

**Lock before you read anything else.** On MySQL the first normal read of a transaction fixes what all later reads see. If you count, or call `ctx.current(i)`, before you have the lock, you miss the items that were stored while you waited.

## Rows that move

A `PATCH` can move an item to another order, which adds a row there. The new order is in the patch, so you can lock it before you read:

```ts
if (ctx.action.startsWith("update")) {
  for (const [i, row] of ctx.rows.entries()) {
    if (row.orderId === undefined) continue; // the item stays where it is
    await orders.findById(row.orderId, { lock: "update" });
    const before = await ctx.current(i); // after the lock
    if (before?.orderId === row.orderId) continue;
    const stored = await this.table.count({ filter: { orderId: row.orderId } });
    if (stored + 1 > MAX_ITEMS) {
      throw new HttpError(409, `An order can have at most ${MAX_ITEMS} items`);
    }
  }
}
```

When one request may move several items to the same order, count them together, as `added` does above. A `PUT` can move an item in the same way.

## On your database

| Database   | What to do                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite     | the lock is not needed, because only one transaction writes at a time. It does no harm                                                                                                                          |
| PostgreSQL | exact with the default isolation level. With a higher level, repeat the request when it fails with `SERIALIZATION_FAILURE`                                                                                      |
| MySQL      | exact with the default isolation level, when the lock comes first                                                                                                                                               |
| SQL Server | exact with the default isolation level. Turn on [`READ_COMMITTED_SNAPSHOT`](/adapters/mssql-transactions#read-committed-snapshot), else plain reads of the order wait until the transaction ends                |
| MongoDB    | has no locks: `{ lock }` is a `LOCK_NOT_SUPPORTED`. Write to the order instead, for example add 1 to a counter in it. Two transactions that write the same document cannot both succeed. It needs a replica set |

- With [`$onConflict=ignore`](./crud#post-insert-ignore), rows that will be skipped are counted too. The limit may refuse such a list although it would fit.
- Another way is a transaction with the [isolation level](/api/isolation) `serializable`, which you repeat when it fails. It needs no lock, but every collision costs a second run.

## Next steps

- [Lock Rows While You Read](/api/locking-reads)
- [Check and Change Writes](./write-hooks)

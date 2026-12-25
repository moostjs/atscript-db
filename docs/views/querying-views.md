---
description: Read a view with getView() and the methods of a table - find, count, page, load relations and calculate totals - and serve it over HTTP.
---

# Read a View

`db.getView()` returns a view with the [reading methods of a table](/api/queries). The example is the view `OpenOrder` from the [overview](/views/):

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { OpenOrder } from "./views.as.js";

const db = createAdapter("./shop.db");
const openOrders = db.getView(OpenOrder);

await openOrders.findMany({ filter: { customerName: "Bob" }, controls: { $sort: { total: 1 } } });
// [{ id: 3, total: 9, customerName: "Bob" }, { id: 4, total: 40, customerName: "Bob" }]

await openOrders.findById(4); // { id: 4, total: 40, customerName: "Bob" }
await openOrders.count({ filter: { customerName: "Ada" } }); // 1

const page = await openOrders.findManyWithCount({ controls: { $limit: 2 } });
page.data.length; // 2
page.count; // 4

await openOrders.aggregate({
  controls: {
    $groupBy: ["customerName"],
    $select: ["customerName", { $fn: "sum", $field: "total", $as: "open" }],
    $sort: { open: -1 },
  },
});
// [
//   { customerName: "Bob", open: 49 },
//   { customerName: null, open: 25 },
//   { customerName: "Ada", open: 24 },
// ]
```

- **Every column can be filtered and sorted**, also joined columns, totals and [computed columns](/views/computed-columns). The exceptions are fields that [your server fills](/views/host-computed), and JSON and encrypted columns.
- **`findById()` needs a key.** It returns `null` if the view does not [declare one](/views/define#identity).
- `$with` loads relations if the view [`extends`](/views/define#thin-views) its table.
- A view cannot be written. For a [writable view](/views/writable-views), `openOrders.entryTable` is the table to write to.
- `getView()` returns the same object each time. For a view that the database cannot have it throws, for example a join [in memory](/views/view-types#read-through-on-backends-without-native-views). It also throws for a table: `"Order" is a table, not a view — use getTable()`.

## Over HTTP

Serve a view with a [read-only controller](/http/setup#read-only). It has all `GET` requests of a table. The buttons of the table can be offered on the view too: see [Actions on a View](/http/view-actions).

A joined foreign key still leads to its table: if `Order.customerId` has `@db.rel.FK`, a view field `customerId?: Order.customerId` offers the same [list to pick from](/adapters/value-help) in a user interface.

## Refresh stored rows {#refreshing-materialized-views}

`refresh()` calculates a materialized view again: see [Materialized Views](/views/view-types#materialized-views).

## Joins that are skipped {#performance-unused-joins-are-skipped}

A read leaves out joins that it does not need: see [Joins That Are Skipped](/views/performance).

## Next steps

- [Read Rows](/api/queries): filters, sorting, pages and fields
- [Joins That Are Skipped](/views/performance)

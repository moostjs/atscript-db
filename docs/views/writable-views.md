---
description: Read rows with joined and calculated columns, and write the same rows to their table - mark a view with @db.view.writable, and what the compiler checks for it.
---

# Writable Views

A list shows orders with the name of the customer and the price with tax, and the user edits the same rows. With `@db.view.writable`, one model does both: reads go through the view, and writes go to its table.

```atscript
import { Customer, Order } from './shop'

@db.view 'order_rows'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
@db.view.writable
export interface OrderRow extends Order {
    customerName?: Customer.name

    @db.compute `total * 1.19`
    withTax: number
}
```

Serve it like a table:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { OrderRow } from "./views.as";

@TableController(OrderRow, "orders")
export class OrdersController extends AsDbController<typeof OrderRow> {}
```

`GET /orders/query?customerName=Ada` reads the view, `PATCH /orders` changes the table. The requests, `/meta` and the hooks are explained in [Serve a Writable View](/http/writable-views). This page is about the model and your own code.

## Which fields are written

| Field                           | Comes from                               | In a write                                        |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------- |
| `id`, `status`, `total`, …      | `Order`, through `extends`               | written, with the defaults and rules of the table |
| `customerName`                  | a join                                   | read-only                                         |
| `withTax`                       | a [calculation](/views/computed-columns) | read-only                                         |
| a field with `@db.compute.host` | [your server](/views/host-computed)      | read-only                                         |

The key, the unique fields and the [version](/api/versioning) are those of the table.

## What the view may contain {#compile-rules}

Every row of the table must be in the view exactly once. Otherwise a user could save a row that the list does not show, or see it twice. So these are errors of the compiler:

| Not allowed                                              | Instead                                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| a view without `extends` its table, or over another view | `extends` the table of `@db.view.for`                                                     |
| `@db.view.filter`                                        | a [row filter](/http/row-access) for the reads and a check in `guardWrite` for the writes |
| an inner join                                            | `'left'`                                                                                  |
| totals, `@db.view.having`, `@db.view.materialized`       | join a second view that has the totals                                                    |
| a required field of your own, or one with `@meta.id`     | make it optional. A `@db.compute` field may be required                                   |

### Each join finds one row at most {#the-row-rule}

This last rule is checked when the view is used for the first time: by `db.getView()`, by the schema sync, and when the controller starts. A join fulfils it in one of three ways:

- Its condition fixes the **primary key or a unique index** of the other table with `=`, every field of it: `` `Customer.id = Order.customerId` ``. More conditions with `and` are fine, `or` and `not` are not.
- It joins [only the first row](/views/joins#first-row-joins).
- It joins a view with totals by all fields of its group. Such a view has one row per group.

The compared fields must have the same type and the same [collation](/api/collation). On MongoDB the field of the unique index must also be required.

Otherwise the view is refused:

```text
View "order_rows" cannot be its table's read model (@db.view.writable): the join on "order_items" may match several rows — join on every column of a primary / unique key of a table, or make it a first-row join
```

The model decides, not the database: declare the unique index with [`@db.index.unique`](/api/indexes). The table itself needs a primary key.

## In your own code {#api}

A view has no methods that write. `entryTable` is the table behind it:

```ts
const rows = db.getView(OrderRow);

await rows.entryTable.updateOne({ id: 1, status: "shipped" });
await rows.findOne({ filter: { id: 1 }, controls: { $select: ["status", "customerName"] } });
// { status: "shipped", customerName: "Ada" }
```

**The table refuses the fields of the view.** Only the HTTP requests drop them for you. Before you write a whole row back, for example in an [action](/http/actions), remove them:

```ts
const row = (await rows.findOne({ filter: { id: 1 } }))!;
const { customerName, withTax, ...order } = row;
await db.getTable(Order).replaceOne({ ...order, status: "shipped" });
```

| Member                             | Gives                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `view.isWritable`                  | `true` if the view has `@db.view.writable`                                                     |
| `view.entryTable`                  | the table of `@db.view.for`. Throws for an external view and for a view over a view            |
| `view.rowPreservingProblems()`     | why rows could be missing or appear twice: a list of texts, empty if all is well. For any view |
| `view.writableRefusal()`           | the message from above, or `undefined`                                                         |
| `viewEntryType(type)`              | the model of the table, or `undefined` for a table and an external view                        |
| `writableViewReadOnlyFields(type)` | the names of the view's own fields, for code that works with any model. Empty for other types  |

The last two are functions of `@atscript/db`, and of `@atscript/db/meta` for the browser.

## Types {#typing}

The compiled class names its table in `__write`, only for TypeScript. The [HTTP client](/http/client-types#write-model) uses it: `Client<typeof OrderRow>` reads rows of the view and writes rows of the table.

## Good to know

- To show only some rows, filter each request, for example by the signed-in user: see [Limit Rows](/http/row-access).
- The [memory adapter](/views/view-types#read-through-on-backends-without-native-views) has no joins and no calculated columns, so it refuses most writable views. Test with SQLite and `:memory:`.

## Next steps

- [Serve a Writable View](/http/writable-views)
- [Fields Your Server Fills](/views/host-computed)

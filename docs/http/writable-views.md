---
description: One controller that reads through a view, with joined and calculated columns, and writes to the table behind it.
---

# Serve a Writable View

A list of orders should show the name of the customer and the total, and the user should be able to edit the same rows. A [writable view](/views/writable-views) does both: requests read through the view, and write to its table.

```atscript
// src/views.as
import { Customer, Order } from './shop'

@db.view 'order_rows'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
@db.view.writable
export interface OrderRow extends Order {
    customerName?: Customer.name

    @db.compute `quantity * price`
    total?: number
}
```

Serve it with `AsDbController`, like a table:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { OrderRow } from "./views.as";

@TableController(OrderRow, "orders")
export class OrdersController extends AsDbController<typeof OrderRow> {}
```

```bash
curl -g "http://localhost:3000/orders/query?customerName=Ada&\$select=product,customerName,total"
```

```json
[{ "product": "Green tea", "customerName": "Ada", "total": 9, "id": 1 }]
```

```bash
curl -X PATCH http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"id": 1, "quantity": 3, "customerName": "Ada", "total": 9}'
# {"matchedCount":1,"modifiedCount":1}
```

## Reads and writes

| Request                                | Uses      |                                                                                                                   |
| -------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /query`, `/pages`, `/one`, `/geo` | the view  | Joined and computed columns can be filtered and sorted. Relations of the table work too, such as `$with=customer` |
| `POST`, `PUT`, `PATCH`, `DELETE`       | the table | The answers are the usual ones, with the [version check](./concurrency) of the table                              |

- **The view's own fields are ignored in a body**, here `customerName` and `total`. So a client can send a row back as it got it. Other unknown fields are a `400`, as always.
- With [`Prefer: return=representation`](./crud#post-insert-representation) an insert answers with the row of the view.
- In your own code `this.readable` is the view, and `this.table` is the table. It refuses the view's own fields. When you write a whole row there, remove them first: `writableViewReadOnlyFields(OrderRow)` from `@atscript/db` is the set of their names.
- If the table is [append-only](/api/append-only), so is the view: only `POST` is left.
- An `AsDbReadableController` over the view has no writes, but its [actions](./actions) can use `this.table`.

## `/meta` {#meta}

`/meta` describes one model, the view:

- The fields of the table are as in the `/meta` of the table, with their labels, defaults and rules.
- The view's own fields have [`readOnly: true`](./meta#read-only-fields). Forms show them without an input.
- `crud` lists the writes. The keys and the version are those of the table.

The [HTTP client](./client-types) types reads by the view and writes by the table.

## Which fields a hook can name {#write-side-policies}

| Hook                                                       | Works with                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [`transformFilter`, `transformOne`](./row-access)          | the view: `{ customerName: "Ada" }` is possible                                               |
| [`onWrite`](./write-hooks#onwrite)                         | the body, without the view's own fields                                                       |
| [`guardWrite`, `guardRemove`, `checkWrite`](./write-hooks) | **the table**: its rows, and filters with its fields only. A filter with `customerName` fails |
| [`computeHost`](./row-data#computehost)                    | the rows of the view                                                                          |

- A `DELETE` first looks for the row in the view, with your row filter. A row that the filter hides is a `404`, and `guardRemove` does not run.
- A `PATCH` or `PUT` does not go through the row filter: [check the stored row](./row-access#row-scope) in `guardWrite`.
- **Hiding `customerId` does not hide `customerName`.** Hide a joined column [by its own name](./field-access#hasfield).
- `@db.view.filter` is not allowed on a writable view, because writes would go past it. Use `transformFilter`.

## Value help into the table

A foreign key to `Order` in another model offers a list to pick from, and [`/meta`](./routes#value-help) names the address of that list. This controller counts for the table too, so the address is its own.

If the table has a controller as well, that one is used. To use the view instead, write `{ canonical: false }` into the decorator of the table's controller: see [One model on several paths](./routes#several-controllers).

## Errors at the start {#boot-errors}

| The start fails with                                                                     | Because                                                                                                                 |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `"order_rows" is a view — AsDbController writes, and a view has no table to write to. …` | the view has no `@db.view.writable`. Add it, or use a [read-only controller](./setup#read-only)                         |
| `View "order_rows" cannot be its table's read model (@db.view.writable): …`              | a row of the table could appear twice or not at all in the view: see [the row rule](/views/writable-views#the-row-rule) |
| `"order_rows" declares @db.compute.host fields (…) — implement computeHost(rows, ctx) …` | the view has a field that [your server fills](./row-data#computehost)                                                   |

## Next steps

- [Writable Views](/views/writable-views): the rules for the model
- [Actions on a View](./view-actions): actions for views that are not writable
- [Check and Change Writes](./write-hooks)

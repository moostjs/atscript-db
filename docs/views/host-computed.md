---
description: A view field that is not in the database - declare it with @db.compute.host in the model, name the fields it needs, and your server fills it after each read.
---

# Fields Your Server Fills

Some columns of a list are not in the database: the loyalty points of the customer from another service, a signed download link. Declare such a field in a view with `@db.compute.host`. Your server fills it after each read, and clients see it like any other field, with its label.

```atscript
// src/views.as
import { Order } from './shop'

@db.view 'order_rows'
@db.view.for Order
export interface OrderRow extends Order {
    @meta.label 'Loyalty points'
    @db.compute.host 'customerId'
    points?: number.int
}
```

The controller gets all rows of an answer and fills them:

```ts
import {
  AsDbReadableController,
  ReadableController,
  type TDbComputeHostContext,
} from "@atscript/moost-db";
import { loyaltyPoints } from "./loyalty"; // your own: asks the service, returns a Map
import { OrderRow } from "./views.as";

@ReadableController(OrderRow)
export class OrderRowsController extends AsDbReadableController<typeof OrderRow> {
  protected override async computeHost(
    rows: Partial<OrderRow>[],
    ctx: TDbComputeHostContext<OrderRow>,
  ) {
    if (!ctx.fields.has("points")) return;
    const points = await loyaltyPoints(rows.map((row) => row.customerId));
    for (const row of rows) row.points = points.get(row.customerId) ?? 0;
  }
}
```

```bash
curl "http://localhost:3000/order_rows/query?\$select=total,points&\$limit=2"
```

```json
[
  { "total": 24, "id": 1, "points": 120 },
  { "total": 64, "id": 2, "points": 120 }
]
```

`customerId` was read for the method, and removed again, because the client did not ask for it. More about the method is in [Add Data to Rows](/http/row-data#computehost).

If the database can calculate the value, use a [computed column](/views/computed-columns) or a [join](/views/joins) instead. Then you can also filter and sort by it.

## Name what it needs {#inputs}

Each `@db.compute.host` line names one field that your method reads. Write several lines for several fields, or none if it needs nothing:

```atscript
@db.compute.host 'status'
@db.compute.host 'shippedAt'
progress?: string

@db.compute.host
badge?: string
```

These fields do two things:

- They are read with every row that needs the value, even if the client did not select them.
- **They protect hidden data.** A user who may not see `customerId` does not get `points` either. So name every field that the value could reveal. What your method reads from elsewhere, you must check yourself.

You can name any field of the view that has a column, also a nested one, `'address.city'`. Not possible are another filled field, a relation, a `@db.ignore` field, and a [write-only](/http/write-only) field or an object with one inside. For something inside a JSON or [encrypted](/api/encryption) object, name the whole object.

## Rules for the field {#rules}

- It is optional, stands at the top level, and belongs to a view. For a table, make a view that [`extends`](/views/define#thin-views) it.
- It can have any type, an object or a list too. It is one value: a client can select all of it, not a part.
- Labels, `@ui.*` and `@expect.*` work as usual. Of the `@db.*` annotations only those for the display are allowed: currency, unit and `@db.column.precision`.
- Another view that reads this one cannot read the field. Declare it there again.

## What a client can do with it {#reads}

| In the request                                | Result                                     |
| --------------------------------------------- | ------------------------------------------ |
| no `$select`                                  | the field is filled                        |
| `$select` with the field                      | filled                                     |
| `$select` without it, or excluding it         | not filled                                 |
| a filter, `$sort`, a group or a total with it | refused: `400`, code `FIELD_HOST_COMPUTED` |
| `$select` or a filter with a part of it       | refused: an unknown field                  |

In [`/meta`](/http/meta#read-only-fields) it has `hostComputed: true` and `readOnly: true`, and it is neither sortable nor filterable. A table of [Atscript UI](https://ui.atscript.dev/tables/display-columns#host-computed-columns) shows it as a normal column.

::: warning Only the controller fills it
In your own code, `findMany()` on the view returns rows without the field. Fill it there yourself, with the same function.
:::

## Next steps

- [Add Data to Rows](/http/row-data): the method, and extra data that is no field
- [Fill Them in a Client](/views/host-computed-clients): when your server does not do it
- [Writable Views](/views/writable-views): fill fields and save rows through one address

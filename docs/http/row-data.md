---
description: Add values to the rows of an answer that the database does not have - fields of the model that your server fills, and extra data such as a signed link.
---

# Add Data to Rows

Some values are not in the database: the state of a delivery at the carrier, a signed download link. There are two hooks for them. They get the rows of an answer and add to them.

|                          | `computeHost()`                                                                                                                 | `decorateRows()`                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Fills                    | a field that the model of a [view](/views/) declares                                                                            | extra keys that you invent, such as `$invoice` |
| The client can select it | yes                                                                                                                             | no, it is always there                         |
| Is in `/meta`            | yes, with its label, so a table can show it as [a column](https://ui.atscript.dev/tables/display-columns#host-computed-columns) | no                                             |
| Works on                 | views                                                                                                                           | tables and views                               |

Neither value can be filtered or sorted by, because the database does not know it.

## Fields that your server fills {#computehost}

Declare the field in a view, and name the fields that you need to calculate it:

```atscript
// src/views.as
import { Order } from './shop'

@db.view 'order_rows'
@db.view.for Order
export interface OrderRow extends Order {
    @meta.label 'Delivery'
    @db.compute.host 'trackingCode'
    delivery?: string
}
```

Then fill it in the controller:

```ts
import {
  AsDbReadableController,
  ReadableController,
  type TDbComputeHostContext,
} from "@atscript/moost-db";
import { deliveryStates } from "./carrier"; // your own: asks the carrier, returns a Map
import { OrderRow } from "./views.as";

@ReadableController(OrderRow)
export class OrderRowsController extends AsDbReadableController<typeof OrderRow> {
  protected override async computeHost(
    rows: Partial<OrderRow>[],
    ctx: TDbComputeHostContext<OrderRow>,
  ) {
    if (!ctx.fields.has("delivery")) return;
    const states = await deliveryStates(rows.map((row) => row.trackingCode));
    for (const row of rows) row.delivery = states.get(row.trackingCode ?? "") ?? "unknown";
  }
}
```

```bash
curl "http://localhost:3000/order_rows/query?\$select=product,delivery"
```

```json
[
  { "product": "Green tea", "id": 1, "delivery": "unknown" },
  { "product": "Teapot", "id": 2, "delivery": "in transit" }
]
```

- You get all rows of the answer at once, so ask the other service once, not per row.
- `trackingCode` was read for you, and is removed again, because the client did not select it.
- A caller who may not see `trackingCode` does not get `delivery` either.
- A filter, a sort or a total with `delivery` is a `400` with `FIELD_HOST_COMPUTED`.
- A controller for such a view does not start without the method: `"order_rows" declares @db.compute.host fields (delivery) — implement computeHost(rows, ctx) to fill them`.

The rules for the model are in [Fields Your Server Fills](/views/host-computed). To write through the same controller, make it a [writable view](./writable-views).

## Extra data {#decoraterows}

`decorateRows()` adds what is no field at all. It works on every controller:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { signLinks } from "./files"; // your own: returns a Map from id to link
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override async decorateRows(rows: Record<string, unknown>[]) {
    const links = await signLinks(rows.map((row) => row.id as number));
    for (const row of rows) row.$invoice = links.get(row.id as number);
  }
}
```

```json
{ "product": "Green tea", "id": 1, "$invoice": "https://files.example.com/1?sig=…" }
```

- Begin your keys with `$`, so that they never have the name of a field. `$actions`, `$disabledReasons`, `$distance` and `$score` are taken.
- The key fields of a row are always there. Another field is missing when the client did not select it. If you need one, add it in [`transformProjection()`](./field-access#transformprojection); then the client gets it too.

## What both hooks get

The second argument tells you about the request:

| Key              | What it is                                                            |
| ---------------- | --------------------------------------------------------------------- |
| `ctx.endpoint`   | `query`, `pages`, `geo` or `one`                                      |
| `ctx.projection` | the fields that are read, `undefined` for all                         |
| `ctx.controls`   | the settings of the URL. Do not change them                           |
| `ctx.fields`     | only in `computeHost()`: the fields to fill. Others are removed again |

- They run once per answer, `computeHost()` first. The rows have their [`$actions`](./action-availability) already.
- They do not run for `$count`, totals, a `404`, and for rows that come with `$with`: change those inside their parent row.

## Do not correct stored values here

It is tempting to write `row.status = "late"` for an old order. The answer then shows one value, while the database still filters, sorts and counts by the stored one. Choose by what the value must do:

| The corrected value                 | Use                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| is only shown                       | `computeHost()`, with a name of its own: `shownStatus`                                                                                       |
| must be filtered, sorted or counted | a view: a [computed column](/views/computed-columns) for a number, or a field of [one joined row](/views/joins) for anything else            |
| is stored wrong                     | correct it when it is written, with [`onWrite()`](./write-hooks#onwrite), and [change the rows](/sync/programmatic#data-steps) that you have |

## Next steps

- [Fields Your Server Fills](/views/host-computed)
- [Hide Fields](./field-access)

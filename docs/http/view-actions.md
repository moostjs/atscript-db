---
outline: deep
description: Offer the actions of a table on the rows of a view, for one row, for a selection and for all matching rows.
---

# Actions on a View

A list often reads from a view, for example orders with the name of the customer. "Cancel" is an action of the orders controller. `@DbActionsFrom` offers it on the view as well, without writing it twice.

The view:

```atscript
// src/views.as
import { Customer, Order } from './shop'

@db.view 'order_list'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
export interface OrderListRow {
    @meta.id
    id: Order.id

    product: Order.product
    status: Order.status
    customerName?: Customer.name
}
```

Its controller:

```ts
import { AsDbReadableController, DbActionsFrom, ReadableController } from "@atscript/moost-db";
import { OrdersController } from "./orders.controller";
import { OrderListRow } from "./views.as";

@ReadableController(OrderListRow)
@DbActionsFrom(() => OrdersController)
export class OrderListController extends AsDbReadableController<typeof OrderListRow> {}
```

`GET /order_list/meta` now lists the actions of the orders, and `$actions=true` works on the rows of the view. The controller of the orders must be registered in the app.

**Who may run an action is still decided by `OrdersController`**: its guards, `prepareRequest()`, its row filter, the rules of the action, the method. So put these permissions there. For the lists of `/meta` and `$actions` its guards do not run, only `prepareRequest()`.

::: warning The view needs its own row filter
Which rows a caller can read in the view is decided by the controller of the view. The row filter of `OrdersController` does not hide them there: see [Limit Rows](./row-access).
:::

A [writable view](./writable-views) does not need this: its controller can have actions of its own.

## Which row belongs to which {#id-map}

Each row of the view must give the key of its order. When the view has the key of the table as a plain column, under any name, it is found by itself. Name the columns when it is there twice, or inside a JSON column:

```ts
@DbActionsFrom(() => OrdersController, { idMap: { id: "firstOrderId" } })
@DbActionsFrom(() => OrderItemsController, { idMap: { orderId: "order", productId: "product" } })
@DbActionsFrom(() => OrdersController, { actions: ["cancel", "ship"] }) // only some
```

| Option    | Meaning                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `idMap`   | field of the table → column of the view. The fields must be exactly the primary key or one unique index. Required on a controller without a view |
| `actions` | the names of the actions to offer; all by default. Actions for the whole table are never offered                                                 |

- You can write the decorator several times, for several tables. The top one comes first in `/meta`.
- A row where the column is `null`, for example after a left join, has none of these actions.
- When `hasField()` or `transformProjection()` of the view hides such a column, its actions disappear.
- A name can be used only once. An action of the view itself with the same name is a mistake.

::: warning Mistakes appear with the first request
A wrong column or name, or a controller that is not registered, makes the whole `/meta` of the view a `500`. The reason is only in the log of the server. Request `/meta` in a test.
:::

## What the client sees

| Request                                                                 | Answer                                                                                                                                                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/order_list/meta`                                                      | the entries of the table, for this user, after the view's own. `value` is the address at the table, `owner` its path. `idMap` is there unless both use the same key |
| `/order_list/query?$actions=true`                                       | [`$actions` and `$disabledReasons`](./action-availability) of the order behind each row. The columns with the key are always in the answer                          |
| [`/order_list/meta/actions/1`](./action-availability#available-actions) | the same for one row, if the key of the view leads to the key of the table. Otherwise only the view's own actions: ask at `owner`                                   |

To run an action, the client sends a normal [request](./action-requests) to `value`, with the key of the table. The [HTTP client](./client-actions#delegated-actions) finds the address by itself: `orderList.action("cancel", [{ id: 1 }])`.

If `prepareRequest()` of the table refuses the user with `401` or `403`, the view just lists none of its actions.

## All matching rows {#query-targets-on-delegated-actions}

When the action has a [`queryTarget`](./query-targets), it works for the filter of the view too, for example by customer name. The request goes to the view, at the address in `queryTarget.url`:

```bash
curl -X POST http://localhost:3000/order_list/delegated-actions/cancel \
  -H "Content-Type: application/json" \
  -d '{"query": {"q": "customerName=Ada", "expectCount": 3}}'
```

```json
{
  "matched": 3,
  "processed": 2,
  "skipped": [{ "id": { "id": 2 }, "reason": "Already shipped" }],
  "failed": []
}
```

1. The view finds its rows, with its own read rules. `dryRun`, `expectCount`, `maxRows` and `exclude` count rows of the view.
2. Each row is translated to its order. An order that appears in several rows runs once. If you exclude one of the rows, the order is left out.
3. The action of the table runs in batches, each with everything that a normal request has: guards, `prepareRequest()`, row filter, rules, form.

The answer is the [summary](./query-targets#batches), with these additions:

| In the summary          | Meaning                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `skipped`, `"unmapped"` | the row has no order                                                                                                    |
| `skipped`, `"stale"`    | the row no longer matches, checked before each further batch                                                            |
| `failed`, `"not run"`   | no method ran for it                                                                                                    |
| `message`, `messages`   | what the method returned as `message`: all different texts together, and the text of each batch                         |
| `aborted`               | a batch failed after the method had started. Earlier batches stay, see [When the method stops](./query-targets#aborted) |

If the first batch is refused before the method starts, for example by a guard or a wrong form, that error is the answer, and nothing ran.

| Status | When                                                                             |
| ------ | -------------------------------------------------------------------------------- |
| 403    | the action is not listed for this user                                           |
| 404    | there is no such action                                                          |
| 400    | the action has no `queryTarget`, or [the query is wrong](./query-targets#errors) |

### In the method of the table {#what-the-source-sees}

In such a batch, `@Body()`, `@DbActionIDs()` and the other parameters are those of the batch. But **the URL, the query string, the headers and the cookies are those of the request to the view**.

- Decide permissions by the ids or the row filter, never by the URL.
- Headers, cookies and a status that you set are thrown away. Do not write to the raw response: it belongs to the view.

`prepareRequest()` of the view runs first, with [`endpoint: "delegatedAction"`](./request-policy).

## Next steps

- [Limit the Rows of an Action](./action-access)
- [Views](/views/)
- [Actions in Atscript UI](https://ui.atscript.dev/tables/actions)

---
description: Get the rows of another table controller that match a client's query, with the rules of that controller - for commands such as "attach all matching orders".
---

# Use the Query of Another Controller {#resolve-query}

"Put all matching orders into this delivery." The command belongs to the deliveries, but the query is one for orders, with the rules of the orders controller: which rows and fields this user may see. `resolveQuery()` runs it there and gives you the rows:

```ts
import {
  AsDbController,
  DbAction,
  DbActionID,
  TableController,
  type TDbActionQueryTarget,
  useDbActionInput,
} from "@atscript/moost-db";
import { HttpError, Post } from "@moostjs/event-http";
import { useControllerContext } from "moost";
import { Delivery, DeliveryItem } from "./delivery.as";
import { deliveryItems } from "./delivery-db"; // db.getTable(DeliveryItem)
import { OrdersController } from "./orders.controller";

@TableController(Delivery)
export class DeliveriesController extends AsDbController<typeof Delivery> {
  @Post("actions/add-orders")
  @DbAction("addOrders", { label: "Add orders" })
  async addOrders(@DbActionID() delivery: { id: number }) {
    const input = (await useDbActionInput().load()) as { query?: TDbActionQueryTarget } | undefined;
    if (!input?.query) throw new HttpError(400, "Which orders?");
    const { dryRun, ...query } = input.query;
    const orders = await useControllerContext().instantiate(OrdersController);

    const rows = await orders.resolveQuery(query, {
      select: ["id"],
      scope: { status: "new" },
    });
    if (dryRun) return { matched: rows.length };
    await deliveryItems.insertMany(
      rows.map((row) => ({ deliveryId: delivery.id, orderId: row.id })),
    );
    return { message: `${rows.length} orders added` };
  }
}
```

```bash
curl -X POST http://localhost:3000/deliveries/actions/add-orders \
  -H "Content-Type: application/json" \
  -d '{"ids": {"id": 1}, "input": {"query": {"q": "customerId=1", "expectCount": 2}}}'
# {"message":"2 orders added"}
```

The first argument is a text like `"customerId=1&$search=tea"`, or the object of a [query target](./query-targets#the-request): `{ q, exclude, expectCount, maxRows }`. `dryRun` is refused, so handle it yourself, as above.

::: warning An empty `q` means every row
That is why the example refuses a request without a query. The limit of 1,000 rows is a second safety net.
:::

[`instantiate()`](https://moost.org/moost/controller-context#create-an-instance-in-code) gives you the controller that is registered in the app. You can also [inject](https://moost.org/moost/di/) the class. Every table and view controller has the method, value-help controllers do not.

## Options

| Option   | Default  | Meaning                                                                                                                                                    |
| -------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select` | the key  | the fields to return, besides the key. A field that is [hidden from the caller](./field-access) or [filled by the server](/views/host-computed) is a `400` |
| `cap`    | 1,000    | the most rows. More are a `400` with `TARGET_TOO_LARGE`                                                                                                    |
| `scope`  | no limit | a filter of your own. It is trusted and may use hidden fields. **Never take field names from the client for it**                                           |

The key of a row is always returned, even when it is hidden from the caller. `transformProjection()` is not asked: protect fields with `hasField()`.

A view without a key is sorted by the fields in `select`, so these must be sortable.

## Whose rules apply

| Of the other controller                                                                              | Runs?                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `prepareRequest()` with `endpoint: "query"`, `hasField()`, `validateControls()`, `transformFilter()` | yes, for the user of the current request                                                                    |
| guards and interceptors of its `/query` route                                                        | **no**. Put the right to read into `prepareRequest()`                                                       |
| `queryTargetScope()`                                                                                 | no                                                                                                          |
| parameters in its path, such as `/stores/:storeId/orders`                                            | they are not there, unless the call comes from a route of that controller itself. Pass the store in `scope` |

The errors are those of a [query target](./query-targets#errors), so a client can count first and confirm here too. `prepareRequest()` may refuse with its own error.

## In a transaction

`resolveQuery()` opens no transaction and locks nothing. Inside `this.withTransaction()` it reads in your transaction, when both tables are in the same [`DbSpace`](/guide/connect). On MongoDB that means the same client, and a replica set.

Await it before your method returns. Outside of a running request it throws `resolveQuery must be awaited inside an event handler`.

## Next steps

- [Run on Every Matching Row](./query-targets)
- [Limit Rows](./row-access)

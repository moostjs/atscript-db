---
outline: deep
description: Decide who may run an action on which rows - with the row filter of the controller, and with a filter for a single action.
---

# Limit the Rows of an Action {#row-scoping}

An action only reaches rows that the caller may read. The filter that [limits the rows](./row-access) of the controller counts for its actions too, and you do nothing for it:

```ts
import type { FilterExpr } from "@atscript/db";
import { AsDbController, DbAction, DbActionID, TableController } from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order } from "./shop.as";
import { storeId } from "./store"; // see "Limit Rows"

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override transformFilter(filter: FilterExpr): FilterExpr {
    return { $and: [filter, { storeId: storeId() }] };
  }

  @Post("actions/cancel")
  @DbAction("cancel", { label: "Cancel" })
  async cancel(@DbActionID() id: { id: number }) {
    // runs only for an order of this store
    await this.table.updateOne({ ...id, status: "cancelled" });
  }
}
```

A row outside the filter is treated like a row that does not exist:

| Action for   | Answer                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| one row      | `404`                                                                                                                                    |
| several rows | the row is not allowed: a `409` for the whole request, or it is left out with [`onDisabledRows: "skip"`](./action-rules#rows-batch-mode) |

The filter is the one of `/one`, so it is [`transformOne()`](./row-access#transformone) if you have it. To refuse an action completely, use [`prepareRequest()`](./request-policy) with `ctx.action`, or a guard.

## A filter for one action {#action-row-scope}

Everybody in the store may see all orders, but only the person who created an order may cancel it. `actionRowScope()` returns the rows that one action may run on:

```ts
protected override async actionRowScope(action: string) {
  if (action !== "cancel") return undefined; // no limit
  const user = await currentUser();
  if (!user) throw new HttpError(401, "Please sign in");
  return { createdBy: user.id };
}
```

- It limits further: a row must also be inside the filter of the controller.
- `undefined` and `{}` mean "no limit". An error refuses the request.
- The answers are the same as above. The [rule](./action-rules) of the action does not run for such a row, so its reason tells nothing about it.
- [`$actions`](./action-availability) asks it too: the button is missing in the other rows.
- The filter may use [hidden fields](./field-access) and [related rows](/api/related-filters): `{ customer: { $some: { blocked: false } } }`. The client never sees it.

::: warning Only return a filter
The method runs for a row that exists, and not for one that is missing. If it does something that the caller can notice, such as setting a header, it shows which rows exist.
:::

### When the filter depends on the rows {#action-row-scope-candidates}

Sometimes the answer is in another place, for example in a service that knows who may refund what. The second argument tells you which rows are asked about:

```ts
protected override async actionRowScope(action: string, ctx: TDbActionScopeContext) {
  if (action !== "refund") return undefined;
  const rows = await ctx.loadRows(["customerId"]);
  const allowed = await refundableCustomers(rows.map((row) => row.customerId as number));
  return { customerId: { $in: allowed } };
}
```

| Key                    | What it is                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.loadRows(fields)` | these fields of the rows, and their keys. It asks the database once for the same fields                                                              |
| `ctx.ids`              | the keys of the rows, never empty. All actions of one request get the same list, so you can keep a result for it in a `WeakMap`                      |
| `ctx.purpose`          | `"execute"`: the action is about to run. `"rows"`: a list with `$actions`. `"available"`: [`/meta/actions`](./action-availability#available-actions) |

There are never more rows than the request has: one page of a list, the ids of the action, or one batch of a [query target](./query-targets). `ctx.ids` may name rows that do not exist, when the controller has no filter of its own. `loadRows` leaves them out.

## What runs in which order

1. Your [guards](https://moost.org/webapp/guards)
2. `prepareRequest()`, with `endpoint: "action"`, also for actions on the whole table
3. The filter of the controller
4. The ids of the body are checked, and [renamed ids](./old-ids) replaced
5. `actionRowScope()`, and the rows are loaded
6. The [rule](./action-rules) `disabled`
7. Your interceptors, the [form](./action-forms), the method

If there is no filter, no limit and no rule, step 5 loads nothing. A missing id then [reaches your method](./actions#what-is-checked).

## What is not covered

- `@DbActionID()` in a method **without `@DbAction`** is not limited: only the form of the id is checked. `@DbActionRow()` still is.
- An action with the option [`table`](./action-reference#bound-table-requirement) on a controller of its own has no filter. Check the row in the method.

## Next steps

- [Allow an Action by the State of a Row](./action-rules)
- [Which Actions a Row Allows](./action-availability)
- [Permissions](./permissions)
- [Actions in Aooth](https://aooth.moost.org/moost/db-actions): a role says who runs which action on which rows

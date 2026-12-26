---
description: Let each caller reach only their own rows - which method limits which request, related rows, and a complete example for an app with many tenants.
---

# Limit Rows

A shop has several stores, and each order belongs to one:

```atscript
@db.default 'berlin'
storeId: string
```

An employee may work only with the orders of their own store. No single hook covers every request, so the rule needs three of them:

```ts
import type { FilterExpr } from "@atscript/db";
import {
  AsDbController,
  notFoundError,
  TableController,
  type TDbWriteAction,
  type TDbWriteGuardContext,
} from "@atscript/moost-db";
import { Order } from "./shop.as";
import { loadStore, storeId } from "./store";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected prepareRequest() {
    return loadStore();
  }

  // GET, DELETE and actions
  protected override transformFilter(filter: FilterExpr): FilterExpr {
    return { $and: [filter, { storeId: storeId() }] };
  }

  // POST, PATCH and PUT: what is written belongs to this store
  protected override onWrite(_action: TDbWriteAction, data: object | object[]) {
    const stamp = (row: object) => ({ ...row, storeId: storeId() });
    return Array.isArray(data) ? data.map(stamp) : stamp(data);
  }

  // PATCH and PUT: the stored row must belong to it already
  protected override async guardWrite(ctx: TDbWriteGuardContext<Order>) {
    if (ctx.action.startsWith("insert")) return;
    const stored = await ctx.currentAll();
    if (stored.some((row) => row?.storeId !== storeId())) throw notFoundError();
  }
}
```

Opening, changing or deleting an order of another store is now a `404`, like an order that does not exist, and lists leave it out. A `PATCH` or `PUT` of a list with one such order writes nothing. One way is still open: [related rows](#related-rows). `ctx.currentAll()` gives the stored rows, in the order of the rows in the body, and `null` for a missing one.

::: tip When every row belongs to one customer
If the rule is "a customer never sees the rows of another", as in an app with many tenants, name [the owner of a row](/api/row-owner) in the model. It covers all requests, related rows, actions and your own code with one method. The hooks on this page are for finer rules inside the rows of one owner.
:::

The two helpers ask your [sign-in](https://moost.org/webapp/auth#_3-use-the-user-anywhere) once per request and keep the answer:

```ts
// src/store.ts
import { HttpError } from "@moostjs/event-http";
import { current, key } from "moost";
import { currentUser } from "./auth"; // your own: reads the session or the token

const store = key<string>("shop.store");

export async function loadStore() {
  const user = await currentUser();
  if (!user) throw new HttpError(401, "Please sign in");
  current().set(store, user.storeId);
}

export const storeId = () => current().get(store);
```

::: danger `PATCH` and `PUT` reach every row unless `guardWrite` checks it
`transformFilter` does not see them. Setting `storeId` in `onWrite` alone makes it worse: a `PATCH` of an order of another store then succeeds, and moves the order into the store of the caller.
:::

## Which hook limits which request {#row-scope}

| Request                                                                         | Rows limited by                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/query`, `/pages`, `/geo`, with `$count` and totals                            | `transformFilter`                                                                                                                                                                                                   |
| `/one`, `/meta/actions`, `DELETE`, and the rows of an [action](./action-access) | `transformOne`, which calls `transformFilter` by default                                                                                                                                                            |
| an action on [all matching rows](./query-targets#which-rows)                    | both, and `queryTargetScope`                                                                                                                                                                                        |
| **`PATCH`, `PUT`**                                                              | **nothing by default**: check the stored rows in `guardWrite`                                                                                                                                                       |
| `POST`                                                                          | there is no stored row: set the field in `onWrite`                                                                                                                                                                  |
| related rows loaded with `$with`                                                | `validateControls`, [below](#validatecontrols)                                                                                                                                                                      |
| related rows that a filter looks at with `$some` or `$none`                     | `transformRelationFilter`, [below](#transformrelationfilter)                                                                                                                                                        |
| related rows inside the body of a write                                         | refused, unless the model has [`@db.depth.limit`](/relations/deep-operations#depth-limit). Then `onWrite` or `guardWrite` of the controller that gets the request: the controller of the related table does not run |
| your own routes, and calls to the table                                         | [your own filter](./request-policy#own-routes)                                                                                                                                                                      |

Three things that the table does not show:

- **The rules count only for their own controller.** A second controller for the same table, or a [view](/views/) over it, shows all rows until it has the rule too.
- An id in a body is not limited: a client may write `customerId: 7` for a customer that it cannot see. Check it in `guardWrite` if that matters.
- A `POST` with a key or a unique value that a hidden row has already is a `409`, so the caller learns that it is taken.

## Write the filter

- The method gets the filter of the client, and returns the one to run. Combine them with `$and`, so that yours cannot be undone.
- It may be `async`.
- It may use every field, hidden ones too, and [related rows](/api/related-filters): `{ customer: { $some: { region: "north" } } }`. The relation needs no `@db.rel.filterable` for that. The limits of the database layer still count: 4 levels, and 16 of these filters in one query.
- On MongoDB, use a field without a [collation](/api/collation). Totals and views cannot compare such a field, so these requests would answer `400` to everybody who has the rule.

## Another rule for a single row {#transformone}

Override `transformOne()` when `/one` and `DELETE` should reach more or fewer rows than the lists. Here a manager can open any order, but sees only those of the own store in a list:

```ts
protected override transformOne(filter: FilterExpr) {
  return isManager() ? filter : this.transformFilter(filter);
}
```

This also decides which rows an action may touch.

## Related rows

Here a customer has the [relation](/relations/) `orders`. `GET /customers/query?$with=orders` loads orders, and the rules of `OrdersController` do not run for them. Limit them in every controller from which a client can reach orders:

- `CustomersController`, as below. As above, `prepareRequest()` loads the store first.
- **`OrdersController` itself**: `/orders/query?$with=customer($with=orders)` returns all orders of the customer, those of other stores too. Give it the same two methods. They find `orders` at every level.

When nobody needs the way back, close it instead: with `customer.orders` hidden by [`hasField()`](./field-access#related-rows), both kinds of requests are a `400`.

### Rows loaded with `$with` {#validatecontrols}

`validateControls()` gets the settings of a read, and may change them. Add your filter to each entry of `$with`, also to those inside other entries, because a client can write `$with=orders($with=customer($with=orders))`:

```ts
interface WithEntry {
  name: string;
  filter?: FilterExpr;
  controls?: { $with?: WithEntry[] };
}

function limitOrders(entries: WithEntry[] = []) {
  for (const entry of entries) {
    if (entry.name === "orders") {
      const mine = { storeId: storeId() };
      entry.filter = entry.filter ? { $and: [mine, entry.filter] } : mine;
    }
    limitOrders(entry.controls?.$with);
  }
}

@TableController(Customer)
export class CustomersController extends AsDbController<typeof Customer> {
  protected override validateControls(controls: Record<string, unknown>, type: TDbControlsType) {
    const refusal = super.validateControls(controls, type);
    if (refusal) return refusal;
    limitOrders(controls.$with as WithEntry[]);
  }
}
```

- Put the client's `entry.filter` into yours as it is, as shown. Do not copy it or drop it: if it has a `$some` or `$none`, and you also have `transformRelationFilter`, the request fails with a `500`, because the filter could no longer be limited.
- A text that you return is a [`400`](./errors#own-refusals). `type` is `query`, `pages`, `geo` or `getOne`, and `nested` for the inner level of [totals of totals](/api/two-level-aggregates), which is checked by a call of its own. For totals without groups, `controls.$groupBy` is `[]`.
- To hide a relation completely, use [`hasField("orders")`](./field-access).

### Rows that a filter looks at {#transformrelationfilter}

`/customers/query?orders=$some(status=new)` finds customers by their orders, and so it tells something about them. `transformRelationFilter()` gets each `$some` and `$none` of the client:

```ts
protected override transformRelationFilter(path: string, filter: FilterExpr): FilterExpr {
  const relation = path.split(".").at(-1);
  return relation === "orders" ? { $and: [{ storeId: storeId() }, filter] } : filter;
}
```

Now `$some` finds only customers with a new order in this store, and `$none` means "no new order that you can see".

- `path` is the way from this table: `orders` for a filter in the URL, `orders.items` for one inside it, or inside the filter of `$with=orders(…)`.
- With several levels, the inner filter comes first, and the outer call already has your changes in it.
- Your own filters, from `transformFilter` and `validateControls`, do not come here.

## The tenant is in the path {#multi-tenant}

With paths such as `/stores/rome/orders/query`, take the store [from the route](https://wooks.moost.org/wooks/generic-wooks#userouteparams). The controller stays the same, only `store.ts` changes:

```bash
npm install @wooksjs/event-core
```

```ts
// src/store.ts
import { HttpError } from "@moostjs/event-http";
import { useRouteParams } from "@wooksjs/event-core";

export function storeId() {
  const id = useRouteParams<{ storeId?: string }>().get("storeId");
  if (!id) throw new HttpError(400, "No store in the path");
  return id;
}

export async function loadStore() {
  // check here that the user may work for storeId()
}
```

```ts
app.registerControllers(["stores/:storeId/orders", OrdersController]);
```

When your own code reads this controller with [`resolveQuery()`](./resolve-query) from another route, there is no `storeId` in the path. The function above then refuses, which is right. Never treat a missing tenant as "all tenants".

## Next steps

- [Hide Fields](./field-access)
- [Check and Change Writes](./write-hooks): what `onWrite` and `guardWrite` can do
- [Limit the Rows of an Action](./action-access)
- [Limit What Is Read](https://aooth.moost.org/moost/db-read) in Aooth: the same from the roles of the user, without these methods

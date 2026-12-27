---
description: Change what a table controller does - override its methods to limit rows and fields, check writes, fill in data - and add your own routes.
---

# Customize a Controller

A [table controller](./setup) serves every request to everybody. You change that by overriding its methods, the hooks. Each hook has one job, and those that you leave out do nothing.

The examples here and on the next pages use the orders of the [Quick Start](/guide/quick-start), with a few more fields such as `storeId` and `cost`. This controller shows only the orders of the store that the user works for:

```ts
// src/orders.controller.ts
import type { FilterExpr } from "@atscript/db";
import { AsDbController, TableController } from "@atscript/moost-db";
import { HttpError } from "@moostjs/event-http";
import { currentUser } from "./auth"; // your own: reads the session or the token
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override async transformFilter(filter: FilterExpr) {
    const user = await currentUser();
    if (!user) throw new HttpError(401, "Please sign in");
    return { $and: [filter, { storeId: user.storeId }] };
  }
}
```

`GET /orders/query?status=new` now answers with the new orders of that store, and an order of another store is a `404`. Writes need [a rule of their own](./row-access).

To give users a button like "Ship" or "Cancel", write an [action](./actions) instead of a hook.

## All hooks

"Both" means `AsDbController` and `AsDbReadableController`, "writes" means `AsDbController` only.

### Requests and permissions

| Hook                                                                        | On   | Use it to                                                                                                          |
| --------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------ |
| <a id="preparerequest"></a>`prepareRequest(ctx)`                            | both | refuse a request, or load the rights of the user before anything else runs: [Decide per Request](./request-policy) |
| <a id="transformfilter"></a>`transformFilter(filter)`                       | both | [limit the rows](./row-access) of reads, deletes and actions                                                       |
| <a id="transformone"></a>`transformOne(filter)`                             | both | use [another limit](./row-access#transformone) for a single row                                                    |
| <a id="transformrelationfilter"></a>`transformRelationFilter(path, filter)` | both | limit the [related rows a filter looks at](./row-access#transformrelationfilter)                                   |
| <a id="hasfield"></a>`hasField(path)`                                       | both | [hide a field](./field-access): it cannot be named in a request                                                    |
| <a id="transformprojection"></a>`transformProjection(select)`               | both | [leave fields out](./field-access#transformprojection) of the answer                                               |
| <a id="validatecontrols"></a>`validateControls(controls, type)`             | both | refuse or change `$limit`, `$with` and the other [controls](./row-access#validatecontrols)                         |
| <a id="validateinsights"></a>`validateInsights(fields)`                     | both | refuse a field with [a text of your own](./field-access#validateinsights)                                          |
| `nestedAggregates()`                                                        | both | switch off [totals of totals](./permissions#aggregates)                                                            |

### Data

| Hook                                                         | On   | Use it to                                                                                |
| ------------------------------------------------------------ | ---- | ---------------------------------------------------------------------------------------- |
| <a id="computehost"></a>`computeHost(rows, ctx)`             | both | [fill fields](./row-data#computehost) that the model declares and your server calculates |
| <a id="decoraterows"></a>`decorateRows(rows, ctx)`           | both | [add extra data](./row-data#decoraterows) to the rows of an answer                       |
| <a id="computeembedding"></a>`computeEmbedding(text, field)` | both | turn the search text into a vector: [Vector Search](/search/vector-search)               |
| <a id="resolverowids"></a>`resolveRowIds(ids, ctx)`          | both | [accept ids that were renamed](./old-ids)                                                |

### Writes

| Hook                                                                                    | On     | Use it to                                                                                                            |
| --------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------- |
| <a id="onwrite"></a>`onWrite(action, data)`                                             | writes | [change the body](./write-hooks#onwrite) before it is checked                                                        |
| <a id="readablefields"></a>`readableFields(paths)`                                      | writes | say which fields a `PATCH` may [count on](./field-access#operators), when `hasField()` answers by the right to write |
| <a id="keptonreplace"></a>`keptOnReplace(action)`                                       | writes | [protect fields](./write-hooks#keptonreplace) from a `PUT` that leaves them out                                      |
| <a id="guardwrite"></a>`guardWrite(ctx)`                                                | writes | [check a write](./write-hooks#guardwrite) against the stored row                                                     |
| <a id="checkwrite"></a><a id="usescheckwrite"></a>`checkWrite(ctx)`, `usesCheckWrite()` | writes | [check the rows](./write-hooks#checkwrite) after the write, before it is final                                       |
| <a id="onremove"></a>`onRemove(id)`, `guardRemove(ctx)`                                 | writes | [check a delete](./write-hooks#deletes)                                                                              |
| `returnRepresentation()`                                                                | writes | [send the stored row back](./crud#post-insert-representation) after an insert                                        |

### Actions and `/meta`

| Hook                                                                                                                                | On   | Use it to                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `actionRowScope(action, ctx)`                                                                                                       | both | [limit the rows](./action-access) of one action                                                                                                 |
| <a id="actionfieldvisible"></a>`actionFieldVisible(action)`                                                                         | both | hide fields from [the rule of one action](./action-availability#actionfieldvisible)                                                             |
| `queryTargetScope(action)`                                                                                                          | both | limit [all matching rows](./query-targets#which-rows)                                                                                           |
| <a id="applymetaoverlay"></a>`applyMetaOverlay(meta)`                                                                               | both | change [`/meta`](./meta-hooks) per user                                                                                                         |
| <a id="buildactions"></a><a id="allowedactions"></a>`buildCrud()`, `buildActions()`, `allowedActions(names)`                        | both | choose the [requests and actions](./meta-hooks#buildactions) that are listed                                                                    |
| <a id="authorizeform"></a>`authorizeForm(name, actions)`                                                                            | both | refuse the [form of an action](./meta-hooks#authorizeform)                                                                                      |
| <a id="meta"></a><a id="getserializeoptions"></a><a id="metahttpcaching"></a>`meta()`, `getSerializeOptions()`, `metaHttpCaching()` | both | [add to `/meta`](./meta-hooks#meta), change its [annotations](./meta-hooks#getserializeoptions) and its [caching](./meta-hooks#metahttpcaching) |
| `metaTranslation()`                                                                                                                 | both | switch off the [translation of `/meta`](./i18n#meta-translation)                                                                                |
| `offlineOwner()`                                                                                                                    | both | name the user of an answer, as a second lock for [rows on the device](./offline#owner)                                                          |

## Add your own routes

Add a method with a [route decorator of Moost](https://moost.org/webapp/routing#http-method-decorators). This one answers `GET /orders/stats`:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { Get } from "@moostjs/event-http";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  @Get("stats")
  async stats() {
    return {
      open: await this.table.count({ filter: { status: "new" } }),
      all: await this.table.count(),
    };
  }
}
```

```json
{ "open": 2, "all": 3 }
```

::: warning Your own route runs none of the hooks
`stats()` counts the orders of all stores, for everybody. How to apply the same rules is in [Decide per Request](./request-policy#own-routes).
:::

## Use the table {#accessing-the-underlying-table}

Every hook and every method of your own can use:

| Property        | What it is                                                                                                                                                                                                                          |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `this.readable` | the table or view, for [reading](/api/queries)                                                                                                                                                                                      |
| `this.table`    | the table, for reading and [writing](/api/crud). It is there on a read-only controller too, so that its [actions](./actions) can write. On a view it throws; on a [writable view](./writable-views) it is the table behind the view |
| `this.logger`   | the logger of the controller                                                                                                                                                                                                        |

Calls to `this.table` go straight to the database. No hook runs, only the rules of the model.

### Several tables in one transaction {#withtransaction}

`this.withTransaction()` runs your function in [one transaction](/api/transactions). When it throws, nothing is stored:

```ts
await this.withTransaction(async () => {
  await this.table.updateOne({ id, status: "cancelled" });
  await auditLog.insertOne({ orderId: id, text: "cancelled" });
});
```

## Run code at the start {#init}

`init()` runs once, when the controller is created. It may be `async`, but the app does not wait for it, and an error is only logged. So do not create tables here: [sync](/sync/) them before the server starts.

## Next steps

- [Limit Rows](./row-access): which hook covers which request
- [Check and Change Writes](./write-hooks)
- [Actions](./actions): buttons that run your code

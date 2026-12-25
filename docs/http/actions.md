---
description: Add buttons such as "Ship" or "Cancel" to a table - a method on the controller, listed in /meta, with checked ids, rules and forms.
---

# Actions

An action is something a user does with a row, with several rows or with the whole table: ship an order, block customers, export a list. You write a method and mark it with `@DbAction`:

```ts
import { AsDbController, DbAction, DbActionID, TableController } from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction("ship", { label: "Ship" })
  async ship(@DbActionID() id: { id: number }) {
    await this.table.updateOne({ ...id, status: "shipped", shippedAt: Date.now() });
    return { message: "The order is on its way" };
  }
}
```

[`/meta`](./meta) now lists it, so a user interface can show the button in each row:

```json
{
  "name": "ship",
  "label": "Ship",
  "level": "row",
  "processor": "backend",
  "value": "/orders/actions/ship"
}
```

A click sends the key of the row:

```bash
curl -X POST http://localhost:3000/orders/actions/ship \
  -H "Content-Type: application/json" \
  -d '{"ids": {"id": 1}}'
```

```json
{ "message": "The order is on its way" }
```

[Atscript UI](https://ui.atscript.dev/tables/actions) shows such buttons for you, and the [HTTP client](./client-actions) sends the request: `client.action("ship", { id: 1 })`.

::: tip Pass the id on with `...id`
A client may also name the row by a unique field, for example `{"ids": {"email": "ada@example.com"}}` for a customer. Then there is no `id.id`. `{ ...id, … }` works for every key. The type `{ id: number }` describes only the usual case.
:::

## Action or endpoint?

Write an action when a user interface should offer it: it gets the button, the check of the ids, the rules of a row and a form. For everything else, such as a report or a call from another server, a [route of your own](./customization#add-your-own-routes) is simpler. An action is a normal `POST` route too, with your [guards](https://moost.org/webapp/guards) and everything else from Moost.

## One row, several rows, or the table {#levels}

The parameters of the method decide where the button appears:

| Parameter                             | `level` | Button                           | Body                                    |
| ------------------------------------- | ------- | -------------------------------- | --------------------------------------- |
| `@DbActionID()` or `@DbActionRow()`   | `row`   | in each row                      | `{ "ids": { "id": 1 } }`                |
| `@DbActionIDs()` or `@DbActionRows()` | `rows`  | above the table, for a selection | `{ "ids": [{ "id": 1 }, { "id": 2 }] }` |
| none of them                          | `table` | above the table                  | none                                    |

`@DbActionRow()` gives you the loaded row instead of its key: see [Use the row](./action-rules#row-injection).

An action for several rows, in one transaction with an entry in a log:

```ts
@Post("actions/cancel")
@DbAction("cancel", { label: "Cancel", intent: "negative" })
async cancel(@DbActionIDs() ids: { id: number }[]) {
  await this.withTransaction(async () => {
    await this.table.bulkUpdate(ids.map((id) => ({ ...id, status: "cancelled" as const })));
    await auditLog.insertOne({ text: `cancelled ${ids.length} orders` });
  });
  return { message: `${ids.length} orders cancelled` };
}
```

An action does not open a transaction by itself.

## What is checked

The ids are always checked: they must name a key of the table, with the right types. **That the row exists is checked only if there is a reason to load it**: a [rule](./action-rules), a [row filter](./action-access), or `@DbActionRow()`. The first example has none, so it answers "The order is on its way" for the order 99 too. Use one of them, or look at `matchedCount`:

```ts
const { matchedCount } = await this.table.updateOne({ ...id, status: "shipped" });
if (matchedCount === 0) throw notFoundError();
```

## The answer {#success-response}

The status is `201`, and the body is what you return. A method that returns nothing answers `204`. If the body has a `message`, user interfaces show it. That is a convention, not a rule: return whatever your client needs.

## All pages about actions

| Page                                                                                                           |                                                                     |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| <a id="body-envelope"></a>[Requests and Answers](./action-requests)                                            | the body, the ids, and every error                                  |
| <a id="input-form"></a>[Ask for Input](./action-forms)                                                         | a form that the user fills in first                                 |
| <a id="disabled-reasons"></a><a id="row-injection"></a>[Allow an Action by the State of a Row](./action-rules) | "only new orders can be shipped", with a reason; use the loaded row |
| <a id="action-row-scope"></a>[Limit the Rows of an Action](./action-access)                                    | who may run it on which rows                                        |
| [Buttons Without a Handler](./action-buttons)                                                                  | links, buttons for your interface, handlers elsewhere               |
| <a id="available-actions"></a>[Which Actions a Row Allows](./action-availability)                              | tell a table which buttons to show                                  |
| [Run on Every Matching Row](./query-targets)                                                                   | "select all 5,000"                                                  |
| [Actions on a View](./view-actions)                                                                            | the actions of a table on the rows of a view                        |
| <a id="method-decorators"></a><a id="dbactionid-dbactionids"></a>[Action Reference](./action-reference)        | all decorators, options, warnings and types                         |

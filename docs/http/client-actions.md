---
outline: deep
description: Run the actions of a controller with the HTTP client - for one row, several rows or all that match - show their form, open a page, and handle refusals.
---

# Run Actions

An [action](./actions) is a button of the server: ship an order, cancel several, refresh the prices. The client runs it by its name:

```ts
await orders.action("ship", { id: 1 }, { trackingCode: "T-4711" }); // one row, with a form
await orders.action("reopen", [{ id: 2 }, { id: 3 }]); // several rows
await orders.action("refresh"); // the whole table
```

The first call loads [`/meta`](./client-meta), which says where each action is and which rows it takes. In Node.js the client needs the option [`baseUrl`](./client#options).

- **A row is always an object** with the fields of its key, never a bare value: `{ id: 1 }`, not `1`. An action for several rows takes a list, also for a single one. Otherwise the client throws a `TypeError`.
- A unique key works too: `{ email: "ada@example.com" }`.
- The third parameter is the answer to the [form](./action-forms). The client does not check it, the server does.

The method returns what the server answers. By convention, that is an object with a `message` for the user. Say what you expect:

```ts
const result = await orders.action<{ message?: string }>("refresh");
result.message; // "Prices are up to date"
```

## Which actions a row allows {#available-actions}

Ask for `$actions` with the rows, or for a single row:

```ts
const rows = await orders.query({ controls: { $actions: true } });
rows[0].$actions; // ["ship", "edit"]
rows[2].$disabledReasons; // { ship: "Already shipped" }

await orders.availableActions(3);
// { actions: ["reopen", "edit"], disabledReasons: { ship: "Already shipped" } }
```

It works in `query()`, `pages()`, `one()` and the geo methods. What the two keys mean is in [Which Actions a Row Allows](./action-availability).

## Show the form {#get-action-form}

```ts
const form = await orders.getActionForm("ship"); // null: the action has no form
```

The result is a compiled type with labels and rules, like the import of an `.as` file. Build the inputs from it, or give it to a form component of [Atscript UI](https://ui.atscript.dev/tables/actions). It is loaded once. `getActionFormTexts("ship")` returns the translated texts that came with it.

## When it is refused {#error-cases}

```ts
import { ActionDisabledError, ClientError } from "@atscript/db-client";

try {
  await orders.action("ship", { id: 3 }, { trackingCode: "T-4711" });
} catch (error) {
  if (error instanceof ActionDisabledError) {
    error.message; // "Already shipped"
    error.id; // { id: 3 }
  } else if (error instanceof ClientError) {
    error.status; // for example 400: the form is wrong
  }
}
```

`ActionDisabledError` means that a [rule](./action-rules) of the action says no. For several rows, `ids` lists the refused ones, and `reasons` has a reason for each, or `null`. It is a `ClientError` too, with the status 409.

`ActionNotFoundError` means that `/meta` has no such action, perhaps because this user may not run it.

## Actions that open a page {#navigate}

An action can also be [a link](./action-buttons), for example to `/orders/$1/edit`. The client puts the key in the place of `$1` and opens the page. In an app with a router, open it yourself:

```ts
const orders = new Client<typeof Order>("/orders", {
  navigate: (url) => router.push(url),
});

await orders.action("edit", { id: 1 }); // router.push("/orders/1/edit")
```

- The key is the [`preferredId`](./action-requests#preferred-id) of the table. A key of several fields becomes `acme/7`, each part encoded for a URL.
- Links for several rows or for the table are opened as they are.
- Without a browser and without `navigate`, and for actions that your interface handles itself (`processor: "custom"`), the client throws an `ActionUnsupportedError`.

## All rows that match {#query-targets}

If the action [allows it](./query-targets), send the filter instead of the ids. First count, then run:

```ts
import type { TDbQueryTarget } from "@atscript/db-client";

const target: TDbQueryTarget<typeof Order> = {
  filter: { status: "shipped" },
  exclude: [{ id: 7 }],
};

const { matched } = await orders.countActionTarget("reopen", target);
const report = await orders.actionOnQuery("reopen", { ...target, expectCount: matched });
// { matched: 2, processed: 2, skipped: [], failed: [] }
```

| Key               | Meaning                                  |
| ----------------- | ---------------------------------------- |
| `filter`          | the filter, as in `query()`              |
| `search`, `index` | a [text search](/search/), and its index |
| `exclude`         | rows to leave out                        |
| `expectCount`     | run only if exactly so many rows match   |
| `maxRows`         | a lower limit than that of the action    |

- **Without `filter` and `search`, it runs on every row.** A misspelled key, `{ filtr: … }`, is refused with a `ClientValidationError`.
- **Look at the report, not only for an error.** `failed` lists rows that did not work, each with a `reason`. `aborted` means that it stopped in the middle, and the rows before stay changed.
- When the server refuses the whole call, you get an `ActionTargetError`. Its `code` is `TARGET_CHANGED` (ask the user again, with the new number in `matched`), `TARGET_TOO_LARGE` (`cap` is the limit) or `TARGET_INVALID`.
- An action that does not allow it throws an `ActionUnsupportedError`.

The parts of the report are explained in [Run on Every Matching Row](./query-targets#batches).

## Actions of a view {#delegated-actions}

A view can [offer the actions of its table](./view-actions). Name the row by the column of the view that has the key of the table. The client sends the request to the table:

```ts
const [row] = await orderList.query({ controls: { $limit: 1 } });
await orderList.action("reopen", [{ id: row.id }]);
```

If the column has another name in the view, use that name: `{ orderNo: 1 }`. The client translates it, and throws a `TypeError` when it is missing. [`actionIdentifier()`](./client-api#helpers) takes the key out of a whole row.

## Next steps

- [Requests and Answers of an Action](./action-requests): the same without the client
- [Client Reference](./client-api#helpers): helpers that turn a row into an id or a text

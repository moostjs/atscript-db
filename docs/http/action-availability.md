---
description: Ask the server which actions each row allows right now, together with the rows of a list or for a single row.
---

# Which Actions a Row Allows

A table should show "Ship" as disabled for an order that is shipped already. The server can say which actions each row allows, together with the rows or for a single one.

## With the rows: `$actions` {#actions-augmentation}

Add `$actions=true` to a read:

```bash
curl "http://localhost:3000/orders/query?\$select=product&\$actions=true"
```

```json
[
  { "product": "Green tea", "id": 1, "$actions": ["ship", "edit"] },
  {
    "product": "Teapot",
    "id": 2,
    "$actions": ["edit"],
    "$disabledReasons": { "ship": "Already shipped" }
  }
]
```

For the button of an action:

| The action is in                                             | Show it                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `$actions`                                                   | enabled                                                                   |
| <a id="disabled-reasons-augmentation"></a>`$disabledReasons` | disabled, with the [reason](./action-rules#disabled-reasons) as a tooltip |
| neither                                                      | not at all: the rule gave no reason, or this user may not run it          |

- It works on `/query`, `/pages`, `/geo` and `/one`, not with `$count` and totals.
- Actions for one row and for several rows are listed, in the order of `/meta`. Those for the whole table are not.
- The rules can use fields that you did not select. They are loaded, and removed again.
- The list has only what this user may run: it follows [`applyMetaOverlay()` or `allowedActions()`](./meta-hooks#allowedactions) and [`actionRowScope()`](./action-access#action-row-scope).

This is a hint for the interface. The server checks everything again when the action runs.

With the [HTTP client](./client-actions), write `controls: { $actions: true }`. The rows then have both keys in their type.

## One row: `/meta/actions` {#available-actions}

A page may know only the id, or show an order that the user can work on but not read. This request answers without any data of the row:

```bash
curl http://localhost:3000/orders/meta/actions/2
curl "http://localhost:3000/customers/meta/actions?email=ada@example.com"
```

```json
{ "actions": ["edit"], "disabledReasons": { "ship": "Already shipped" } }
```

- The row is named as in [`/one`](./crud#get-one). The form with parameters is a `400` when they are no key.
- A row that does not exist, or that the user may not reach, gives `200` with `{ "actions": [] }`. So the answer does not show which ids exist.
- `prepareRequest()` runs with [`endpoint: "availableActions"`](./request-policy).

::: warning Never share this answer
It is for one row and one user. The server sends `Cache-Control: private, no-store`. Do not store it in a cache or a CDN.
:::

In the client this is `client.availableActions(2)`.

## Hide a field from the rule of one action {#actionfieldvisible}

The rules run with the fields that the caller may see. If your permissions show other fields for one action than for reading, say so in `actionFieldVisible()`. Its rule, and the reason it gives, then see only what your function allows:

```ts
protected override actionFieldVisible(action: string) {
  if (action !== "ship") return undefined; // the same as hasField()
  return (path: string) => path !== "note";
}
```

- It may be `async`, and can only hide more than [`hasField()`](./field-access) does.
- A value that is stored in one piece, such as a list or a JSON field, comes whole or not at all.
- It counts for `$actions` and `/meta/actions`. When the action runs, `hasField()` decides.

## Next steps

- [Allow an Action by the State of a Row](./action-rules)
- [Actions in Atscript UI](https://ui.atscript.dev/tables/actions)

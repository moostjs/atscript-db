---
outline: deep
description: Disable an action for rows in the wrong state, tell the user why, decide what happens to a selection, and use the row that the rule has loaded.
---

# Allow an Action by the State of a Row {#server-side-gate}

Only a new order can be shipped. Write that next to the action. The server then refuses all other orders, and a user interface can show the button as disabled:

```ts
import { AsDbController, DbAction, DbActionID, perRow, TableController } from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction<typeof Order, ["status"]>("ship", {
    label: "Ship",
    requiredFields: ["status"],
    disabled: perRow((order) => order.status !== "new"),
  })
  async ship(@DbActionID() id: { id: number }) {
    await this.table.updateOne({ ...id, status: "shipped" });
    return { message: "The order is on its way" };
  }
}
```

- `disabled` answers for each row: `true` means "not allowed".
- `requiredFields` names the fields that the rule reads. They are loaded for it, and your rule can use no others.
- The two types in `@DbAction<typeof Order, ["status"]>` let TypeScript check both. Write them together: with the first one alone, `requiredFields` does not compile.

For a shipped order the answer is a [`409`](./action-requests#action-disabled-error), and the method does not run. For an order that does not exist it is a `404`.

## Say why {#disabled-reasons}

Return a text instead of `true`:

```ts
@DbAction<typeof Order, ["status"]>("ship", {
  label: "Ship",
  requiredFields: ["status"],
  disabled: perRow((order) => {
    if (order.status === "shipped") return "Already shipped";
    if (order.status !== "new") return "Only new orders can be shipped";
    return false;
  }),
})
```

The user sees it in the error, and next to the button before the click: see [Which Actions a Row Allows](./action-availability). With a [translator](./i18n), the text is translated. Everybody who sees the row can read the reason, so do not put data into it that the caller may not see.

## Write the rule

- It cannot be `async`, and it sees only the row. For a rule that needs other tables or the user, use [`actionRowScope()`](./action-access#action-row-scope).
- A field of an object is named with a dot, in `requiredFields` and in the rule: `order["address.city"]`.
- A field that is [hidden from the caller](./field-access) is `undefined` in the rule. So write rules that refuse when a value is missing.
- Without `perRow()`, the function gets all rows at once and returns a list with one answer per row: `(orders) => orders.map((order) => …)`. You need this only to compare the rows. A list of another length is a `500`.

::: warning The rule is public
`/meta` contains the source text of `disabled`. Do not write secrets into it. A client should not run this text: names from outside the function do not exist there. It should ask for [`$actions`](./action-availability).
:::

## Several rows {#rows-batch-mode}

When some rows of a selection are not allowed, `onDisabledRows` decides:

| `onDisabledRows`        | What happens                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `"reject"`, the default | nothing runs. The `409` lists all rows that are not allowed                                         |
| `"skip"`                | the method gets only the allowed rows. If there is none, it does not run, and the answer is a `409` |

```ts
@Post("actions/cancel")
@DbAction<typeof Order, ["status"]>("cancel", {
  label: "Cancel",
  requiredFields: ["status"],
  disabled: perRow((order) => order.status === "shipped" && "Already shipped"),
  onDisabledRows: "skip",
})
async cancel(@DbActionIDs() ids: { id: number }[]) {
  await this.table.bulkUpdate(ids.map((id) => ({ ...id, status: "cancelled" as const })));
  return useDbActionTarget().summary();
}
```

A row that does not exist counts as not allowed. `useDbActionTarget().summary()` tells the user what was skipped, and why:

```json
{
  "matched": 3,
  "processed": 1,
  "skipped": [{ "id": { "id": 1 }, "reason": "Already shipped" }, { "id": { "id": 99 } }],
  "failed": []
}
```

## Use the row {#row-injection}

The rule has loaded the row already. `@DbActionRow()` gives it to your method:

```ts
@Post("actions/refund")
@DbAction<typeof Order, ["status", "price"]>("refund", {
  label: "Refund",
  requiredFields: ["status", "price"],
  disabled: perRow((order) => order.status !== "paid"),
})
async refund(
  @DbActionID() id: { id: number },
  @DbActionRow() order: Pick<Order, "id" | "status" | "price">,
) {
  await refundPayment(order.id, order.price ?? 0); // your own
  await this.table.updateOne({ ...id, status: "cancelled" });
}
```

- **It has only its key and the `requiredFields`.** Name more fields there, also without a rule, or load the whole row yourself. So use `Pick` for the type.
- **A field that is [hidden from the caller](./field-access) is missing here too.** Load it with `this.table` if your method needs it.
- `@DbActionRows()` gives a list. Without a rule and a [row filter](./action-access), a missing row is `undefined` in it.
- `@DbActionRow()` alone makes the action one [for a row](./actions#levels), and answers `404` for a missing one.

::: warning Another request may change the row meanwhile
The rule is checked before your method runs, not in its transaction. When it matters, repeat the condition in the write, or use a [version](/api/versioning):

```ts
const { matchedCount } = await this.table.updateMany(
  { ...id, status: "paid" },
  { status: "cancelled" },
);
```
:::

## Rules of buttons without a method

An entry of [`@DbRowActions`](./action-buttons) takes `requiredFields` and `disabled` too. There they decide only what is shown. The handler behind it needs the rule once more.

## Rules in a subclass

An override without a `disabled` of its own keeps the rule of the base. With one, only that one counts: see [Change an action in a subclass](./action-reference#overrides).

## Next steps

- [Limit the Rows of an Action](./action-access): rules that depend on the user
- [Which Actions a Row Allows](./action-availability)
- [Run on Every Matching Row](./query-targets)

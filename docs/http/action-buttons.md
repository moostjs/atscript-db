---
description: Offer buttons that open a page, that your interface handles itself, or that call a handler on another controller.
---

# Buttons Without a Handler

Not every button needs a method on this controller. "Edit" opens a page, "Export" is done by the user interface. List them above the class:

```ts
import { AsDbController, DbRowActions, DbTableActions, TableController } from "@atscript/moost-db";
import { Order } from "./shop.as";

@TableController(Order)
@DbRowActions({
  edit: { label: "Edit", processor: "navigate", value: "/orders/$1/edit" },
})
@DbTableActions({
  exportCsv: { label: "Export", processor: "custom" },
})
export class OrdersController extends AsDbController<typeof Order> {}
```

They appear in [`/meta`](./meta) after the actions with a method:

```json
[
  {
    "name": "exportCsv",
    "label": "Export",
    "level": "table",
    "processor": "custom",
    "value": "exportCsv"
  },
  {
    "name": "edit",
    "label": "Edit",
    "level": "row",
    "processor": "navigate",
    "value": "/orders/$1/edit"
  }
]
```

| Decorator           | Shown                                                    |
| ------------------- | -------------------------------------------------------- |
| `@DbRowActions()`   | in each row                                              |
| `@DbRowsActions()`  | for a selection                                          |
| `@DbTableActions()` | for the table                                            |
| `@DbActions()`      | each entry has its own `level`: `row`, `rows` or `table` |

The key, such as `edit`, is the name of the action. With several decorators, the lowest one comes first in the list.

## Three kinds: `processor`

| `processor`  | `value`                           | What the interface does                                            |
| ------------ | --------------------------------- | ------------------------------------------------------------------ |
| `"navigate"` | an address in your user interface | opens it                                                           |
| `"custom"`   | leave it out                      | raises an event with the name of the action, and your code does it |
| `"backend"`  | the path of a `POST` route        | sends the request, like for a method with `@DbAction`              |

### Open a page

In an action for a row, `$1` is replaced by the key of the row, for example `/orders/7/edit`. The fields of [`preferredId`](./action-requests#preferred-id) are used, encoded for a URL, and joined with `/` if there are several. In actions for a selection or the table, `$1` stays as it is.

### A handler on another controller {#backend}

```ts
@DbRowActions({
  refund: { label: "Refund", processor: "backend", value: "/payments/actions/refund" },
})
```

`value` is the whole path. **The server does not check that something is there.** The handler gets the usual [body](./action-requests).

An entry takes the same options as `@DbAction`, for example `icon`, `intent`, [`inputForm`](./action-forms#class-level-input-form) and [`disabled`](./action-rules). But they only describe the button. The form, the rule and the permissions must be checked again by the handler.

## An action on a plain controller {#plain-controllers}

The handler may be on a controller of Moost that has no table. Then name the table in `@DbAction`:

```ts
import { DbAction, DbActionRow, perRow, UseValidationErrorTransform } from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { Controller } from "moost";
import { orders } from "./db"; // db.getTable(Order)
import { Order } from "./shop.as";

@UseValidationErrorTransform()
@Controller("payments")
export class PaymentsController {
  @Post("actions/refund")
  @DbAction<typeof Order, ["status"]>("refund", {
    label: "Refund",
    table: orders,
    requiredFields: ["status"],
    disabled: perRow((order) => order.status !== "paid"),
  })
  async refund(@DbActionRow() order: Pick<Order, "id" | "status">) {
    await orders.updateOne({ id: order.id, status: "cancelled" });
    return { message: "Refunded" };
  }
}
```

- Without `@UseValidationErrorTransform()` a wrong id is a `500` instead of a `400`.
- Without `table` every request is a `500` with `ACTION_TABLE_NOT_BOUND`.
- Such a controller has no `/meta`, no `prepareRequest()` and no row filter. Nothing lists the action, so list it with `@DbRowActions` where its button should appear.

If the other controller serves a table and you want its actions on a view, there is a shorter way: [Actions on a View](./view-actions).

## Next steps

- [Action Reference](./action-reference): all options
- [Actions in Atscript UI](https://ui.atscript.dev/tables/actions)

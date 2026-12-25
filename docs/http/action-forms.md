---
description: Let an action ask the user for input - describe the form as an Atscript interface, get a checked object in your method, and serve the form to the interface.
---

# Ask for Input

Before an order is shipped, the user should enter the tracking code. Describe the form as an interface, like a table without `@db.table`:

```atscript
// src/forms.as
export interface ShipForm {
    @meta.label 'Tracking code'
    @expect.minLength 3
    trackingCode: string

    @meta.label 'Note for the customer'
    note?: string
}
```

Add a parameter with `@InputForm()`:

```ts
import {
  AsDbController,
  DbAction,
  DbActionID,
  InputForm,
  TableController,
} from "@atscript/moost-db";
import { Post } from "@moostjs/event-http";
import { ShipForm } from "./forms.as";
import { Order } from "./shop.as";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction("ship", { label: "Ship" })
  async ship(@DbActionID() id: { id: number }, @InputForm() form: ShipForm) {
    await this.table.updateOne({ ...id, status: "shipped", ...form });
    return { message: "The order is on its way" };
  }
}
```

The answers come in `input`:

```bash
curl -X POST http://localhost:3000/orders/actions/ship \
  -H "Content-Type: application/json" \
  -d '{"ids": {"id": 1}, "input": {"trackingCode": "T-4711"}}'
```

Your method runs only if they follow the rules of the interface. Otherwise the answer is a `400`:

```json
{
  "message": "trackingCode: Expected minimum length of 3 characters, got 1 characters",
  "statusCode": 400,
  "errors": [
    {
      "path": "trackingCode",
      "message": "Expected minimum length of 3 characters, got 1 characters",
      "code": "MIN_LENGTH",
      "params": { "min": 3, "actual": 1 }
    }
  ],
  "error": "Bad Request"
}
```

- You need no validator pipe for this.
- Fields that are not in the form are refused.
- Without `input` an empty form `{}` is checked, so your method always gets an object. But a request without any body is a `400`: send at least `{}`.
- There is one form per action. For more, put several objects into one interface.

`@InputForm(ShipForm, { … })` takes [options of the validator](https://atscript.dev/packages/typescript/validation-reference#options) as second argument, for example `{ partial: true }`.

## The import of the form

`@InputForm()` finds the form through the type of the parameter. That needs `emitDecoratorMetadata`, and a normal import:

```ts
import { ShipForm } from "./forms.as"; // not: import type { ShipForm }
```

With `import type` the program stops at the start: `@InputForm() could not resolve the form type`. Some lint rules, such as `consistent-type-imports`, rewrite the import like this. Switch them off for these files, or name the form yourself: `@InputForm(ShipForm)`.

## How an interface shows the form {#form-schema}

`/meta` names the form of the action, `"inputForm": "ShipForm"`. The controller serves its description:

```bash
curl http://localhost:3000/orders/meta/form/ShipForm
```

This is the same format as [`type` in `/meta`](./meta#build-the-columns-of-a-table), with labels and rules. [Atscript UI](https://ui.atscript.dev/tables/actions) builds the form from it, and the [client](./client-actions) loads it with `getActionForm("ship")`.

- An unknown name is a `404`.
- Everybody who can reach the controller can read the form. To refuse it per user, see [Refuse a form](./meta-hooks#authorizeform).
- Several actions of a controller can use the same form. Two different forms with the same name cannot be on one controller: the second action is not listed.

## A form for a button without a method {#class-level-input-form}

When the handler is [on another controller](./action-buttons#backend), name the form in the entry:

```ts
@DbRowActions({
  refund: {
    label: "Refund",
    processor: "backend",
    value: "/payments/actions/refund",
    inputForm: RefundForm, // this controller serves the form …
  },
  invoice: {
    label: "Send invoice",
    processor: "backend",
    value: "/invoices/actions/send",
    inputForm: { name: "InvoiceForm", url: "/invoices/meta/form/InvoiceForm" }, // … or another one
  },
})
```

With `url`, `/meta` has the address in `formUrl`. The entry only describes the form: **the handler must check it** with an `@InputForm()` of its own.

## Next steps

- [Allow an Action by the State of a Row](./action-rules)
- [Requests and Answers](./action-requests)

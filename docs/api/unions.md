---
description: "Which columns an optional object, a union of objects and a mixed union become, and what you read back."
---

# Optional Objects and Unions

A field can hold [one of several kinds of value](https://atscript.dev/packages/typescript/interfaces-types#one-of-several), for example the data of a card or of a bank transfer:

```atscript
// src/order.as
interface CardPayment {
    method: 'card'
    amount: number
    last4: string
}

interface BankPayment {
    method: 'bank'
    amount: number
    iban: string
    bic?: string
}

@db.table 'orders'
export interface Order {
    @meta.id
    id: number

    payment: CardPayment | BankPayment

    refund?: CardPayment | BankPayment
}
```

You write one of them, and read back only its fields:

```ts
import { Order } from "./order.as.js";

const orders = db.getTable(Order);

await orders.insertMany([
  { id: 1, payment: { method: "card", amount: 24, last4: "4242" } },
  { id: 2, payment: { method: "bank", amount: 64, iban: "DE02" } },
]);

await orders.findMany({
  filter: { "payment.amount": { $gt: 50 } },
  controls: { $select: ["payment"] },
});
// [{ payment: { method: "bank", amount: 64, iban: "DE02" } }]
```

A field such as `method`, with another fixed value in each object, is not required. But it lets TypeScript and your code tell them apart.

This page is about SQL databases. MongoDB and the memory database store each value as it is; filters and sorts use the same names there.

## The columns of a union

Every field of every object gets a column. Fields with the same name and type share one:

| Column            | Can be empty | Why                                      |
| ----------------- | ------------ | ---------------------------------------- |
| `payment__method` | no           | required in both objects                 |
| `payment__amount` | no           | required in both objects                 |
| `payment__last4`  | yes          | only a card has it                       |
| `payment__iban`   | yes          | only a bank payment has it               |
| `payment__bic`    | yes          | optional, and only a bank payment has it |

- All columns of `refund` can be empty, because the whole field is optional. `refund: CardPayment | BankPayment | null` is stored in the same way.
- When you write another kind of payment, the columns of the old one are emptied.
- If two objects have a field with the same name but different types, it becomes a text column. If one of the two is an object or a list, it becomes a JSON column.

## Optional objects

A union with `null` and an optional object, such as `shipping: Address | null` and `shipping?: Address`, have the columns of `Address`. All of them can be empty. More about reading and filtering them: [Objects that can be missing](/api/storage#object-null-tests).

## Other unions

| Type                                             | Stored as                       | Good to know                                                                                        |
| ------------------------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `string \| null`, `number.int \| null`           | the column of the type          | the same as an optional field                                                                       |
| `'new' \| 'paid'`, `string.email \| string.uuid` | the column of their common type |                                                                                                     |
| `string \| number`                               | a text column                   | **the number comes back as text**: you write `5` and read `"5"`                                     |
| `Address \| string`, `Address \| Address[]`      | one JSON column                 | comes back as you wrote it; [the limits of JSON fields](/api/storage#working-with-json-fields) hold |

If the type of the value matters to your code, do not mix text and numbers in one field. Use two optional fields.

## Next steps

- [Nested Objects and JSON](/api/storage)
- [Change Parts of a Row](/api/update-patch)
- [Change a Type](/sync/change-types): when the field has data already

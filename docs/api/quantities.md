---
description: "Say in the model in which currency or unit a number is, fixed or per row, so that totals do not mix them and reads bring the currency along."
---

# Amounts and Units

`12.50` alone says little: euros or dollars, kilograms or pounds? With an annotation the model knows. Then totals do not add euros to dollars, the REST API sends the currency along with the amount, and a user interface can [show both](https://ui.atscript.dev/forms/locale#money).

```atscript
// src/invoice.as
@db.table 'invoice_items'
export interface InvoiceItem {
    @meta.id
    @db.default.increment
    id: number

    currency: db.currencyCode

    @db.amount.currency.ref 'currency'
    price: decimal

    @db.amount.currency 'EUR'
    shippingCost: decimal

    @db.unit 'kg'
    weight: number

    quantityUnit: string

    @db.unit.ref 'quantityUnit'
    quantity: number
}
```

| Annotation                           | Meaning                                                          | Field                         |
| ------------------------------------ | ---------------------------------------------------------------- | ----------------------------- |
| `@db.amount.currency 'EUR'`          | every row is in this currency                                    | `decimal`                     |
| `@db.amount.currency.ref 'currency'` | the currency stands in another field of the row                  | `decimal`                     |
| `@db.amount.minor 'EUR'`             | the amount counts [cents](#minor), every row is in this currency | `number.int` or `long`        |
| `@db.amount.minor.ref 'currency'`    | the same, and the currency stands in another field               | `number.int` or `long`        |
| `@db.unit 'kg'`                      | every row is in this unit. Any text is allowed                   | `number`, `decimal` or `long` |
| `@db.unit.ref 'quantityUnit'`        | the unit stands in another field of the row                      | `number`, `decimal` or `long` |

The compiler checks the rules:

- An amount of money is a `decimal`, or a whole number of [cents](#minor), because a `number` with a fraction [loses cents](/api/exact-numbers).
- A currency code has 2 to 10 capital letters or digits, such as `EUR` or `BTC`. `db.currencyCode` is a text that allows only such codes, on every write.
- The field that `.ref` names must be a text in the same interface. An inherited one counts too.
- A field has either the fixed form or the `.ref` form, not both.

The annotations change nothing in the database.

## Amounts in cents {#minor}

Payment services and many databases store `1999` for 19.99 euros. Say so with `@db.amount.minor`:

```atscript
// src/payment.as
@db.table 'payments'
export interface Payment {
    @meta.id
    @db.default.increment
    id: number

    currency: db.currencyCode

    @db.amount.minor.ref 'currency'
    total: long

    @db.amount.minor 'EUR'
    fee: number.int

    @db.amount.minor 'MILES', 0
    miles: number.int
}
```

**Everything works with the stored number:** inserts, filters, totals, `@expect.min`, the REST API. `total=1999` finds 19.99 euros. Only a user interface moves the point. The [forms and tables of Atscript UI](https://ui.atscript.dev/forms/locale) do it: they show and take `19.99`. Your own has to do it itself.

- **The number of digits comes from the currency,** as ISO 4217 lists it: `EUR` 2, `JPY` 0, `KWD` 3. So `"1999"` is €19.99, ¥1,999 or KWD 1.999.
- **For a code that ISO does not list, write the digits** as the second argument: `@db.amount.minor 'BTC', 8`. The compiler asks for them. If a payment service counts a currency in another way than ISO, write its digits too.
- `number.int` is exact up to 9 quadrillion. A `long` has no such limit, and comes as a text.
- `@db.column.precision` does not go together with it.

In your own code, `amountOf()` reads the annotation, and `currencyDigits()` knows the list. Both also work in a browser:

```ts
import { amountOf, currencyDigits } from "@atscript/db/meta";
import { Payment } from "./payment.as";

const amount = amountOf(Payment.type.props.get("total")?.metadata);
// { ref: "currency", minor: true }
currencyDigits("KWD"); // 3
```

::: warning Do not take the digits from `Intl`
Browsers do not agree: for `HUF` one says 0 digits and another 2. The same row would then differ by the factor 100.
:::

## Totals

A total over a field with a `.ref` annotation is refused, unless you group by the currency or unit:

```ts
await invoiceItems.aggregate({
  controls: {
    $groupBy: ["currency"],
    $select: ["currency", { $fn: "sum", $field: "price", $as: "total" }],
  },
});
// [{ currency: "EUR", total: "12.5" }, { currency: "USD", total: "8" }]
```

Without `currency` in `$groupBy` it throws `INVALID_QUERY`: see [Dimensions, Measures and Units](/api/dimensions#currency-and-unit).

## What the REST API adds {#select}

If a client asks for an amount, it gets the currency too, also when it did not ask for it:

```http
GET /invoice_items/query?$select=price
```

```json
[{ "price": "12.5", "currency": "EUR", "id": 1 }]
```

- The same holds for `@db.unit.ref`. For the fixed forms nothing is added: the value stands in [`/meta`](/http/meta), in the annotations of the field.
- A caller who may [not see the field](/http/field-access) `currency` gets only the price.
- **In `$with`, name both:** `$with=items($select=price,currency)`.
- Your own `findMany()` with `$select: ["price"]` returns only what you select.

## In other models

A reference `price: InvoiceItem.price` takes the fixed forms along, but not the `.ref` ones, because they name a field that may be missing there. In a view, write it again:

```atscript
@db.view 'item_list'
@db.view.for InvoiceItem
export interface ItemList {
    id: InvoiceItem.id

    currency: InvoiceItem.currency

    @db.amount.currency.ref 'currency'
    price: InvoiceItem.price
}
```

## Next steps

- [Exact Numbers](/api/exact-numbers): how to calculate with a `decimal`
- [Dimensions, Measures and Units](/api/dimensions)

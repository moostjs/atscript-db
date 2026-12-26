---
description: "Store prices as decimal and 64-bit ids as long, set the number of digits, and calculate exact totals on each database."
---

# Exact Numbers

A `number` cannot hold every value: `0.1 + 0.2` gives `0.30000000000000004`, and whole numbers are exact only up to 2⁵³. For money use `decimal`, for ids and counters of 64 bits use `long`:

```atscript
// src/payment.as
@db.table 'payments'
export interface Payment {
    @meta.id
    @db.default.increment
    id: long

    orderId: number

    @db.column.precision 18, 2
    amount: decimal
}
```

In your code both are text, so no digit gets lost, also in JSON:

```ts
import { Payment } from "./payment.as.js";

const payments = db.getTable(Payment);

await payments.insertMany([
  { orderId: 1, amount: "0.10" },
  { orderId: 1, amount: "0.20" },
  { orderId: 2, amount: "9.50" },
  { orderId: 2, amount: "10.00" },
]);

await payments.findById("4"); // { id: "4", orderId: 2, amount: "10.00" }, on SQLite "10"
```

A JavaScript number is refused: `amount: Expected string (decimal), got number`. Which text is valid, and how to calculate with such values, is in [Exact Numbers of Atscript](https://atscript.dev/packages/typescript/exact-numbers).

`number.int.int64` is a `number` in your code and exact only up to 2⁵³. Use `long` for larger values.

## Digits of a decimal {#precision}

`@db.column.precision 18, 2` means 18 digits, two of them after the point. **Without it you get `10, 2`** on PostgreSQL, MySQL and SQL Server. There,

- more digits after the point are rounded without an error: `9.005` is stored as `9.01`,
- a number that is too large is refused with `INVALID_QUERY`, `Numeric value out of range`.

SQLite, MongoDB and the memory database ignore the annotation. If your app runs on another database than your tests, a value that passes the tests can be rounded or refused there.

The annotation also works on a `number`. The column is then exact in the database, but your code still gets a JavaScript number.

## Read, filter and sort

Values are compared as numbers and not as text, on every database. `"9.50"` comes before `"10.00"`, and `"9.5"` finds `"9.50"`:

```ts
await payments.count({ filter: { amount: "9.5" } }); // 1
await payments.count({ filter: { amount: { $gte: "9.5" } } }); // 2
```

The **text** of the same value can differ. For `"9.5"` in a column with two digits you read:

| Database                      | Text     | Exact for                       |
| ----------------------------- | -------- | ------------------------------- |
| PostgreSQL, MySQL, SQL Server | `"9.50"` | all digits of the column        |
| MongoDB                       | `"9.5"`  | 34 digits                       |
| memory                        | `"9.5"`  | all digits                      |
| SQLite                        | `"9.5"`  | **15 digits**, more are rounded |

- So do not compare two decimals with `===` in your code: `"9.5"` and `"9.50"` are equal values.
- SQLite has no decimal type and keeps a floating-point number. A `long` is exact on SQLite too.
- In a list or a [`@db.json`](/api/storage) value, a `decimal` or `long` is plain text: it is returned as you wrote it.

`$inc`, `$dec`, `$mul` and [calculations in a query](/api/aggregate-expressions) refuse both types. Read the value, calculate in your code, and write it back with [a version check](/api/versioning).

## Totals {#totals}

`sum`, `avg`, `min` and `max` of these fields are text as well:

```ts
await payments.aggregate({
  controls: {
    $groupBy: ["orderId"],
    $select: ["orderId", { $fn: "sum", $field: "amount", $as: "paid" }],
    $sort: { orderId: 1 },
  },
});
// SQLite:                        [{ orderId: 1, paid: "0.3" }, { orderId: 2, paid: "19.5" }]
// PostgreSQL, MySQL, SQL Server: [{ orderId: 1, paid: "0.30" }, { orderId: 2, paid: "19.50" }]
```

| Database   | Sum of a `decimal`                                | Average                                                        | Sum of a `long` beyond 64 bits |
| ---------- | ------------------------------------------------- | -------------------------------------------------------------- | ------------------------------ |
| PostgreSQL | exact                                             | at least 16 digits                                             | exact                          |
| MySQL      | exact                                             | four digits more after the point than the column               | exact                          |
| SQL Server | exact to [38 digits](/adapters/mssql#limitations) | four digits more after the point than the column, at least six | exact                          |
| MongoDB    | exact to 34 digits                                | up to 34 digits                                                | exact                          |
| memory     | exact                                             | 15 digits                                                      | exact                          |
| SQLite     | 15 digits                                         | 15 digits                                                      | refused, `INVALID_QUERY`       |

::: warning On SQLite, filter a decimal total with a range
SQLite adds up floating-point numbers and shortens only the text. The sum above reads `"0.3"`, but `$having: { paid: "0.3" }` does not find it. Write `$having: { paid: { $gte: "0.295", $lt: "0.305" } }`.
:::

## Helpers {#exact-helpers}

`@atscript/db`, and for the browser `@atscript/db/meta`, have four functions for these values:

```ts
import { canonicalLong, compareExact, exactKey, toDecimalString } from "@atscript/db/meta";

compareExact("10", "9"); // above 0: "10" is larger
compareExact("9.5", "9.50"); // 0: equal
exactKey("9.50"); // "9.5": the same text for equal values, for a Map or a Set
canonicalLong(" +007"); // "7", or undefined if it is no 64-bit integer
toDecimalString(1e-7); // "0.0000001"
```

## Next steps

- [Filter Values](/api/filter-values): what a filter on these fields accepts
- [Totals per Group](/api/aggregation)

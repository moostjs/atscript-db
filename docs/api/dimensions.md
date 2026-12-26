---
description: "Decide in the model which fields may be grouped and summed, and keep currencies and units apart."
---

# Dimensions, Measures and Units

A sum over a column of ids, or over dollars and euros together, is a number without a meaning. In the model you can say which fields may be grouped, which may be summed, and in which currency or unit a number is.

```atscript
// src/payment.as
@db.table 'payments'
export interface Payment {
    @meta.id
    @db.default.increment
    id: number

    @db.column.dimension
    method: 'card' | 'transfer'

    @db.column.dimension
    currency: db.currencyCode

    @db.column.measure
    @db.amount.currency.ref 'currency'
    amount: decimal

    @db.column.dimension
    paidAt: number.timestamp

    reference?: string
}
```

- **`@db.column.dimension`**: you can group by this field.
- **`@db.column.measure`**: you can calculate with it. It must be a `number`, a `decimal` or a `long`.
- **`@db.amount.currency.ref`**: the currency of the amount stands in the field `currency` of the same row.

```ts
await payments.aggregate({
  controls: {
    $groupBy: ["currency", "method"],
    $select: ["currency", "method", { $fn: "sum", $field: "amount", $as: "paid" }],
    $sort: { currency: 1, method: 1 },
  },
});
// [
//   { currency: "EUR", method: "card", paid: "49.5" },
//   { currency: "EUR", method: "transfer", paid: "100" },
//   { currency: "USD", method: "card", paid: "20" },
// ]
```

This is the text that SQLite gives. PostgreSQL, MySQL and SQL Server write `"49.50"`, which is the same value: see [Exact Numbers](/api/exact-numbers).

## What the marks change

As soon as **one** field of a table has one of the two marks, all its [totals](/api/aggregation) are checked:

| In the query                                                                                           | Allowed fields | Otherwise                                                   |
| ------------------------------------------------------------------------------------------------------ | -------------- | ----------------------------------------------------------- |
| `$groupBy`, and the timestamp of a [calendar period](/api/calendar-buckets)                            | dimensions     | `Field "reference" is not a dimension`                      |
| `sum`, `avg`, `min`, `max`, `count` of a field, [calculations](/api/aggregate-expressions) in each row | measures       | `Aggregate field "id" is not a measure`                     |
| `countDistinct`, `first`, `last`, `$rowOrder`                                                          | both           | `Aggregate field "reference" is not a dimension or measure` |
| `count` of `"*"`                                                                                       |                | always allowed                                              |

- A refused query throws `INVALID_QUERY`, a `400` over HTTP.
- `filter` and `$where` may use every field, marked or not.
- A table without any mark allows everything. The marks change nothing in the database and in other reads.
- The outer part of a [query with two levels](/api/two-level-aggregates) is not checked, because it reads results and not fields.
- A [view](/views/aggregation-views) with fixed totals needs no marks.

## Currency and unit

`@db.amount.currency.ref 'currency'` says that the currency of an amount stands in another field, and `@db.unit.ref` does the same for a unit: see [Amounts and Units](/api/quantities). Every total over such a field needs the other field in `$groupBy`. A query that forgets the currency is refused, instead of adding euros to dollars:

```ts
await payments.aggregate({
  controls: {
    $groupBy: ["method"],
    $select: ["method", { $fn: "sum", $field: "amount", $as: "paid" }],
  },
});
// DbError: Aggregate "sum(amount)" requires "currency" in $groupBy — …
```

- This holds for every function over the field, but not for `count` of `"*"`. It does not need the marks above.
- With a fixed currency or unit, such as `@db.amount.currency 'EUR'`, there is no such condition.

## Next steps

- [Amounts and Units](/api/quantities): the annotations for currencies and units
- [Annotations](/adapters/annotations#aggregation): all of them in a table
- [Exact Numbers](/api/exact-numbers): why money is a `decimal`

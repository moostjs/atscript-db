---
description: Calculate a column of a view from its other columns with @db.compute - averages, shares and scores that you can filter, sort and page by.
---

# Computed Columns

`@db.compute` calculates a field from other fields of the same view. The database does it, so you can filter, sort and page by the result:

```atscript
import { Customer, Order } from './shop'

@db.view 'customer_values'
@db.view.for Customer
@db.view.joins Order, `Order.customerId = Customer.id`, 'left'
export interface CustomerValue {
    @meta.id
    id: Customer.id

    name: Customer.name

    @db.agg.count 'id'
    orders: Order.id

    @db.agg.sum 'total', `Order.status != 'new'`
    paid: Order.total

    @db.compute `paid / orders`
    average?: number

    @db.compute `paid + orders * 10`
    score: number
}
```

```ts
await db.getView(CustomerValue).findMany({
  filter: { orders: { $gte: 1 } },
  controls: { $sort: { score: -1, id: 1 }, $select: ["name", "average", "score"] },
});
// [
//   { name: "Ada", average: 44, score: 108 },
//   { name: "Bob", average: 20, score: 60 },
//   { name: "Cleo", average: 49, score: 59 },
// ]
```

Over HTTP this is `/customer_values/query?orders>=1&$sort=-score,id`.

It works in every view that sync creates, not on a table. For a calculation in a single query, use [`aggregate()`](/api/aggregate-expressions).

## What you can write {#grammar}

| Form                | Example                                                 |
| ------------------- | ------------------------------------------------------- |
| `+` `-` `*` `/`     | `paid + orders * 10`                                    |
| `-` before a value  | `-(paid - 5)`                                           |
| parentheses         | `(paid + 5) * orders`                                   |
| number              | `10`, `2.5`, `1e3`                                      |
| `coalesce(a, b, …)` | `coalesce(paid, 0)`: the first value that is not `null` |

Nothing else is possible: no `%`, no texts, no comparisons, no other functions.

- **Name fields of the view, not of a table.** `` `Order.total * 2` `` is refused: declare `total: Order.total` first, then write `total * 2`. Totals, fields of a [first-row join](/views/joins#first-row-joins) and other computed columns are fine.
- **Every field must be a number**, `number` or `number.int`. A `decimal`, a time, a text and a boolean are refused. The column itself is always a `number`.
- At least one field is required, and a column cannot depend on itself.

## Empty values and division {#semantics}

| Case                          | Result                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| one of the values is `null`   | `null`. Use `coalesce` for a value instead                                            |
| division by zero              | `null`, never an error                                                                |
| `7 / 2`                       | `3.5`, also for whole numbers                                                         |
| a number beyond about 1.8e308 | an error on PostgreSQL and MySQL for the whole read, `Infinity` on SQLite and MongoDB |

**A result that can be `null` needs an optional field.** The compiler insists on it for every `/`, and when a field in the calculation is optional.

Results are normal floating point numbers. Do not compare a fraction with `=`: ask for `average >= 2.5`, not for `average = 2.5`. Whole numbers are exact up to 2^53.

## Calculate with a condition

`@db.view.filter` cannot calculate. In a view with totals, compare the computed column in `@db.view.having`:

```atscript
@db.view.having `score > 50`
```

In other views, filter by the column when you read, or put a second view with the filter [on top](/views/define#views-over-views).

## Who sees it {#visibility}

A computed column never tells more than its fields do:

- If a field is [write-only](/http/write-only), the column is write-only too. With an [encrypted](/api/encryption) field you cannot calculate.
- If [`hasField()`](/http/field-access#hasfield) hides a field from a user, every column that is calculated from it is hidden as well.

In [`/meta`](/http/meta#read-only-fields) the column has `computed: true` and `readOnly: true`, and it can be sorted and filtered.

The [memory adapter](/adapters/memory) cannot calculate columns. Test such a view with SQLite and `:memory:`.

## Next steps

- [Totals per Group](/views/aggregation-views)
- [Fields Your Server Fills](/views/host-computed): for values that are not in the database

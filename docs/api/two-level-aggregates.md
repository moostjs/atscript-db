---
description: "Calculate totals over the results of another grouped query with $from."
---

# Totals of Totals

What does a customer spend on average? For this you need two steps: first the sum for each customer, then the average of these sums. With `$from` one query does both:

```ts
const [spending] = await orders.aggregate({
  filter: { status: { $ne: "new" } },
  controls: {
    $from: {
      $groupBy: ["customerId"],
      $select: [
        { $fn: "sum", $field: "total", $as: "spent" },
        { $fn: "count", $field: "*", $as: "orders" },
      ],
    },
    $select: [
      { $fn: "count", $field: "*", $as: "customers" },
      { $fn: "avg", $field: "spent", $as: "average" },
      { $fn: "count", $field: "*", $where: { orders: { $gt: 1 } }, $as: "returning" },
    ],
  },
});

spending; // { customers: 3, average: 59, returning: 1 }
```

`$from` is the **inner** query. It groups the orders and gives one row per customer: `customerId`, `spent` and `orders`. The **outer** query, next to `$from`, calculates with these rows as if they were a table.

A plain average, `{ $fn: "avg", $field: "total" }`, would be the average of an order and not of a customer.

## Group by a total

The outer query can group by a result of the inner one. So you see how many customers ordered once, twice, and so on:

```ts
await orders.aggregate({
  filter: { customerId: { $ne: null } },
  controls: {
    $from: {
      $groupBy: ["customerId"],
      $select: [{ $fn: "count", $field: "*", $as: "orders" }],
    },
    $groupBy: ["orders"],
    $select: ["orders", { $fn: "count", $field: "*", $as: "customers" }],
    $sort: { orders: 1 },
  },
});
// [{ orders: 1, customers: 1 }, { orders: 2, customers: 2 }]
```

It can also group by the [month](/api/calendar-buckets) of a timestamp, for example of the last order: give it a name inside with `{ $fn: "max", $field: "createdAt", $as: "lastOrder" }`, and use that name as `$field` of the period.

## What each part can do

| Part            | Controls                                                                                         | Reads                                                    |
| --------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| inner (`$from`) | `$groupBy` (required), `$select`, `$having`, `$rowOrder`, `$nulls`                               | the rows of the table that `filter` and `$search` choose |
| outer           | all [controls of a grouped query](/api/aggregate-reference#controls); `$groupBy` may be left out | the rows of the inner query                              |

- **`filter` belongs to the table**, so it works before the first step. To leave out results of the inner query, use `$having` inside `$from`, for example "only customers who spent more than 50".
- **The outer query knows only inner names**: the fields of the inner `$groupBy`, and every `$as` of the inner `$select`. Other fields of the table are refused.
- Both parts can use [conditions](/api/conditional-aggregates), [calculations](/api/aggregate-expressions), [`first` and `last`](/api/first-last) and [periods](/api/calendar-buckets).
- Without an outer `$groupBy` you get [one row](/api/aggregation#ungrouped), and every value but a count can be `null`.
- There are two levels, not more.
- [Dimensions and measures](/api/dimensions) are checked in the inner query.

::: warning Sums of `decimal` and `long`
The inner sum or average of a `decimal` or `long` is exact text. The outer query can take its `min`, `max`, `first` or `last`, but no sum, average or calculation. If you need the sum over everything, ask for it without `$from`.
:::

## Errors

All of these are `INVALID_QUERY`, a `400` over HTTP. `errors[0].code` says more, and `errors[0].path` starts with `$from.` when the mistake is in the inner query.

| Code of the entry             | When                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `AGG_NESTED_UNGROUPED`        | the inner query has no `$groupBy`, or an empty one                                                |
| `AGG_NESTED_CONTROL`          | a control that this part cannot have, such as `$limit` or `$sort` inside; or `$from` is no object |
| `AGG_NESTED_UNKNOWN_COLUMN`   | the outer query names something that the inner one does not give                                  |
| `AGG_NESTED_NOT_NUMERIC`      | the outer `sum`, `avg`, calculation or period reads a value that is no number                     |
| `AGG_NESTED_DUPLICATE_COLUMN` | two results with the same name                                                                    |
| `AGG_NESTED_DEPTH`            | a `$from` inside `$from`                                                                          |

- `$from` is refused in every other read, such as `findMany()` or `count()`.
- With a [custom adapter](/adapters/creating-adapters) that cannot do it, the error itself has the code `AGG_NESTED_NOT_SUPPORTED`.

## Next steps

- [Aggregate Reference](/api/aggregate-reference): types for your own functions
- [`$from` in a URL](/http/aggregates)

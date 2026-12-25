---
description: "Read fields of the first or last row of each group."
---

# First and Last Row of a Group

What was the last order of each customer, and what did it cost? `max` does not help here: it finds the latest date, but not the other fields of the same row. `first` and `last` do:

```ts
await orders.aggregate({
  filter: { customerId: { $ne: null } },
  controls: {
    $groupBy: ["customerId"],
    $select: [
      "customerId",
      { $fn: "last", $field: "id", $as: "orderId" },
      { $fn: "last", $field: "total", $as: "total" },
      { $fn: "first", $field: "createdAt", $as: "customerSince" },
    ],
    $rowOrder: { createdAt: 1 },
    $sort: { customerId: 1 },
  },
});
// [
//   { customerId: 1, orderId: 2, total: 64, customerSince: 1772442000000 },
//   { customerId: 2, orderId: 4, total: 40, customerSince: 1772733600000 },
//   { customerId: 3, orderId: 6, total: 49, customerSince: 1775029500000 },
// ]
```

`$rowOrder` sorts the rows inside each group. It has the form of `$sort`, and is required with `first` and `last`. `$sort` orders the results, as in every [grouped query](/api/aggregation).

- **All `last` values come from the same row**, and all `first` values too. So `orderId` and `total` belong together.
- **Rows with an equal value** are ordered by the primary key, upwards, so the answer is always the same. A view without `@meta.id` has no such key: there any of these rows can win.
- **An empty value is the smallest**, on every database. With `$rowOrder: { shippedAt: 1 }`, `first` finds an order that is not shipped. Leave such rows out with `filter: { shippedAt: { $ne: null } }`, or move them with [`$nulls`](/api/sort-and-page#nulls).
- **The value itself can be `null`.** `last` of `note` is the note of the last order, even if it has none. It does not look for an earlier one.

## What is possible

- The field has a single value: no list, no JSON value, no relation. An encrypted field answers `ENC_FIELD_AGG`, and in `$rowOrder` it answers `ENC_FIELD_SORT`.
- A `number` can be used in a [calculation](/api/aggregate-expressions).
- There is one `$rowOrder` for the query, and it needs at least one `first` or `last`.
- `first` and `last` take no [`$where`](/api/conditional-aggregates). Use `filter`.
- SQLite needs version 3.25, MySQL 8.0.

On a large table, an [index](/api/indexes) with the group first and the order next, here `customerId` and `createdAt`, saves the database from sorting.

::: tip The whole row of the parent
To get the customers together with their last order, [load the relation](/relations/loading#per-relation-controls) with `$sort` and `$limit: 1`.
:::

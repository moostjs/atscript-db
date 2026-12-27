---
description: "Count, sum and average rows per group with aggregate()."
---

# Totals per Group

`aggregate()` puts rows into groups and calculates over each group: how many orders have which status, and how much money they bring.

```ts
const totals = await orders.aggregate({
  filter: { total: { $gt: 5 } },
  controls: {
    $groupBy: ["status"],
    $select: [
      "status",
      { $fn: "count", $field: "*", $as: "orders" },
      { $fn: "sum", $field: "total", $as: "revenue" },
    ],
    $sort: { revenue: -1 },
  },
});
```

```json
[
  { "status": "shipped", "orders": 2, "revenue": 113 },
  { "status": "paid", "orders": 2, "revenue": 64 },
  { "status": "new", "orders": 2, "revenue": 34 }
]
```

- `filter` chooses the rows before they are grouped. It is a normal [filter](/api/filters).
- `$groupBy` names the fields that make a group. `$select` lists what each result has: fields of `$groupBy`, and totals.
- The result is typed: `totals[0].revenue` is a `number`.

The examples use the tables of [the shop](/api/queries#shop). The same query [in a URL](/http/aggregates) works over HTTP.

## The functions {#aggregate-functions}

| `$fn`           | `$field`                                                                          | Result                                                             |
| --------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `count`         | `"*"`                                                                             | number of rows                                                     |
| `count`         | a field                                                                           | number of rows that have a value there                             |
| `countDistinct` | a field, or a [list of fields](/api/conditional-aggregates#distinct-combinations) | number of different values                                         |
| `sum`, `avg`    | a `number`, `decimal` or `long`                                                   | sum, average                                                       |
| `min`, `max`    | a field                                                                           | smallest, largest value                                            |
| `first`, `last` | a field                                                                           | its value in the [first or last row](/api/first-last) of the group |

- Rows without a value are left out. If no value remains, `count` and `countDistinct` give `0`, and the others give `null`.
- Totals of a `decimal` or `long` are exact, and come as text. See [Exact Numbers](/api/exact-numbers).
- `countDistinct` compares text like the database: on MySQL and SQL Server, `A` and `a` count as one value unless you set another [collation](/api/collation). On PostgreSQL, SQLite and MongoDB they do so in a field with `@db.column.collate 'nocase'`. (On SQLite not together with [`$where`](/api/conditional-aggregates).)
- Without `$as`, the name is made of the function and the field: `sum_total`, and `count_star` for `"*"`.

## Sort and filter the groups

`$sort`, `$limit` and `$skip` work on the results. They take fields of `$groupBy` and names from `$as`. `$having` is a filter for the results:

```ts
await orders.aggregate({
  controls: {
    $groupBy: ["status"],
    $select: ["status", { $fn: "sum", $field: "total", $as: "revenue" }],
    $having: { revenue: { $gte: 50 } },
    $sort: { revenue: -1 },
    $limit: 10,
  },
});
// [{ status: "shipped", revenue: 113 }, { status: "paid", revenue: 64 }]
```

- Without `$sort` the groups come in no particular order. Results that are equal in `$sort` do so too, so add a second field where it matters.
- Here an empty value sorts as the smallest on every database. [`$nulls`](/api/sort-and-page#nulls) changes that.
- Put a condition on a field of the table into `filter`, not into `$having`. It is faster, and `$having` knows only the results.
- Compare a sum or average that is not a whole number with a range, not with an exact value: `0.1 + 0.2` is not exactly `0.3`.

To know how many groups there are, ask for `$count`. It counts what `$having` leaves:

```ts
await orders.aggregate({ controls: { $groupBy: ["status"], $count: true } });
// [{ count: 3 }]
```

## One result for all rows {#ungrouped}

An empty `$groupBy` makes one group of everything:

```ts
const [all] = await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $groupBy: [],
    $select: [
      { $fn: "sum", $field: "total", $as: "revenue" },
      { $fn: "count", $field: "*", $as: "orders" },
    ],
  },
});

all.orders; // 2
all.revenue ?? 0; // 64
```

You always get exactly one row. When no row matches, `orders` is `0` and `revenue` is `null`, so its type is `number | null`. With a group it is different: a group without rows does not exist, and the result is `[]`.

## Group by more

```ts
await customers.aggregate({
  controls: {
    $groupBy: ["address.country"],
    $select: ["address.country", { $fn: "count", $field: "*", $as: "customers" }],
    $sort: { "address.country": 1 },
  },
});
```

- With several fields you get one result per combination: `$groupBy: ["customerId", "status"]`.
- A nested field comes back nested: `{ address: { country: "DE" }, customers: 1 }`. Rows without a value make a group of their own. There `address` can be `null`, so read `row.address?.country`.
- `$groupBy` without `$select` gives the different combinations themselves.
- You can group by a day, week or month: [Group by Day, Week or Month](/api/calendar-buckets).
- You cannot group by a field of a related table, and `$with` is refused. Use a [view that joins](/views/joins) both tables.
- An [encrypted](/api/encryption) field, and a value that contains one, can be neither a group nor part of a total. On SQL databases the same is true for a list and a `@db.json` value.
- With `$search`, a [text search](/search/) chooses the rows before they are grouped.

## Calculate with totals {#arithmetic-expressions}

`price × quantity` in each row, or revenue divided by orders in each group: see [Calculate with Totals](/api/aggregate-expressions).

## Count only some rows {#conditional-aggregates}

Several counts with different conditions fit into one query: see [Count Only Some Rows](/api/conditional-aggregates).

## Query or view?

| You want                                                         | Use                                             |
| ---------------------------------------------------------------- | ----------------------------------------------- |
| totals over rows that the caller chooses                         | `aggregate()`                                   |
| totals under a fixed name, to filter, sort and page like a table | an [aggregation view](/views/aggregation-views) |

## Next steps

- [Totals of Totals](/api/two-level-aggregates): the average of what each customer spent
- [Dimensions, Measures and Units](/api/dimensions): decide in the model what may be grouped and summed
- [Aggregate Reference](/api/aggregate-reference): all controls, types and errors

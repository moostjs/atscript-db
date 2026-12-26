---
description: "Count or sum only the rows that fit a condition, and count distinct combinations."
---

# Count Only Some Rows

With `$where`, a total takes only the rows that fit a condition. So one query answers several questions, and you do not have to ask once per status:

```ts
const [report] = await orders.aggregate({
  controls: {
    $groupBy: [],
    $select: [
      { $fn: "count", $field: "*", $as: "orders" },
      { $fn: "count", $field: "*", $where: { status: "new" }, $as: "open" },
      { $fn: "sum", $field: "total", $where: { status: { $ne: "new" } }, $as: "revenue" },
      { $fn: "countDistinct", $field: "customerId", $where: { total: { $gte: 40 } }, $as: "big" },
    ],
  },
});

report; // { orders: 6, open: 2, revenue: 177, big: 3 }
```

`filter` still chooses the rows for the whole query, and `$where` chooses among them.

- **It is a normal [filter](/api/filters)**, with the same rules for [empty fields](/api/filters#not-equal). Only `$some`, `$none` and `$geoWithin` are not possible.
- **`$as` is required.** You can use the name in `$sort`, in `$having` and in [calculations](/api/aggregate-expressions), for example for a share: `parseArith("open / orders")`.
- **It works for every function except `first` and `last`**, also for a calculation in each row: `{ $fn: "sum", $expr, $where, $as }`.
- **When no row fits**, a count is `0` and everything else is `null`. So the type of `revenue` is `number | null`, also in a query with groups. Read it as `report.revenue ?? 0`.
- To count the rows where a boolean is true, write `$where: { paid: true }`. A boolean cannot be summed.

## Count combinations {#distinct-combinations}

`countDistinct` also takes a list of fields. It counts how many different combinations there are. Here: how many customers, and how many pairs of a customer and a status:

```ts
await orders.aggregate({
  controls: {
    $groupBy: [],
    $select: [
      { $fn: "countDistinct", $field: "customerId", $as: "customers" },
      { $fn: "countDistinct", $field: ["customerId", "status"], $as: "pairs" },
    ],
  },
});
// [{ customers: 3, pairs: 5 }]
```

- A row is not counted if **one** of the fields has no value: here the order of the guest.
- Only `countDistinct` takes a list. The fields must be different, and `"*"` is not possible.
- Without `$as` the name is `countDistinct_customerId_status`.
- PostgreSQL and MySQL compare text with the [collation](/api/collation) of the column, so on MySQL `A` and `a` are one value. SQL Server compares a combination with the collation of the database, also for a `'binary'` field, and numbers only to 16 digits ([limits](/adapters/mssql#limitations)). The other databases compare a combination exactly.

## Errors

| Code                                                      | When                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------- |
| `INVALID_QUERY`                                           | `$where` without `$as`, on `first` or `last`, or with a wrong filter |
| `ENC_FIELD_FILTER`                                        | the condition reads an [encrypted](/api/encryption) field            |
| `AGG_WHERE_NOT_SUPPORTED`, `AGG_FIELD_LIST_NOT_SUPPORTED` | a [custom adapter](/adapters/creating-adapters) cannot do it         |

## Next steps

- [Conditions in a URL](/http/aggregates)
- [Conditions in a view](/views/aggregations#conditional-aggregates). There a sum without a fitting row is `0`, and not `null`.

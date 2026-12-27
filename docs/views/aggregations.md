---
outline: deep
description: All @db.agg annotations of a view - count, countDistinct, sum, avg, min and max, their types, empty values, and the condition of a single total.
---

# Aggregate Annotations

These annotations make a field of a [view](/views/) a total. How to group, filter and join is in [Totals per Group](/views/aggregation-views).

| Annotation                       | Result                            | Type of the field           | Without any value |
| -------------------------------- | --------------------------------- | --------------------------- | ----------------- |
| `@db.agg.count`                  | number of rows                    | `number`                    | `0`               |
| `@db.agg.count 'note'`           | number of rows with a value there | `number`                    | `0`               |
| `@db.agg.countDistinct 'status'` | number of different values        | `number`                    | `0`               |
| `@db.agg.sum 'total'`            | sum                               | `number`, `decimal`, `long` | `null`            |
| `@db.agg.avg 'total'`            | average                           | `number`, `decimal`         | `null`            |
| `@db.agg.min 'total'`            | smallest value                    | the type of the source      | `null`            |
| `@db.agg.max 'createdAt'`        | largest value                     | the type of the source      | `null`            |

- **The first value is a field of the table in `@db.view.for`.** For a field of a [joined table](/views/aggregation-views#multi-table-aggregation-views), the type of the view field names the table: `@db.agg.sum 'price'` above `sold?: OrderItem.price`. An unknown field is a compile error, and so is `sum` or `avg` of a text.
- **Rows without a value are left out.** If a total can be `null`, make the field optional: a group in which nobody has a value, a table without rows, a left join without a partner.
- `min` and `max` work for numbers, texts and times. Write the type of the source, for example `Order.createdAt` or `number.timestamp`, so that a user interface shows a date.
- Totals of a `decimal` or `long` are exact and come as text; on SQLite a `decimal` has about 15 digits, and on SQL Server a total of a `decimal` has [at most 38 digits](/adapters/mssql#limitations). See [Exact Numbers](/api/exact-numbers). Declare the average of a `long` as `decimal`.
- `countDistinct` compares text as the database does: on MySQL and SQL Server, `A` and `a` are one value unless you choose another [collation](/api/collation). On PostgreSQL, SQLite and MongoDB they are one value in a field with `@db.column.collate 'nocase'`. (On SQLite not together with a condition.) MongoDB keeps the different values of a group in memory, at most 100 MB.
- A field with a total can also be used in [`@db.compute`](/views/computed-columns) and [`@db.view.having`](/views/aggregation-views#filter-and-having).

## Only some rows {#conditional-aggregates}

The second value is a [condition](/api/query-expressions). This total then takes only the rows that fit. The other totals and the group itself see all rows:

```atscript
@db.agg.count '*', `status = 'new'`
open: number

@db.agg.sum 'total', `status != 'new'`
revenue: number

@db.agg.avg 'total', `status = 'shipped'`
averageShipped?: number
```

| Total with a condition   | When no row fits | The field            |
| ------------------------ | ---------------- | -------------------- |
| `count`, `countDistinct` | `0`              | may be required      |
| `sum`                    | `0`              | may be required      |
| `avg`, `min`, `max`      | `null`           | **must** be optional |

- To count rows with a condition, write the `'*'`. Only `count` accepts it.
- The condition can use the table of `@db.view.for` and all joined tables. A name without a table is a field of the first one.
- `matches` is not possible.

In [`aggregate()`](/api/conditional-aggregates) a sum with a condition is `null` when no row fits, not `0`.

## Currencies and units

A view adds up what you tell it to, also dollars and euros. Put the field with the currency into the group. `aggregate()` checks this for you when the model says [which currency a number has](/api/dimensions).

## Next steps

- [Totals per Group](/views/aggregation-views)
- [Computed Columns](/views/computed-columns)

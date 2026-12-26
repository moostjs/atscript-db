# aggregation (`table.aggregate()`, `$groupBy`)

A method of its own on tables and views. HTTP: `GET /query?$groupBy=…` ([http-query-syntax.md](http-query-syntax.md)). Fixed totals to page and sort like a table → an aggregate view ([tables-and-views.md](tables-and-views.md#aggregate-views)). Hours, days, weeks → [calendar-buckets.md](calendar-buckets.md).

```ts
import { parseArith } from "@atscript/db"; // not from @uniqu/core

const rows = await orders.aggregate({
  filter: { createdAt: { $gte: from } }, // rows, before grouping
  controls: {
    $groupBy: ["category"],
    $select: [
      "category",
      { $fn: "count", $field: "*", $as: "orders" },
      { $fn: "sum", $field: "amount", $as: "revenue" },
      { $fn: "countDistinct", $field: "customerId", $as: "buyers" },
      { $fn: "count", $field: "*", $where: { status: "open" }, $as: "open" }, // only some rows
      { $fn: "sum", $expr: parseArith("price * qty"), $as: "gross" }, // in each row: fields
      { $expr: parseArith("revenue / orders"), $as: "mean" }, // per group: names of other entries
    ],
    $having: { revenue: { $gt: 100 } }, // names of results only
    $sort: { revenue: -1 },
  },
});
```

| Control                      |                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `$groupBy`                   | fields and bucket names. `[]` = one group of all rows (required in TypeScript) |
| `$select`                    | without it: the `$groupBy` fields (distinct combinations)                      |
| `$having`, `$sort`, `$nulls` | names of results only. No implicit order; empty counts as smallest             |
| `$skip`, `$limit`            | over groups                                                                    |
| `$count: true`               | `[{ count: n }]` = number of results after `$having` (with `$groupBy: []` = 1) |
| `$rowOrder`                  | order inside a group, required with `first` / `last`, refused without          |
| `$search`, `$index`          | text search before grouping, every match counts                                |
| `$from`                      | inner grouped query                                                            |

Everything else (`$with` too) → `Unknown aggregate control`.

## Rules

| #   | Rule                                                                                                                                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `$fn`: `count`, `countDistinct`, `sum`, `avg`, `min`, `max`, `first`, `last`. `*` only with `count`. `sum` / `avg` over `number`, `decimal`, `long` only (no boolean: use `$where`).                                                                                    |
| 2   | Empty values are left out: none left → counts 0, everything else `null`. Ungrouped: always one row; grouped over no rows: `[]`.                                                                                                                                         |
| 3   | Name without `$as`: `sum_total`, `count_star`, `countDistinct_a_b`. Names are unique and not a grouped / selected field (`AGG_ALIAS_COLLISION`); names of expressions and buckets no field name at all; `_id` and `__as_…` reserved.                                    |
| 4   | Rows without a value form ONE `null` group. A nested field comes back nested (`{ address: { country } }`), and `address` may be `null`: read `row.address?.country`.                                                                                                    |
| 5   | `sum` / `avg` of `decimal` / `long` are exact TEXT (SQLite: 15 digits; long overflow refused there). Compare by value (`compareExact`), not as text. **On SQLite match a decimal sum in `$having` with a range, never `=`.** Averages and fractions everywhere: ranges. |
| 6   | Not over encrypted fields (`ENC_FIELD_AGG`), relations, and on SQL lists / `@db.json`. Fields of a related table → a view with a join.                                                                                                                                  |
| 7   | `countDistinct` compares like the database (MySQL: `A` = `a`). A list of fields counts combinations; a row with one empty field is not counted.                                                                                                                         |
| 8   | **Marks**: as soon as one field has `@db.column.dimension` / `.measure`, grouping takes only dimensions and calculating only measures (`countDistinct`, `first`, `last`, `$rowOrder` both; `count(*)` always). Filters are free.                                        |
| 9   | A total over a `@db.amount.currency.ref` / `@db.unit.ref` field needs that field in `$groupBy`.                                                                                                                                                                         |
| 10  | `$where` = any filter without `$some` / `$none` / `$geoWithin`; needs `$as`; not on `first` / `last` or `{ $expr, $as }`. No match: count 0, else `null` (in a VIEW a conditional sum is 0).                                                                            |
| 11  | `first` / `last` read one row per group in `$rowOrder` (primary key breaks ties, empty = smallest): all `last` values are of the same row and may be `null`. Scalar fields only.                                                                                        |

## Calculations

`+ - * /`, unary `-`, parentheses, numbers, `coalesce(a, b)`. `parseArith(text)` throws `SyntaxError` for a wrong text; the names are checked when the query runs. As an object each operator takes exactly two values: `{ $op: "*", $args: ["price", "qty"] }`. Long sums from a list: `arithAdd(...)` / `arithMul(...)` from `@uniqu/core` (max 16 deep).

- `$as` required. No aggregate inside an expression: name it first, then combine.
- Only `number` operands (no `decimal`, `long`, timestamps). Floating point: `7 / 2` = 3.5. `null` → `null`, `/ 0` → `null`. Overflow: 400 on PostgreSQL / MySQL, `Infinity` elsewhere.
- At most 64 parts and 16 levels per expression.
- Not in `findMany()`: a value per row is a `@db.compute` field of a view.

## Totals of totals: `$from`

```ts
await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $from: { $groupBy: ["customerId"], $select: [{ $fn: "sum", $field: "total", $as: "spent" }] },
    $select: [{ $fn: "avg", $field: "spent", $as: "avgSpent" }], // outer $groupBy may name inner columns
  },
});
```

- Inner: `$groupBy` (not empty), `$select`, `$having`, `$rowOrder`, `$nulls`. `filter` / `$search` stand outside and choose table rows.
- The outer part knows only inner fields and names (`AGG_NESTED_UNKNOWN_COLUMN`); it may bucket an inner timestamp (`max` of one). Two levels, no more.
- An inner `sum` / `avg` of a `decimal` / `long` is text: outside only `min` / `max` / `first` / `last` (`AGG_NESTED_NOT_NUMERIC`).
- Not in `findMany`, `count`, `/pages`, `$with`, query targets.

## Types

Write the query INLINE: fields, names and rows are checked. Built at run time: `table.aggregate(q as never)`. Every total but the counts is `| null` when `$groupBy` is empty, with `$where`, or over an optional field: `row.revenue ?? 0`. Calculations `number | null`; `avg` of `decimal` / `long` `DecimalText`. For own wrappers: `AggregateCheck`, `AggregateControlsCheck`, `AggregateRows`, `DbAggregateControls`, `AggregateQuery`, `NestedAggregateQuery` from `@atscript/db`; `resolveAlias(entry)` from `@atscript/db/agg`.

Codes of custom adapters without a capability: `AGG_FN_`, `AGG_EXPR_`, `AGG_WHERE_`, `AGG_FIELD_LIST_`, `AGG_SEARCH_`, `AGG_NESTED_NOT_SUPPORTED`. `/meta`: `aggregateFns`, `aggregateExpressions`, `conditionalAggregates`, `distinctFieldLists`, `nestedAggregates`, `aggregateSearch: false` (only when `$search` and totals do not work in one request; missing = they do), `fields[p].numeric` / `.groupable` (a list of distinct values: `$groupBy=f&$select=f`).

Docs: https://db.atscript.dev/api/aggregate-reference , https://db.atscript.dev/api/two-level-aggregates

---
description: "All controls, entries, result types and errors of aggregate()."
---

# Aggregate Reference

All parts of `table.aggregate({ filter, controls })`. How to use it is in [Totals per Group](/api/aggregation).

## Controls {#controls}

| Control             | Value                              | Meaning                                                                                                      |
| ------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `$groupBy`          | list of fields and of period names | what makes a group. `[]` is one group of all rows. Required in TypeScript; without it, JavaScript takes `[]` |
| `$select`           | list of [entries](#entries)        | what each result has. Without it: the fields of `$groupBy`                                                   |
| `$having`           | filter                             | which results stay. Keys are result names only                                                               |
| `$sort`             | `{ name: 1 \| -1 }`                | order of the results. Keys are result names only                                                             |
| `$nulls`            | `{ name: "first" \| "last" }`      | where [empty values](/api/sort-and-page#nulls) go, in `$sort` and `$rowOrder`                                |
| `$skip`, `$limit`   | whole number from 0                | part of the results                                                                                          |
| `$count`            | `true`                             | gives `[{ count }]`: the number of results after `$having`                                                   |
| `$rowOrder`         | `{ field: 1 \| -1 }`               | order inside a group, for [`first` and `last`](/api/first-last)                                              |
| `$search`, `$index` | text, name of an index             | a [text search](/search/) that chooses rows before they are grouped                                          |
| `$from`             | grouped query                      | the inner query of [totals of totals](/api/two-level-aggregates)                                             |

Any other control is refused, also `$with`.

## Entries of `$select` {#entries}

| Entry                                          | Gives                                                                                                       | `$as`                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `"status"`                                     | a field, which must also be in `$groupBy`                                                                   |                                  |
| `{ $fn, $field, $as?, $where? }`               | a [total](/api/aggregation#aggregate-functions)                                                             | optional; required with `$where` |
| `{ $fn, $expr, $as, $where? }`                 | the total of a [calculation](/api/aggregate-expressions) in each row; `$fn` is `sum`, `avg`, `min` or `max` | required                         |
| `{ $expr, $as }`                               | a calculation with other results                                                                            | required                         |
| `{ $bucket, $field, $tz?, $weekStart?, $as? }` | a [calendar period](/api/calendar-buckets), which must also be in `$groupBy`                                | optional                         |

## Names

- Without `$as` a total is called `{function}_{field}`: `sum_total`. For `"*"` it is `count_star`, for a list of fields `countDistinct_customerId_status`, and for a period `week_createdAt`.
- The field is the name in the model. A nested field keeps its dot, and the result has one flat key: `row["min_address.city"]`.
- `resolveAlias(entry)` of `@atscript/db/agg` gives this name.
- Every name may be used once, and not for a field that the query groups by or selects.
- Names of calculations and periods are stricter: only letters, digits and `_`, no digit at the start, and no name of any field of the table.
- `_id` and names that begin with `__as_` are reserved.

## Types of the results {#types}

| Result                         | Type                                            |
| ------------------------------ | ----------------------------------------------- |
| a field of `$groupBy`          | the type of the field; nested fields are nested |
| `count`, `countDistinct`       | `number`                                        |
| `sum`, `avg` of a `number`     | `number`                                        |
| `sum` of a `decimal` or `long` | the type of the field: text                     |
| `avg` of a `decimal` or `long` | `DecimalText`, a string                         |
| `min`, `max`, `first`, `last`  | the type of the field                           |
| a calculation                  | `number \| null`                                |
| a period                       | `string`                                        |

A total can also be `null` when the field is optional, when `$groupBy` is empty, and when the entry has a `$where`. This does not hold for `count` and `countDistinct`. A period is `string | null` when the field is optional.

`$having` compares a result by its kind. For a number you can also give text (`"50"`). A `decimal` or `long` is compared by value with all digits. `$regex` works on text, and on `min`, `max`, `first` and `last` of a whole-number field.

### Queries made at run time

TypeScript checks a query that stands in the call. A query that your program builds cannot be checked, so pass it with a cast. Its rows are `Record<string, unknown>`:

```ts
import type { AggregateQuery } from "@atscript/db";

function report(field: string): AggregateQuery {
  return {
    filter: {},
    controls: { $groupBy: [field], $select: [field, { $fn: "count", $field: "*", $as: "n" }] },
  };
}

const rows = await orders.aggregate(report("status") as never);
rows.length; // 3
```

A table without a type, `AtscriptDbTable`, accepts any query, and its rows are `Record<string, any>`.

### Exported types

All come from `@atscript/db`.

| Type                                                                                                                       | For                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `AggregateQuery`, `AggregateControls`                                                                                      | a grouped query, and its controls                                                   |
| `NestedAggregateQuery`, `NestedAggregateControls`, `AggregateStage`                                                        | a query with `$from`, its controls, and the inner query                             |
| `AggregateExpr`, `AggregateFn`, `ArithExpr`                                                                                | an entry with `$fn`, the functions, a calculation                                   |
| `BucketExpr`, `BucketUnit`, `WeekStart`, `CalendarBucketLabel`                                                             | a calendar period and its parts                                                     |
| `AggregateRows<T, Q>`, `AggregateCheck<T, Q>`, `AggregateControlsCheck<T, C>`, `AggregateOwn<O>`, `DbAggregateControls<T>` | your own typed function around `aggregate()`: the rows, and the checks of the query |
| `NestedAggregateResult`, `StageRow`, `ValidNested`                                                                         | the same for a query with `$from`                                                   |

## Errors {#errors}

A wrong query throws a `DbError` before it reaches the database. Over HTTP it is a `400`. The code is `INVALID_QUERY`, if nothing else is said:

| Mistake                                                 | Message                                                                             |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| a field in `$select` that is not in `$groupBy`          | `Plain field "x" in $select must also appear in $groupBy`                           |
| `$having` or `$sort` with an unknown name               | `$having key "x" must be an aggregate alias or a $groupBy field`                    |
| `sum` or `avg` of a field that is no number             | `Field "x" is not numeric — sum needs a number, decimal or long field`              |
| `"*"` with another function than `count`                | `Aggregate "sum" needs a field — only count accepts *`                              |
| an unknown function                                     | `Unknown aggregate function "x" — use sum, count, …`                                |
| an unknown control                                      | `Unknown aggregate control "$x"`                                                    |
| a wrong entry                                           | `Unsupported $select entry at index 1`, `Unsupported $groupBy entry at index 1 — …` |
| `$where` with `first` or `last`                         | `first() takes no $where ("x") — narrow the rows with the query filter`             |
| `$rowOrder` without `first` or `last`                   | `$rowOrder orders rows for first()/last() only`                                     |
| a field of another table, or inside a JSON value on SQL | see [Filter Values](/api/filter-values#refused-filters)                             |

When two names are the same, the entry in `errors` has the code `AGG_ALIAS_COLLISION`. The codes of queries with `$from` are in [Totals of Totals](/api/two-level-aggregates#errors), and those of periods in [Calendar Bucket Rules](/api/bucket-reference#errors).

| Code of the error  | When                                                              |
| ------------------ | ----------------------------------------------------------------- |
| `ENC_FIELD_AGG`    | an [encrypted](/api/encryption) field in `$groupBy` or in a total |
| `ENC_FIELD_FILTER` | an encrypted field in `filter` or `$where`                        |
| `ENC_FIELD_SORT`   | an encrypted field in `$rowOrder`                                 |

These come only from a [custom adapter](/adapters/creating/aggregates#aggregate-functions) that cannot do something. The adapters of Atscript DB can do all of it:

| Code of the error              | Missing                               |
| ------------------------------ | ------------------------------------- |
| `AGG_FN_NOT_SUPPORTED`         | the function                          |
| `AGG_EXPR_NOT_SUPPORTED`       | calculations                          |
| `AGG_WHERE_NOT_SUPPORTED`      | `$where`                              |
| `AGG_FIELD_LIST_NOT_SUPPORTED` | `countDistinct` with a list of fields |
| `AGG_SEARCH_NOT_SUPPORTED`     | totals of the rows found by `$search` |
| `AGG_NESTED_NOT_SUPPORTED`     | `$from`                               |
| `BUCKET_NOT_SUPPORTED`         | calendar periods                      |

[`/meta`](/http/meta) tells a client what the server supports.

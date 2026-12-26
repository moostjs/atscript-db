---
description: "Let your adapter answer grouped queries: with the shared SQL builders or your own code, functions, calculations, calendar periods, and totals of totals."
---

# Aggregates

`orders.aggregate()` returns [totals per group](/api/aggregation), such as the revenue of each customer. Your adapter answers it with one method, `aggregate(query)`. Without it, the call fails with `NOT_SUPPORTED`.

The table checks the query first. What you do not list with the methods on this page is refused before it reaches you.

## With SQL {#sql}

The [builders](./sql-adapter) write the whole statement:

```ts
  override async aggregate({ filter, controls }: DbQuery) {
    const where = sql.buildWhere(dialect, filter);
    const build = controls.$count ? sql.buildAggregateCount : sql.buildAggregateSelect;
    return this.all(build(dialect, this.table, where, controls));
  }

  override aggregateFns() {
    return ALL_AGGREGATE_FNS;
  }
  override supportsAggregateExpressions() {
    return true;
  }
  override supportsConditionalAggregates() {
    return true;
  }
  override supportsDistinctFieldLists() {
    return true;
  }
  override supportsNestedAggregates() {
    return true;
  }
```

They need three members in the dialect. This is for SQLite:

```ts
  castDouble: (expr) => `CAST(${expr} AS REAL)`,
  conditionalAggregate: "filter", // SUM(x) FILTER (WHERE …), or "case" for CASE WHEN
  countDistinctColumns: (columns) => {
    const filled = columns.map((column) => `${column} IS NOT NULL`).join(" AND ");
    return `COUNT(DISTINCT CASE WHEN ${filled} THEN json_array(${columns.join(", ")}) END)`;
  },
```

```ts
await orders.aggregate({
  controls: {
    $groupBy: ["customerId"],
    $select: ["customerId", { $fn: "sum", $field: "total", $as: "revenue" }],
    $having: { revenue: { $gte: 50 } },
  },
});
```

```sql
SELECT "customerId", SUM("total") AS "revenue" FROM "orders" WHERE 1=1
GROUP BY "customerId" HAVING SUM("total") >= ?
```

If your database returns wrong types for a sum, or has no `MIN` for booleans, see the [members for aggregates](./sql-dialect#aggregates).

## What you allow {#aggregate-functions}

| Method                            | Allows                                                               | Default                             | Otherwise                      |
| --------------------------------- | -------------------------------------------------------------------- | ----------------------------------- | ------------------------------ |
| `aggregateFns()`                  | the functions in the set                                             | `sum`, `count`, `avg`, `min`, `max` | `AGG_FN_NOT_SUPPORTED`         |
| `supportsAggregateExpressions()`  | [calculations](/api/aggregate-expressions), `$expr`                  | `false`                             | `AGG_EXPR_NOT_SUPPORTED`       |
| `supportsConditionalAggregates()` | [conditions](/api/conditional-aggregates), `$where`                  | `false`                             | `AGG_WHERE_NOT_SUPPORTED`      |
| `supportsDistinctFieldLists()`    | `countDistinct` over several fields                                  | `false`                             | `AGG_FIELD_LIST_NOT_SUPPORTED` |
| `supportsAggregateSearch()`       | a [text search](./search#text) in the same query: `controls.$search` | `true`                              | `AGG_SEARCH_NOT_SUPPORTED`     |
| `supportsNestedAggregates()`      | [totals of totals](/api/two-level-aggregates), `$from`               | `false`                             | `AGG_NESTED_NOT_SUPPORTED`     |
| `calendarBucketUnits()`           | the [calendar periods](#calendar-buckets) in the set                 | none                                | `BUCKET_NOT_SUPPORTED`         |

`ALL_AGGREGATE_FNS` also has `countDistinct`, `first` and `last`. **Return it only if you can do all of them.** The set is also valid for [views](./views): a view with another function is refused by schema sync.

## Without SQL {#own-code}

`query.controls` tells what to compute, with the names of the columns. `$groupBy`, `$having`, `$sort`, `$skip`, `$limit` and `$count` are as [the user wrote them](/api/aggregate-reference#controls). `$select` is an object with the entries in groups:

| `$select.`   | Content                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `asArray`    | the plain fields                                                              |
| `aggregates` | `{ $fn, $field, $as?, $where? }`. `$field` is `"*"` for the count of all rows |
| `sources`    | a `Map` from a column to its `field` object, if you must know the type        |

The other parts come only with the features [below](#more-parts). A complete example with three functions, for rows in memory:

```ts
// src/totals.ts
import type { DbQuery } from "@atscript/db";
import { resolveAlias } from "@atscript/db/agg";

type Row = Record<string, unknown>;

export function totals(rows: Row[], { controls }: DbQuery): Row[] {
  const keys = (controls.$groupBy ?? []) as string[];
  const groups = new Map<string, Row[]>(keys.length ? [] : [["[]", []]]);
  for (const row of rows) {
    const id = JSON.stringify(keys.map((key) => row[key] ?? null));
    groups.set(id, [...(groups.get(id) ?? []), row]);
  }
  return [...groups.values()].map((group) => {
    const result: Row = Object.fromEntries(keys.map((key) => [key, group[0][key] ?? null]));
    for (const entry of controls.$select?.aggregates ?? []) {
      const field = entry.$field as string;
      const values = group.map((row) => (field === "*" ? 1 : row[field])).filter((v) => v != null);
      const sum = values.reduce<number>((total, value) => total + Number(value), 0);
      const results: Row = {
        count: values.length,
        sum: values.length ? sum : null,
        avg: values.length ? sum / values.length : null,
      };
      result[resolveAlias(entry)] = results[entry.$fn];
    }
    return result;
  });
}
```

Apply the filter before, and `$having`, `$sort` and `$skip` after it. The rules:

- **`null` and a missing value** are one group.
- **Functions skip empty values.** `count` of a field counts the values, and `"*"` counts the rows. `sum`, `avg`, `min` and `max` of nothing are `null`, and `count` is 0.
- **An empty `$groupBy` is one group**, also if there are no rows.
- **`countDistinct`** counts different values without the empty ones.
- **Name each result with `resolveAlias(entry)`.** Without `$as`, it is `sum_total`, for example.
- **`$count: true` returns `[{ count }]`**, the number of groups after `$having`.
- **`$search`** can come too: `resolveAggregateSearch(controls)` returns `{ text, indexName }` or `undefined`. Search first and group then, without a limit for the rows found.

## More parts of `$select` {#more-parts}

### Calculations, `first` and `last` {#aggregate-expressions}

| `$select.`        | Content                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `exprAggregates`  | `{ fn, alias, expr, names, where? }`: a total of a calculation in each row                                         |
| `exprs`           | `{ alias, expr, names }`: a calculation with results. Go through them in this order, as one can use another        |
| `firstLast`       | `{ fn, column, alias }`: the value of the first or last row of the group                                           |
| `rowOrder`        | `{ column, desc, nulls? }[]`: the order for them. It ends with the primary key, and an empty value is the smallest |
| `computedAliases` | the names of all results, in the order of the query                                                                |

`evaluateExpr(expr, (name) => value)` from `@atscript/db` calculates an `expr`. If you do it yourself: numbers are floating-point numbers, an empty value makes the result `null`, and so does a division by zero.

### Conditions {#nested-aggregates}

`$where`, or `where` in `exprAggregates`, is a filter like `query.filter`, for this total only. Use the same code for both, so that empty values are treated alike. A condition that is never true, such as `$in: []`, gives 0 or `null`. Do not drop it.

For `countDistinct`, `$field` can be a list. Count the different combinations, without rows where one value is empty.

### Totals of totals {#two-level}

`controls.$from` has the controls of the inner query. Run it first, with `query.filter` and `$search`. Its results are the rows for the outer query, which names them by their column or by `$as`.

## Calendar periods {#calendar-buckets}

A query can group by the [day, week or month](/api/calendar-buckets) of a time, in a time zone. In SQL, it takes one more member of the dialect, which returns the label. SQLite has no time zones, so this adapter adds a function to the database:

```ts
  calendarBucket: (column, { unit, tz, weekStart }) =>
    `shop_period(${column}, '${unit}', ${sqlTimeZoneLiteral(tz)}, '${weekStart}')`,
```

```ts
import { bucketer, type BucketUnit, type WeekStart } from "@uniqu/core";

driver.function("shop_period", { deterministic: true }, (ms, unit, tz, weekStart) =>
  bucketer(unit as BucketUnit, tz as string, weekStart as WeekStart)(ms as number | null),
);
```

Then list the units: `calendarBucketUnits() { return ALL_BUCKET_UNITS; }`.

- **The label is the first day of the period**, `2026-03-01`. For `hour` it is the hour on the clock of that zone, `2026-03-01T14:00`. Do not cut the time in UTC: some zones differ from it by half an hour.
- **It is `null`** for an empty value, and for a time before `BUCKET_MIN_INSTANT` or from `BUCKET_MAX_INSTANT` on, two constants of `@uniqu/core`.
- **No parameters in this SQL.** The expression appears several times in the statement, and PostgreSQL must see that they are equal. `sqlTimeZoneLiteral` checks and quotes the zone.
- **Return `ALL_BUCKET_UNITS` only if you can do all units**, `hour` too. Throw for a unit that you do not know.
- **If the database does not know the zone**, throw `bucketTimeZoneUnavailable(message)`. Never fall back to UTC.

Without SQL, the periods are in `$select.buckets`: `{ alias, field, unit, tz, weekStart, fd }`. If a name in `$groupBy`, `$sort` or `$having` is such an `alias`, `$select.bucketByAlias(name)` returns it.

For your own tools, `bucketSourceVerdict(field, table.getMetadata(), adapter)` tells whether a field can be grouped by a period: `{ ok: true }`, or `{ ok: false, code, reason }`.

## Next steps

- [Aggregate Reference](/api/aggregate-reference), as the user sees it
- [Views](./views)
- [`SqlDialect` Reference](./sql-dialect)

---
outline: deep
description: Count, sum and group rows in the URL of a read request - functions, conditions, calculations, calendar periods and totals of totals.
---

# Totals in the URL

`/query` can also group rows and calculate, instead of returning them. How many orders are there per status, and what are they worth?

```http
GET /orders/query?$groupBy=status&$select=status,count(*):orders,sum(total):revenue&$sort=-revenue
```

```json
[
  { "status": "shipped", "orders": 2, "revenue": 113 },
  { "status": "paid", "orders": 2, "revenue": 64 },
  { "status": "new", "orders": 2, "revenue": 34 }
]
```

- `$groupBy` names the fields that make a group.
- `$select` names these fields again, and the totals. The part after `:` is the name in the answer.
- A filter, for example `customerId=1`, chooses the rows before they are grouped.

This page is about the URL. What the functions mean is in [Totals per Group](/api/aggregation), and the examples use [its orders](/api/queries#shop).

::: tip With curl
Put the URL in double quotes, write `\$` for `$` and `%20` for a space, and add `-g` when the filter has `{ }`.
:::

## What `$select` can have {#computed-entries}

| Entry                              | Gives                                                                                     | Name without `:name`              |
| ---------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------- |
| `status`                           | a field. It must be in `$groupBy`                                                         | `status`                          |
| `count(*)`                         | the number of rows                                                                        | `count_star`                      |
| `count(note)`                      | the rows where the field has a value                                                      | `count_note`                      |
| `sum(total)`, `avg(total)`         | sum and average of numbers                                                                | `sum_total`                       |
| `min(total)`, `max(total)`         | the smallest and largest value, also of texts                                             | `min_total`                       |
| `countDistinct(customerId)`        | the number of different values                                                            | `countDistinct_customerId`        |
| `countDistinct(customerId,status)` | the number of different [combinations](/api/conditional-aggregates#distinct-combinations) | `countDistinct_customerId_status` |
| `first(total)`, `last(total)`      | a value of the [first or last row](#first-last) of the group                              | `first_total`                     |
| `count(*\|status=new):open`        | only rows [that match](#conditional)                                                      | required                          |
| `sum(quantity*price):revenue`      | a [calculation](#aggregate-expressions) in each row                                       | required                          |
| `expr(revenue/orders):mean`        | a [calculation](#aggregate-expressions) with other totals                                 | required                          |
| `bucket(createdAt,week):week`      | a [calendar period](#calendar-buckets). It must be in `$groupBy`                          | `week_createdAt`                  |

`/meta` says what the database can do: `aggregateFns`, `aggregateExpressions`, `conditionalAggregates`, `distinctFieldLists`, `bucketUnits`, `nestedAggregates`. `aggregateSearch: false` says that it cannot total the rows found by `$search`.

## Without `$groupBy` {#ungrouped}

Totals alone give one row over everything:

```http
GET /orders/query?$select=count(*):orders,sum(total):revenue,avg(total):average
```

```json
[{ "orders": 6, "revenue": 211, "average": 35.166666666666664 }]
```

It is a list with one row, even if no order matches. Then counts are `0`, and the others `null`.

## Choose and sort the groups

```http
GET /orders/query?$groupBy=status&$select=status,sum(total):revenue&$having=revenue>50&$sort=-revenue
```

- `$having` is a filter on the results. It takes the names of the answer and the fields in `$groupBy`, nothing else. The same goes for `$sort`.
- `$skip` and `$limit` work on the groups. There is no default limit.
- With `$count` the answer is the number of groups that are left: `[{ "count": 2 }]`.

## Count only some rows {#conditional}

After a `|` stands a [filter](./query-syntax#filter) for this total only. The name is required:

```http
GET /orders/query?$select=count(*):orders,count(*|status=new):open,sum(total|status!=new&total>=40):large
```

```json
[{ "orders": 6, "open": 2, "large": 153 }]
```

`$some` and `$none` are not possible here. See [Count Only Some Rows](/api/conditional-aggregates).

## Calculate {#aggregate-expressions}

```http
GET /order_items/query?$groupBy=orderId&$select=orderId,sum(quantity*price):revenue
GET /orders/query?$groupBy=status&$select=status,count(*):n,sum(total):sum,expr(sum/n):average
```

- `sum(…)`, `avg(…)`, `min(…)` and `max(…)` calculate in each row, with its fields. `expr(…)` calculates afterwards, with the names of other totals.
- You can use `+ - * /`, parentheses, numbers, and `coalesce(a,b)` for "the first that has a value".
- **Write a plus as `%2B`.** Some proxies turn `+` into a space, and then the request is a `400`.
- Only `number` fields can be used, no `decimal`. All rules are in [Calculate with Totals](/api/aggregate-expressions).

## First and last row {#first-last}

`$rowOrder` sorts the rows inside a group. It is written like [`$sort`](./query-syntax#sort):

```http
GET /orders/query?$groupBy=customerId&$select=customerId,last(status):now,last(total):total&$rowOrder=createdAt
```

"The newest order of each customer." See [First and Last Row of a Group](/api/first-last).

## Calendar periods {#calendar-buckets}

`bucket(field,unit,zone,weekStart)` turns a timestamp into a period:

```http
GET /orders/query?$groupBy=week&$select=bucket(createdAt,week,'Europe/Berlin'):week,count(*):orders&$sort=week
```

```json
[
  { "week": "2026-03-02", "orders": 3 },
  { "week": "2026-03-09", "orders": 2 },
  { "week": "2026-03-30", "orders": 1 }
]
```

| Part        | Values                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `field`     | a timestamp. For a nested one, such as `stats.seenAt`, the name after `:` is required                    |
| `unit`      | `hour`, `day`, `week`, `month`, `quarter`, `year`                                                        |
| `zone`      | a time zone in single quotes; `UTC` without it. Leave it empty to skip it: `bucket(createdAt,week,,sun)` |
| `weekStart` | `mon` to `sun`, only for `week`; `mon` without it                                                        |

The period is the date of its first day; an hour is like `2026-03-29T14:00`. Compare it as a text in quotes: `$having=week>='2026-03-09'`. How to fill the gaps of a chart is in [Group by Day, Week or Month](/api/calendar-buckets#filling-gaps).

## Totals of totals {#from}

What does a customer spend on average? First add up per customer, then take the average. The inner query stands in `$from`:

```http
GET /orders/query?status!=new&$from=($groupBy=customerId&$select=sum(total):spent)&$select=count(*):customers,avg(spent):average
```

```json
[{ "customers": 3, "average": 59 }]
```

- The parentheses take `$groupBy` (required), `$select`, `$having` and `$rowOrder`, separated by `&`.
- The filter stands outside, and chooses the rows for the inner query.
- The outer query sees only the names of the inner one. See [Totals of Totals](/api/two-level-aggregates).

## Empty values and nested fields

- Rows without a value form a group of their own, with `null`.
- A nested field stays nested: `$groupBy=address.country` gives `{ "address": { "country": "DE" }, … }`.

## Errors {#errors}

A mistake is a `400`, mostly with `INVALID_QUERY`:

| Request                                         | Message                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| a field in `$select` that is not in `$groupBy`  | `Plain field "total" in $select must also appear in $groupBy`               |
| `$having` or `$sort` with another name          | `$having key "total" must be an aggregate alias or a $groupBy field`        |
| `sum(status)`                                   | `Field "status" is not numeric — sum needs a number, decimal or long field` |
| an entry with a wrong form, or without its name | `Malformed query string: Malformed $select item "…"`                        |
| together with `$with`                           | `Cannot combine $with and $groupBy in the same query`                       |
| another parameter, such as `$page`              | `Unknown aggregate control "$page"`                                         |
| on `/pages`                                     | `Aggregate queries are only valid on /query`                                |
| a filter inside `$from`                         | `Filter terms are not allowed inside $from …`                               |

A [hidden field](./field-access) is an unknown field in totals too. How to limit totals is in [Permissions](./permissions#aggregates).

## Next steps

- [Totals per Group](/api/aggregation), and the pages after it
- [Aggregate Reference](/api/aggregate-reference): all rules and errors
- [HTTP Client](./client): totals with checked types

---
outline: deep
---

# Grouped Queries

<!--@include: ../_experimental-warning.md-->

`table.aggregate()` groups rows and computes counts, distinct counts, sums, averages, minimums, maximums, [arithmetic over them](#arithmetic-expressions), [conditional aggregates](#conditional-aggregates) and [representative-row values](#representative-row-first-last) at query time — the ad-hoc counterpart of [aggregation views](/views/aggregation-views), whose shape is fixed in the schema.

```typescript
const revenue = await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $groupBy: ["region"],
    $select: [
      "region",
      { $fn: "sum", $field: "amount", $as: "total" },
      { $fn: "count", $field: "*", $as: "orders" },
    ],
    $sort: { total: -1 },
  },
});
// [{ region: "US", total: 15420.5, orders: 87 }, { region: "EU", total: 8930, orders: 42 }]
```

The same query over HTTP is `GET /orders/query?status=paid&$groupBy=region&$select=region,sum(amount):total,count(*):orders&$sort=-total` — see [Aggregation in URLs](/http/advanced#groupby).

## The query

`aggregate()` takes an `AggregateQuery` — a `filter` plus required `controls`, checked against the table's fields at compile time ([Types](#types)). A query with `$from` is a `NestedAggregateQuery` ([Two-level aggregates — Types](./two-level-aggregates#types)):

| Control             | Meaning                                                                                                                                                                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$groupBy`          | Field paths to group by, or the alias of a [calendar bucket](./calendar-buckets) declared in `$select`. `[]` is the [ungrouped query](#ungrouped): one row over the filtered set. Required in TypeScript.                                                      |
| `$select`           | What each result row carries: plain fields (each must also appear in `$groupBy`), aggregate entries `{ $fn, $field, $as? }`, [expression entries](#arithmetic-expressions) `{ $expr, $as }` / `{ $fn, $expr, $as }`, calendar-bucket entries `{ $bucket, … }`. |
| `$rowOrder`         | The order of the rows **inside each group** that [`first` / `last`](#representative-row-first-last) read. Same shape as `$sort`. Required with `first` / `last`, rejected without them.                                                                        |
| `$having`           | A filter on the groups — its keys must be aggregate aliases, bucket aliases or `$groupBy` fields. A [numeric or exact alias](#having-comparands) compares with a number or a numeric string alike.                                                             |
| `$sort`, `$nulls`   | Orders the groups by a grouped field or an alias; `$nulls` sets [NULL placement](./queries#nulls) per `$sort` key.                                                                                                                                             |
| `$skip` / `$limit`  | Pages over the groups.                                                                                                                                                                                                                                         |
| `$count`            | Returns `[{ count: N }]` — the number of groups that survive `$having`.                                                                                                                                                                                        |
| `$search`, `$index` | Text search applied to the rows **before** grouping, so a rollup describes exactly the rows the same search lists.                                                                                                                                             |
| `$from`             | An inner grouped query whose rows this query aggregates — a [two-level aggregate](./two-level-aggregates).                                                                                                                                                     |

`$with` is not available on grouped queries. Any other control is rejected with `Unknown aggregate control "$x"`.

## Aggregate functions

An aggregate entry is `{ $fn, $field, $as? }`. The semantics are the SQL ones on every adapter:

| `$fn`           | `$field`       | Result                                                                                                               |
| --------------- | -------------- | -------------------------------------------------------------------------------------------------------------------- |
| `count`         | `'*'`          | Number of rows in the group                                                                                          |
| `count`         | a field        | Number of rows where the field holds a value                                                                         |
| `sum`           | numeric field  | Sum of the non-null values; `null` when there are none. Over a `decimal` / `long`: [exact text](#decimal-aggregates) |
| `avg`           | numeric field  | Average of the non-null values; `null` when there are none. Over a `decimal` / `long`: a decimal string              |
| `min`           | any field      | Smallest non-null value                                                                                              |
| `max`           | any field      | Largest non-null value                                                                                               |
| `countDistinct` | any field      | Number of distinct non-null values. `'*'` is rejected                                                                |
| `countDistinct` | a field list   | Number of distinct combinations; a row with any NULL field is not counted ([details](#distinct-combinations))        |
| `first`         | a scalar field | The field's value on the group's first row, ordered by [`$rowOrder`](#representative-row-first-last)                 |
| `last`          | a scalar field | The field's value on the group's last row, ordered by `$rowOrder`                                                    |

`countDistinct` follows the column's collation: MySQL's default `*_ci` collations count `'A'` and `'a'` once, while PostgreSQL, SQLite and MongoDB count them twice. Every built-in adapter supports it; a [custom adapter](/adapters/creating-adapters#aggregate-functions) may not (see [errors](#validation-and-errors)).

```typescript
const reach = await orders.aggregate({
  filter: {},
  controls: {
    $groupBy: ["region"],
    $select: ["region", { $fn: "countDistinct", $field: "customerId", $as: "buyers" }],
    $having: { buyers: { $gte: 10 } },
  },
});
```

The output key is `$as` when given, otherwise `{fn}_{field}` — `sum_amount`, and `count_star` for `count(*)`. The HTTP parser uses the same rule, so `$select=count(*)` returns a `count_star` key too. The `{field}` part is always the logical field name, also when the field is stored under a `@db.column` name. A nested field keeps its dot in the key — `min(address.zip)` answers `{ "min_address.zip": … }`, one flat key. `resolveAlias` from `@atscript/db/agg` computes the same key (`count_star` for `{ $fn: "count", $field: "*" }`).

## Arithmetic expressions {#arithmetic-expressions}

An aggregate query can compute with numbers — revenue as `price × qty`, an average as a ratio of two aggregates, a ranking score — instead of returning aggregates for the client to combine. There are two kinds of expression entry, in the same `$select` as the aggregates:

```typescript
const queue = await issues.aggregate({
  filter: { status: "open" },
  controls: {
    $groupBy: ["ticketId"],
    $select: [
      "ticketId",
      { $fn: "count", $field: "*", $as: "open" },
      { $fn: "sum", $field: "estimate", $as: "est" },
      // row-level: an aggregate over a per-row expression
      { $fn: "sum", $expr: { $op: "*", $args: ["price", "qty"] }, $as: "revenue" },
      // group-level: arithmetic over the aliases above, evaluated after grouping
      { $expr: { $op: "/", $args: ["est", "open"] }, $as: "avgEst" },
      { $expr: { $op: "+", $args: [{ $op: "*", $args: ["open", 10] }, "avgEst"] }, $as: "rank" },
    ],
    $sort: { rank: -1 },
    $having: { rank: { $gte: 10 } },
  },
});
```

| Entry                 | Operands (names in `$args`)                                                                                                                                                    | Result           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `{ $fn, $expr, $as }` | **Row-level.** Numeric **fields** of the row. `$fn` is `sum`, `avg`, `min` or `max`; the expression is evaluated per row, then aggregated.                                     | `number \| null` |
| `{ $expr, $as }`      | **Group-level.** The **aliases** of other numeric `$select` entries (aggregates, `first` / `last`, other expressions) and numeric `$groupBy` fields. Evaluated after grouping. | `number \| null` |

Operators are binary, so a long sum is a nested tree. Build it from text with `parseArith` (exported from `@atscript/db`; the HTTP form already takes text) — the usual precedence and parentheses apply, and the result is the same node tree:

```typescript
import { parseArith } from "@atscript/db";

// Σ weight × parcels over four sizes — 15 nodes written as one line
const load = parseArith("small*1 + medium*2.5 + large*4 + pallets*40");
await shipments.aggregate({
  controls: {
    $groupBy: ["warehouseId"],
    $select: ["warehouseId", { $fn: "sum", $expr: load, $as: "load" }],
  },
});
```

`parseArith` checks the syntax only (a `SyntaxError` with the offset); node and depth limits and name resolution are checked when the query runs, as for a hand-built tree.

To build a sum or product from a list of terms in code, use `arithAdd(...terms)` / `arithMul(...terms)` from `@uniqu/core`. They nest the terms exactly as `parseArith` does for `a+b+c+d`, and throw a `RangeError` past the depth limit of 16:

```typescript
import { arithAdd, arithMul } from "@uniqu/core";

const load = arithAdd(...sizes.map((s) => arithMul(s.column, s.weight)));
```

A node with more arguments than its operator takes, such as `{ $op: "+", $args: ["a", "b", "c"] }`, is rejected with `INVALID_QUERY` (`400`, `Operator "+" takes 2 arguments, got 3`) on every adapter. No term is dropped.

`$as` is required on both. An expression is a number literal, a name, or a node: `{ $op: '+' \| '-' \| '*' \| '/', $args: [a, b] }`, unary minus `{ $op: '-', $args: [a] }`, or `{ $op: 'coalesce', $args: [a, b, …] }`. This is the grammar of [`@db.compute`](/views/computed-columns) and it has the same semantics on every adapter:

- values are IEEE double (`7 / 2` is `3.5`);
- a `null` operand makes the result `null` (`coalesce` returns its first non-null argument);
- division by zero is `null`, not an error;
- a result past the double range is `Infinity` on SQLite and MongoDB, and a `400` (`Arithmetic overflow`) on PostgreSQL and MySQL;
- an expression is limited to 64 nodes and depth 16, and once the aliases it names are inlined (SQL repeats them) to 256 nodes — `x = a + a`, `y = x * x`, `z = y * y`, … grows exponentially and is refused with `Expression "x8" is too large once its aliases are expanded`.

Doubles make equality on fractions fragile — compare ranges (`$gte`) rather than `=` on a computed ratio.

**Rules**

- **Operands are numbers.** A field must be a `number` (not a `decimal` or `long`, not a timestamp), a plain stored column: strings, booleans, decimals, longs, timestamps, JSON leaves, arrays, navigation fields and `@db.encrypted` fields are rejected with `Field "title" is not numeric — arithmetic needs a number field (not decimal, long, timestamp or text)`. A group-level operand that names an alias must name a numeric entry: `count`, `countDistinct`, an expression, or `sum` / `avg` / `min` / `max` / `first` / `last` of a numeric field (`"oldestTitle" is not numeric and cannot be used in an expression` otherwise).
- **No inline aggregates.** `sum(a)/count(*)` is not an expression: name each aggregate in `$select`, then combine the aliases. This keeps one kind of operand per scope.
- **Names resolve once.** A group-level expression may reference entries in any order but not itself (`Expression cycle: a → b → a`); an alias that is neither an aggregate/expression alias nor a `$groupBy` field is `Expression "x" references "y" — name an aggregate alias or a $groupBy field`. A calendar-bucket alias is a text label (`Bucket "w" is a text label and cannot be used in arithmetic`). The expression must use at least one name (a constant is rejected), and has at most 64 nodes and depth 16.
- **Grouped queries only.** An expression in a plain `findMany` / `query` is `Expressions and first()/last() are only valid in grouped queries`. Per-row computed values on plain reads are not provided: **declare a [view with `@db.compute`](/views/computed-columns)** when you want a value that is computed per row, sortable and filterable across requests.
- **Conditions go on aggregates.** `{ $fn, $expr, $where, $as }` aggregates only the rows matching `$where`, like `{ $fn, $field, $where, $as }` — see [Conditional aggregates](#conditional-aggregates). A group-level expression (`{ $expr, $as }`) takes no `$where` (`$where applies to aggregates only, not to the group-level expression "x"`): put the condition on the aggregates it names.
- **Aliases** follow the aggregate rule — identifier shape, unique among `$select` aliases, not equal to a field name — and an expression alias cannot be a `$groupBy` entry. The prefix `__as_` is reserved for the engine's own columns and is rejected in any alias, and so is `_id` (the group key of document stores) — `INVALID_QUERY` on every adapter.
- **Size.** One expression has at most 64 nodes and depth 16; a group-level expression is limited to 256 nodes once the aliases it names are inlined, and all the expressions of one query together to 1024 expanded nodes. A `$select` entry carries either `$field` or `$expr`, never both.
- **`$sort`, `$having`, `$skip` / `$limit`, `$count`** work on an expression alias like on an aggregate alias. `$having` is rendered over the expression itself on every adapter.
- **Strict tables.** On a table with [dimensions / measures](#dimensions-and-measures-strict-mode), row-level operands must be measures (`Expression operand "x" is not a measure`; `/meta` `fields[path].numeric` marks the numbers that may be operands in general, so an expression picker should offer the measures among them); a field tagged with a currency or unit reference needs that reference in `$groupBy`.
- **Capability.** An adapter that does not render expressions (`supportsAggregateExpressions()` is `false`, the default for a [custom adapter](/adapters/creating-adapters#aggregate-expressions)) fails with `DbError("AGG_EXPR_NOT_SUPPORTED")` — HTTP 400.

Over HTTP the same query is `$select=…,sum(price*qty):revenue,expr(est/open):avgEst` — see [Aggregation in URLs](/http/advanced#aggregate-expressions).

## Representative row: first / last {#representative-row-first-last}

`first` and `last` read a field from one **representative row** of each group — "the title and id of the oldest open issue per ticket" — which no `min` / `max` can answer, because the columns belong to the same row. `$rowOrder` orders the rows inside each group; `first(f)` is `f` on the first row, `last(f)` on the last:

```typescript
const oldest = await issues.aggregate({
  filter: { status: "open" },
  controls: {
    $groupBy: ["ticketId"],
    $select: [
      "ticketId",
      { $fn: "first", $field: "id", $as: "oldestId" },
      { $fn: "first", $field: "title", $as: "oldestTitle" },
      { $fn: "first", $field: "raisedAt", $as: "oldestAt" },
      { $fn: "last", $field: "raisedAt", $as: "newestAt" },
    ],
    $rowOrder: { raisedAt: 1 },
    $sort: { oldestAt: 1 },
  },
});
```

- **One row, every field.** All `first(…)` entries read the same row, and all `last(…)` entries read the same (last) row, so `oldestId` and `oldestTitle` always belong together.
- **Deterministic.** The table's primary key is appended to `$rowOrder` as the final ascending key unless you list it, so ties break by lowest key on every adapter. A readable without a primary key (a view without `@meta.id`) leaves ties adapter-defined.
- **NULL is the smallest value** of an order key — `first` over an ascending `raisedAt` picks a row with no `raisedAt` before any dated one. The same rule as [first-row joins](/views/#first-row-joins). To skip such rows, filter them out (`raisedAt != null`).
- **A `NULL` field value is a value.** `first(x)` returns `null` when the representative row's `x` is `null`; it is not "the first non-null".
- **`$rowOrder` is required with `first` / `last`** (a non-empty `{ field: 1 | -1 }` object) and rejected without them (`$rowOrder orders rows for first()/last() only`). It applies to `first` / `last` only — there is no per-entry order. Its keys are sortable scalar fields (an encrypted key is `ENC_FIELD_SORT`).
- **The field is a scalar** — a JSON value, array or navigation path is rejected; an encrypted field is `ENC_FIELD_AGG`. `'*'` is rejected.
- **A numeric `first` / `last` can be an operand** of an [expression](#arithmetic-expressions), and sort and filter like any alias. A boolean, decimal or long reads back typed (`true`, a decimal / long string) — as does `min` / `max` of a boolean, decimal or long field.
- **Grouped queries only**, with no `'*'`; `first` / `last` are not available as `@db.agg.*` view annotations.

How it runs, for index planning: SQL adapters render a `FIRST_VALUE(col) OVER (PARTITION BY <group keys> ORDER BY <$rowOrder, key>)` derived table (`last` over the reversed order) that carries only the columns the query reads, then aggregate its columns per group — SQLite 3.25+, MySQL 8.0+, any PostgreSQL; MongoDB sorts the matching rows by `$rowOrder` before `$group` and takes `$first` / `$last`; the memory adapter keeps the best row per group. An index on `(group key, $rowOrder fields…, primary key)` serves them.

## Distinct combinations {#distinct-combinations}

`countDistinct` takes a list of fields: it counts the distinct combinations of their values, and a row where **any** listed field is `NULL` is not counted — SQL's `COUNT(DISTINCT a, b)` rule, on every adapter.

```typescript
const pairs = await orders.aggregate({
  filter: {},
  controls: {
    $groupBy: ["region"],
    $select: [
      "region",
      { $fn: "countDistinct", $field: ["customerId", "productId"], $as: "pairs" },
    ],
  },
});
```

Distinctness follows the comparison the adapter uses for each value, as for a single field: MySQL follows the columns' collations (a default `*_ci` collation counts `('A', 1)` and `('a', 1)` once), PostgreSQL the columns' collations, while SQLite compares the combination exactly (case-sensitive, whatever the column collation), and MongoDB and memory compare exactly too.

Only `countDistinct` takes a list (non-empty, no repeated field, no `'*'`). The default key joins the fields with `_` — `countDistinct_customerId_productId`; URL `countDistinct(customerId,productId)`. Each listed field is checked like a single aggregate field (visibility, encryption, strict mode). An adapter without support fails with `AGG_FIELD_LIST_NOT_SUPPORTED`; [`/meta.distinctFieldLists`](/http/crud#get-meta) says which.

## Conditional aggregates {#conditional-aggregates}

`$where` on an aggregate entry restricts it to the rows matching a filter — several conditional counts and sums in one pass instead of one query per condition:

```typescript
const funnel = await orders.aggregate({
  filter: { createdAt: { $gte: since } },
  controls: {
    $groupBy: ["region"],
    $select: [
      "region",
      { $fn: "count", $field: "*", $as: "orders" },
      { $fn: "count", $field: "*", $where: { status: "paid" }, $as: "paid" },
      { $fn: "sum", $field: "amount", $where: { status: "paid" }, $as: "revenue" },
      { $fn: "countDistinct", $field: "customerId", $where: { status: "paid" }, $as: "buyers" },
      {
        $fn: "sum",
        $expr: { $op: "*", $args: ["price", "qty"] },
        $where: { returned: false },
        $as: "kept",
      },
    ],
  },
});
```

- `$where` is a filter in the [query filter language](./queries) and takes `$as` (required). It works on every aggregate (`count`, `sum`, `avg`, `min`, `max`, `countDistinct`, a field list) and on `{ $fn, $expr }`; not on `first` / `last`, and not on a calendar bucket.
- A condition selects exactly the rows the same filter returns on that adapter — `aggregate(f, x | w)` aggregates what `aggregate(f ∧ w, x)` does. A row the same filter would not return does not contribute; how `NULL` and missing values, `$ne`, `$nin` and `$not` read follows the adapter's filter (on SQL a `NULL` comparison is never true; on MongoDB and memory `$ne: v` matches a missing value). A `count` over no matching row is `0`; `sum`, `avg`, `min`, `max` are `null`.
- In TypeScript a conditional aggregate other than `count` / `countDistinct` is typed `| null`, in a grouped query too: a group may hold no matching row. A conditional `sum` over a `number` field is `number | null`; read it as `row.revenue ?? 0`.
- Its fields pass the same checks as the query filter: unknown or hidden fields, `@db.writeOnly`, encrypted fields (`ENC_FIELD_FILTER`), the table's filter policy and value types. Relational predicates (`$some` / `$none`) and `$geoWithin` are not available in a condition.
- The alias is an ordinary aggregate alias: use it in `$having`, `$sort` and expressions.

URL: `fn(field|<filter>):alias` — `sum(amount|status=paid):revenue`, `count(*|status=paid&qty>1):n`. An adapter without support fails with `AGG_WHERE_NOT_SUPPORTED`; [`/meta.conditionalAggregates`](/http/crud#get-meta) says which.

## Ungrouped queries {#ungrouped}

An ungrouped query (`$groupBy: []`) is one group on every adapter, so over no matching row it returns **one row**: counts `0`, every other aggregate, `first` / `last` and the expressions over them `null`. With `$count: true` such a query answers `{ count: 1 }` (the one aggregated row), or `{ count: 0 }` when a `$having` filters it out — the number of rows the data query returns.

In TypeScript, write `$groupBy: []`: the `AggregateQuery` controls type requires the key. Over HTTP (an aggregate `$select` without `$groupBy`, see [Ungrouped aggregates](/http/advanced#ungrouped)) and from plain JavaScript the key may be left out, and `aggregate()` reads a missing `$groupBy` as `[]`. The outer level of a [two-level aggregate](./two-level-aggregates) is the exception: its `$groupBy` is optional in TypeScript too.

```typescript
const [totals] = await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $groupBy: [],
    $select: [
      { $fn: "sum", $field: "amount", $as: "revenue" },
      { $fn: "count", $field: "*", $as: "orders" },
    ],
  },
});
// totals.revenue is number | null, totals.orders is number; over no matching row: { revenue: null, orders: 0 }
```

The rows are typed as they are returned: in an ungrouped query every aggregate but `count` / `countDistinct` — `sum`, `avg`, `min`, `max`, `first`, `last` — is `| null`, and the expressions are `number | null` as always. Read a total as `totals.revenue ?? 0`.

## Result rows

- **Each row carries what `$select` lists** — its plain fields, bucket aliases and aggregate aliases. A grouped query without `$select` returns its `$groupBy` fields: one row per distinct combination.
- **Grouped nested fields come back nested.** Grouping by a flattened nested-object leaf (`$groupBy: ['stats.views']`) returns `{ stats: { views: 1 }, cnt: 2 }` on every adapter, and grouped boolean, decimal and `@db.json` columns are coerced as in `findMany` (a grouped boolean is `true` / `false`, not `0` / `1`).
- **A value with a sealed field inside is no key and no operand.** Grouping by, or aggregating, an array or `@db.json` value that holds a `@db.writeOnly` / `@db.encrypted` field is refused with `INVALID_QUERY` on every adapter: the result would carry the sealed field.
- **`null` and missing form one group** on every adapter.
- **`$count`** counts the groups that survive `$having`.
- **Order** is whatever `$sort` asks for. Without `$sort`, no order is guaranteed.
- <a id="decimal-aggregates"></a>**An aggregate of a `decimal` or `long` field is text** on every adapter — the [exact kinds](/api/tables#exact-numbers) never pass through a JS number:

  | Aggregate                        | Over a `decimal`        | Over a `long`                                                                       |
  | -------------------------------- | ----------------------- | ----------------------------------------------------------------------------------- |
  | `sum`                            | a decimal string, exact | a long string, exact (`"18446744073709551614"` — past 2^63 where the engine allows) |
  | `avg`                            | a decimal string        | a **decimal** string (an average of integers is fractional)                         |
  | `min` / `max` / `first` / `last` | the stored value's text | the stored value's text                                                             |

  `min` / `max` compare by value (`"10"` is larger than `"9"`), and so do `$sort` and `$having` on the alias and `first` / `last`'s `$rowOrder`. The text is the engine's — a `sum` keeps the column's scale (`"0.30"` from `NUMERIC(10,2)` values), PostgreSQL's `avg` carries many digits (`"2.3750000000000000"`) — so compare values by value (`compareExact`, a decimal library), never as text. It is never in exponent notation (`"0.00000005"`, not `"5e-8"`).

  | Adapter           | `sum` / `avg` of a decimal or long                                                                                                                                                                                                 |
  | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | PostgreSQL, MySQL | exact (`NUMERIC` / `DECIMAL`), read as the engine's text                                                                                                                                                                           |
  | MongoDB           | exact as a `Decimal128` (34 significant digits)                                                                                                                                                                                    |
  | memory            | `sum` exact at any size; `avg` to 15 significant digits                                                                                                                                                                            |
  | SQLite            | `sum` of a long exact (an overflow past 2^63 is a 400); a decimal `sum` and every `avg` to 15 significant digits — the column is a `REAL` and the sum a double, written with the digits a double holds (`0.1 + 0.2` reads `"0.3"`) |

- <a id="having-comparands"></a>**A `$having` comparand compares as the alias's kind.** A `number` alias — `count`, `countDistinct`, an expression, a `sum` / `avg` of a `number`, a `min` / `max` / `first` / `last` of one — takes a number or a numeric string (`{ total: { $gt: "5" } }`, `$in: ["19", "7"]`), compared as the number on every adapter. An exact-kind alias — any aggregate above over a `decimal` or `long` — takes a number or numeric text and compares **by value, at every digit** (a comparand is never rounded through a JS number, and `first` / `last` of a decimal compare by value, not as stored text): `{ total: "12345678901234567.89" }`, `{ closing: "5.010" }` matches a stored `"5.01"`. SQLite compares a decimal `sum` / `avg` as computed, before it is written with 15 digits (`0.1 + 0.2` is `0.30000000000000004` there): match a non-integer sum with a range (`$gte` / `$lte`), not equality. The same holds for a condition on an inner column at the outer level of a [two-level aggregate](./two-level-aggregates). `$regex` on a `min` / `max` / `first` / `last` of an integer field matches the number's digits, as in a [filter on the field](/http/query-syntax#pattern-matching-regex); on a `count`, `sum`, `avg` or expression alias it is `INVALID_QUERY`.

## Types {#types}

`aggregate()` is typed by the table, like the [HTTP client's](/http/client#aggregate). For a literal query:

- **`filter`** takes the table's fields, and [relational predicates](./queries#relational-filters) on its navigation keys, whose operand is typed by the related table — a misspelled field does not compile.
- **`$groupBy`** entries are fields or the aliases of calendar buckets in `$select`; **`$select`** fields and aggregate `$field`s are fields; **`$sort`** keys are `$groupBy` keys or `$select` fields and aliases (default aliases such as `count_star` included). A name that is none of these does not compile, at the name.
- **`sum` / `avg`** take `number`, `decimal` and `long` fields only: over a `string`, `boolean` or any other field they do not compile, and over HTTP they answer `400`. Count the rows where a boolean is set with a [condition](#conditional-aggregates): `count(*|paid=true)`. `count`, `countDistinct`, `min`, `max`, `first` and `last` take any field.
- **The controls** are the keywords below and `$search` / `$index` (`DbAggregateControls`): a misspelled one does not compile, alone or beside valid ones.
- **Rows** are typed from `$select`: a grouped field keeps its type, `count` / `countDistinct` are `number`, `sum` / `avg` of a `number` field are `number` — `number | null` when the field is optional or nullable (a group whose values are all `null` sums to `null`) — and `min` / `max` / `first` / `last` take the field's type — `| null` (not `| undefined`) over an optional field: a missing value answers `null` on every adapter. Over a [`decimal` or `long`](#decimal-aggregates) field (a string at run time) `sum` takes the field's type and `avg` is decimal text, `DecimalText` (the same type as `decimal`). An aggregate other than `count` / `countDistinct` is `| null` where it may read no row: in an [ungrouped query](#ungrouped) and when it has a [`$where`](#conditional-aggregates). A grouped nested leaf is typed nested, as it is returned (`"stats.views"` → `row.stats.views`); aliases stay top-level. A two-level query's rows are typed from its inner columns ([Two-Level Aggregates — Types](./two-level-aggregates#types)).

```typescript
const rows = await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $groupBy: ["region"],
    $select: [
      "region",
      { $fn: "sum", $field: "amount", $as: "total" },
      { $fn: "count", $field: "*" },
    ],
    $sort: { total: -1 },
  },
});
rows[0].region; // string
rows[0].total; // number
rows[0].count_star; // number
rows[0].status; // ✗ type error — not grouped, not selected
```

An untyped table (`AtscriptDbTable` without a type argument) accepts any field and any `$`-keyword, and answers `Record<string, any>` rows. The check types are exported by `@atscript/db` for your own signatures: `AggregateCheck<T, Q>`, `AggregateControlsCheck<T, C>`, `AggregateRows<T, Q>`, `AggregateOwn<O>` and `DbAggregateControls<T>`; the HTTP client uses the same ones.

A query built at run time — a value typed `AggregateQuery` or `NestedAggregateQuery`, or controls with a non-literal `$groupBy` (`string[]`) — cannot be checked: pass it with a cast, and the rows are `Record<string, unknown>`:

```typescript
const query: AggregateQuery = buildReportQuery(request);
const rows = await orders.aggregate(query as never);
```

**DO** write the query inline to keep the checks and typed rows. **DON'T** widen a query to `AggregateQuery` only to pass it around — the call then needs the cast and loses the row type.

## Dimensions and measures (strict mode)

When a table marks fields with [`@db.column.dimension` or `@db.column.measure`](/adapters/annotations#aggregation), grouped queries become strict:

- every `$groupBy` field must be a dimension, else `Field "x" is not a dimension` (path `$groupBy`). A [calendar bucket](./calendar-buckets#which-fields-can-be-bucketed)'s source field must be one too; that rule is reported on the field itself ([errors](./calendar-buckets#errors));
- every aggregate `$field` except `'*'` must be a measure, else `Aggregate field "x" is not a measure`. A `countDistinct`, `first` or `last` field may be a dimension or a measure ("how many regions sold"), else `Aggregate field "x" is not a dimension or measure`. The same holds for a `$rowOrder` key.

A table without either annotation accepts any groupable field. Fields tagged with a currency or unit reference must also be grouped by that reference — see [Quantity dimensions](/views/aggregations#runtime-aggregation-quantity-dimensions).

## Validation and errors

Grouped queries are checked before any SQL or pipeline is built. Failures throw `DbError("INVALID_QUERY")` (HTTP 400 through moost-db):

| Mistake                                                                                                        | Message                                                                                        |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| A plain `$select` field missing from `$groupBy`                                                                | `Plain field "x" in $select must also appear in $groupBy`                                      |
| A `$having` key that is neither an alias nor a grouped field                                                   | `$having key "x" must be an aggregate alias or a $groupBy field`                               |
| A `$sort` key that is neither an alias nor a grouped field (not checked with `$count`)                         | `$sort key "x" must be an aggregate alias or a $groupBy field`                                 |
| `sum` / `avg` over a field that holds no number (not checked with `$count` alone, which computes no aggregate) | `Field "x" is not numeric — sum needs a number, decimal or long field`                         |
| A `$select` entry that is not a string, aggregate or bucket                                                    | `Unsupported $select entry at index i`                                                         |
| An aggregate `$fn` other than `sum`, `count`, `avg`, `min`, `max`, `countDistinct`, `first`, `last`            | `Unknown aggregate function "x" — use sum, count, avg, min, max, countDistinct, first or last` |
| `*` on any aggregate other than `count`, e.g. `sum(*)` or `countDistinct(*)`                                   | `Aggregate "sum" needs a field — only count accepts *`                                         |
| A `$groupBy` entry that is not a string                                                                        | `Unsupported $groupBy entry at index i — expected a field name or bucket alias`                |
| Two `$select` entries with one output key, `$as` or default (two `count(*)`)                                   | `Duplicate alias "x"` (`… — name one with $as` for a default key)                              |
| An alias equal to a selected or grouped field                                                                  | `Alias "x" collides with field "x"`                                                            |
| A `$groupBy` key that is an aggregate or expression alias                                                      | `Cannot group by an aggregate alias "x" — …`, `Cannot group by a computed expression "x"`      |
| A path that does not resolve to stored data (JSON descendant on SQL, etc.)                                     | see [path validation](/api/queries#nested-field-filters)                                       |
| A control other than the ones [above](#the-query)                                                              | `Unknown aggregate control "$x"`                                                               |
| A `$where` on `first` / `last`                                                                                 | `first() takes no $where ("x") — narrow the rows with the query filter`                        |
| A relational predicate or `$geoWithin` in a `$where`                                                           | `$where of "x": relational predicates ($some / $none) are not supported in a condition — …`    |

The alias rows of the table (`Duplicate alias`, `Alias "x" collides with field "x"`, `Cannot group by an aggregate alias` / `a computed expression`) carry the entry `code` `AGG_ALIAS_COLLISION`. Over HTTP the `400` lists every issue the query has, each with its `code`. Issues of the inner level of a [two-level aggregate](./two-level-aggregates) have paths under `$from.` (`$from.$select`).

A known function the adapter does not render (`aggregateFns()`) fails with `DbError("AGG_FN_NOT_SUPPORTED")` — also HTTP 400 — and message `Aggregate function "countDistinct" is not supported by this adapter`. An [expression](#arithmetic-expressions) on an adapter that does not render them fails with `DbError("AGG_EXPR_NOT_SUPPORTED")` (HTTP 400, `Aggregate expressions are not supported by this adapter`); [`/meta.aggregateExpressions`](/http/crud#get-meta) says which. The expression and `$rowOrder` rules have their own messages, listed [above](#arithmetic-expressions). [`/meta.aggregateFns`](/http/crud#get-meta) lists the functions an adapter supports. An `@db.encrypted` field in `$groupBy` or an aggregate fails with `ENC_FIELD_AGG`, in a `$where` with `ENC_FIELD_FILTER`. A [field list](#distinct-combinations), a [condition](#conditional-aggregates) or a [two-level aggregate](./two-level-aggregates) on an adapter that does not render it fails with `AGG_FIELD_LIST_NOT_SUPPORTED`, `AGG_WHERE_NOT_SUPPORTED` or `AGG_NESTED_NOT_SUPPORTED` (HTTP 400). Calendar buckets add their own rules — see [Calendar Buckets — Errors](./calendar-buckets#errors). The alias-collision entries carry `code: "AGG_ALIAS_COLLISION"`.

## Adapter support

Grouped queries run on every adapter, with the semantics above.

- **Memory** — groups are computed in process over one snapshot, in provider mode too. See [Memory — Grouped queries](/adapters/memory#grouped-queries).
- **Expressions and `first` / `last`** run on every bundled adapter — SQLite, PostgreSQL, MySQL, MongoDB and memory. See each adapter page: [SQLite](/adapters/sqlite#aggregate-expressions), [PostgreSQL](/adapters/postgresql#aggregate-expressions), [MySQL](/adapters/mysql#aggregate-expressions), [MongoDB](/adapters/mongodb#aggregate-expressions), [Memory](/adapters/memory#grouped-queries).
- **Field lists, conditions and two-level aggregates** run on every bundled adapter, SQLite, PostgreSQL, MySQL, MongoDB and memory.
- **MongoDB** — fields stored under a `@db.column` name work in `$groupBy`, aggregate fields, `$sort` and `$having`.

## See also

- [Two-Level Aggregates](./two-level-aggregates) — aggregate the rows of a grouped query (`$from`)
- [Calendar Buckets](./calendar-buckets) — group by hour, day, week, month, quarter or year
- [Aggregation in URLs](/http/advanced#groupby) — `$groupBy`, `$having` and `fn(field):alias` over HTTP
- [HTTP Client — aggregate](/http/client#aggregate) — typed grouped queries from the browser
- [Aggregation Views](/views/aggregation-views) — aggregations declared in the schema
- [Computed Columns](/views/computed-columns) — the same arithmetic declared on a view, for per-row values and global rankings

---
description: "Calculate with fields and totals inside a grouped query."
---

# Calculate with Totals

An order item has a `price` and a `quantity`. The revenue of a product is the sum of `price × quantity`, and the average price is that revenue divided by the number of pieces. Both are calculated by the database, as part of the [query](/api/aggregation):

```ts
import { parseArith } from "@atscript/db";

await items.aggregate({
  controls: {
    $groupBy: ["productId"],
    $select: [
      "productId",
      { $fn: "sum", $field: "quantity", $as: "pieces" },
      { $fn: "sum", $expr: parseArith("price * quantity"), $as: "revenue" },
      { $expr: parseArith("revenue / pieces"), $as: "perPiece" },
    ],
    $sort: { revenue: -1 },
    $limit: 2,
  },
});
// [
//   { productId: 3, pieces: 3, revenue: 120, perPiece: 40 },
//   { productId: 1, pieces: 4, revenue: 48, perPiece: 12 },
// ]
```

## In each row, or after grouping

| Entry in `$select`    | Calculates                                               | Uses                                                          |
| --------------------- | -------------------------------------------------------- | ------------------------------------------------------------- |
| `{ $fn, $expr, $as }` | in each row, then takes the `sum`, `avg`, `min` or `max` | `number` fields of the table                                  |
| `{ $expr, $as }`      | once per group, after all totals                         | the names of other entries, and `number` fields of `$groupBy` |

- `$as` is required in both. You can use the name in `$sort` and `$having`, and in other calculations, in any order.
- To use a total in a calculation, give it a name first: `sum(price) / count(*)` in one expression is refused.
- The calculation must contain at least one field or name.

## Write a calculation

`parseArith()` turns text into a calculation. It knows `+`, `-`, `*`, `/`, parentheses, numbers, names, and `coalesce(a, b, …)`, which gives the first value that is not `null`. For a wrong text it throws a `SyntaxError` that tells the place:

```ts
parseArith("price * * 2"); // SyntaxError: Unexpected "*" at offset 8
```

You can also write the calculation as an object. Every operator takes exactly two values, so a longer sum has one inside the other:

```ts
await items.aggregate({
  controls: {
    $groupBy: ["productId"],
    $select: [
      "productId",
      { $fn: "avg", $expr: { $op: "*", $args: ["price", 1.19] }, $as: "withTax" },
    ],
  },
});
```

To build a long sum from a list, use `arithAdd()` and `arithMul()`. They are in `@uniqu/core`, which you install for this:

```ts
import { arithAdd, arithMul } from "@uniqu/core";

arithAdd(arithMul("small", 1), arithMul("medium", 2.5), arithMul("large", 4));
// the same as parseArith("small * 1 + medium * 2.5 + large * 4")
```

The same grammar is used for [computed columns](/views/computed-columns) of a view.

## Rules for numbers

- **Only `number` fields.** A `decimal`, a `long`, a timestamp, text, a boolean, and anything inside a JSON value are refused.
- **All numbers have a fraction**: `7 / 2` is `3.5`. Compare a result with a range, not with an exact value.
- **`null` makes the result `null`.** Write `coalesce(discount, 0)` where an empty field means zero.
- **Division by zero gives `null`**, not an error.
- **A result above 1.8 × 10<sup>308</sup>** is an error with the status 400 on PostgreSQL, MySQL and SQL Server, and `Infinity` on the other databases.
- A number that you write into a calculation may be at most 2<sup>53</sup> − 1.

So the type of every calculated value is `number | null`.

## Limits

| Limit                                                                | At most |
| -------------------------------------------------------------------- | ------- |
| parts of one calculation (numbers, names and operators)              | 64      |
| calculations inside each other                                       | 16      |
| parts, when the names it uses are replaced by their own calculations | 256     |
| the same for the whole query                                         | 1,024   |

The third limit is reached quickly when each calculation uses the one before it twice.

## Where it does not work

- **In `findMany()`.** For a value in each row, that you can also sort and filter by, declare a [computed column](/views/computed-columns) in a view.
- **With `$where` on `{ $expr, $as }`.** Put the [condition](/api/conditional-aggregates) on the totals that it uses.
- **With a [calendar period](/api/calendar-buckets)**, because its value is text.
- On a table with [measures](/api/dimensions), a calculation in each row takes only measures. A field with a currency or a unit needs that one in `$groupBy`.
- With a [custom adapter](/adapters/creating-adapters) that does not support it, the error is `AGG_EXPR_NOT_SUPPORTED`.

## Next steps

- [Aggregate Reference](/api/aggregate-reference): names, errors and types
- [Calculations in a URL](/http/aggregates)

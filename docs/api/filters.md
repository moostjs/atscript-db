---
description: "Filter rows by value, range, list of values, text pattern and empty fields, and combine conditions with and, or, not."
---

# Filter Rows

A filter is an object: the name of a field, and what its value must be. Fields next to each other must all match.

```ts
await orders.findMany({ filter: { status: "paid", total: { $gte: 30 } } });
// order 4: paid, 40
```

The examples use the tables of [the shop](/api/queries#shop). The same filters work in `findOne`, `count`, [searches](/search/) and [totals](/api/aggregation), and in [`updateMany` and `deleteMany`](/api/crud).

## The operators

| Write                                               | Finds rows where the field               |
| --------------------------------------------------- | ---------------------------------------- |
| `{ status: "new" }` or `{ status: { $eq: "new" } }` | is this value                            |
| `{ status: { $ne: "new" } }`                        | is another value                         |
| `{ total: { $gt: 40 } }`, `$gte`, `$lt`, `$lte`     | is above, from, below, up to             |
| `{ status: { $in: ["new", "paid"] } }`              | is one of these                          |
| `{ status: { $nin: ["new", "paid"] } }`             | is none of these                         |
| `{ name: { $regex: "^Gre" } }`                      | matches a [text pattern](#text-patterns) |
| `{ note: { $exists: true } }`                       | [has a value](#empty-fields)             |

There are three more for special fields: `$size` for [lists](/api/list-filters), `$geoWithin` for [places](/search/geo-search), and `$some` / `$none` for [related rows](/api/related-filters). Any other operator is refused.

Several operators on one field must all be true. A timestamp is a number of milliseconds:

```ts
const march = Date.UTC(2026, 2, 1);
const april = Date.UTC(2026, 3, 1);
await orders.count({ filter: { createdAt: { $gte: march, $lt: april } } }); // 5
```

Which values a field accepts, for example for `decimal` and `long`, is in [Filter Values](/api/filter-values).

## Not equal, and empty fields {#not-equal}

::: warning `$ne`, `$nin` and `$not` treat an empty field differently per database
Two of the six orders have a note: "Gift" and "Leave at the door". `{ note: { $ne: "Gift" } }` finds:

- on SQLite, PostgreSQL, MySQL and SQL Server **1** order: a row without a note is left out, as always in SQL,
- on MongoDB and in memory **5** orders: a row without a note counts as "not Gift".
:::

For an optional field, say what you mean. Both forms give the same rows on every database:

```ts
// not "Gift", or no note at all
await orders.count({ filter: { $or: [{ note: { $ne: "Gift" } }, { note: null }] } }); // 5

// has a note, and it is not "Gift"
await orders.count({ filter: { note: { $ne: "Gift", $exists: true } } }); // 1
```

A required field always has a value, so there is no difference.

## Empty fields {#empty-fields}

```ts
await orders.count({ filter: { note: null } }); // 4: no note
await orders.count({ filter: { note: { $ne: null } } }); // 2: has a note
await orders.count({ filter: { note: { $exists: false } } }); // 4: the same as null
```

- `null` and a missing value are the same. `$exists: true` means "has a value", and `""`, `0`, `false`, `[]` and `{}` are values.
- `$exists` takes only `true` or `false`.
- **Do not put `null` into a list.** On SQL databases `$in: ["a", null]` never finds the empty rows, and `$nin: ["a", null]` finds no row at all. Write `{ $nin: ["a"], $ne: null }` for "has a value, and it is not a".

::: warning `undefined` means "empty", not "no condition"
`{ customerId: undefined }` finds the orders without a customer. Leave the field out of the filter when there is nothing to filter by.
:::

## And, or, not

`$or` and `$and` take a list of filters, `$not` takes one filter:

```ts
await orders.findMany({
  filter: { customerId: 2, $or: [{ status: "new" }, { total: { $gte: 60 } }] },
});
// order 3

await orders.findMany({
  filter: { $not: { $or: [{ status: "new" }, { total: { $gte: 60 } }] } },
});
// orders 1, 4 and 6
```

- One object may have several fields, but in TypeScript only one of `$and`, `$or` and `$not`. Put two of them into an `$and`: `{ $and: [{ $or: […] }, { $not: { … } }] }`.
- There is no `$nor`: write `$not` around an `$or`, as above.
- For `$not` on an optional field the [warning above](#not-equal) holds.
- An empty `$or: []` or `$in: []` finds nothing. An empty `$and: []` or `$nin: []` finds everything.

## Fields of nested objects {#nested-fields}

Name the field with dots:

```ts
await customers.findMany({ filter: { "address.city": { $in: ["Berlin", "Paris"] } } });
// Ada and Bob

await customers.findMany({ filter: { address: null } });
// Cleo: no address at all
```

- `{ address: { city: "Berlin" } }` is refused. An object can only be compared with `null`.
- Use the names of the model, not those of the database: `address__city`, or the name given with `@db.column`, is refused.
- An object with [`@db.json`](/api/storage) is one value on SQL databases. There you can filter it only with `$exists`, and none of its fields.
- A field of a related table is no nested field: `"customer.name"` is refused. See [Filter by Related Rows](/api/related-filters).

## Text patterns {#text-patterns}

`$regex` takes a regular expression, as a `RegExp` or as text. Text may carry flags between slashes:

```ts
await products.findMany({ filter: { name: { $regex: "tea$" } } }); // Green tea, Black tea
await products.findMany({ filter: { name: { $regex: "/^tea/i" } } }); // Teapot
await products.findMany({ filter: { name: { $regex: /^Tea/ } } }); // Teapot
```

Each database has its own rules:

| Database                    | Patterns                                                                                                                              | Upper and lower case                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| SQLite                      | only `^`, `$`, `.`, `.*` and escaped characters; anything else, such as `[ab]`, is refused                                            | never matters for a to z                                                                                     |
| MySQL                       | regular expressions                                                                                                                   | never matters with the default setting; the flag `i` has no effect                                           |
| SQL Server                  | regular expressions. One that a `LIKE` cannot express needs [SQL Server 2025 or Azure SQL](/adapters/mssql#regex), else it is refused | follows the collation of the column, so it does not matter on a stock server. The flag `i` always ignores it |
| PostgreSQL, MongoDB, memory | regular expressions                                                                                                                   | matters, unless you give the flag `i`                                                                        |

For words in a longer text use a [text search](/search/). It has an index and an order by relevance.

## Upper and lower case

`{ name: "ada" }` does not find "Ada", except on MySQL and SQL Server, where text ignores case unless you set another [collation](/api/collation). The same annotation makes a field ignore case on the other databases.

For values such as an email address, store them in one form: with [`@normalize.lowercase`](/api/normalization) in the model, a filter value is changed the same way, so `{ email: "ADA@Example.com" }` finds the row. This holds for `$in` too, but not for `$regex`.

## Next steps

- [Filter by a List Field](/api/list-filters)
- [Filter by Related Rows](/api/related-filters)
- [Filter Values](/api/filter-values): what each type accepts, and what is refused
- [Filter in the URL](/http/query-syntax): the same filters over HTTP

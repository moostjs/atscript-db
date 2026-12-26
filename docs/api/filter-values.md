---
description: "Which values each field type accepts in a filter, and which filters are refused."
---

# Filter Values

This page lists which values a field accepts in a filter, and which filters are refused. How to write a filter is in [Filter Rows](/api/filters).

Every value must be able to stand for the type of its field. If it cannot, the call throws `INVALID_QUERY` before it reaches the database, and `errors[0].path` is the field:

```ts
await orders.findMany(JSON.parse('{ "filter": { "createdAt": { "$gte": "2026-03-01" } } }'));
// DbError: Invalid filter value for "createdAt" ($gte): expected an integer (epoch milliseconds), got "2026-03-01"
```

## Values by field type

"Text" means that the value may come as a string, as it does in a URL.

| Field                                                                                 | Accepts                                                                               | Refuses                                                                         |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `number`                                                                              | a number, or text such as `"5"`, `"-1.5"`, `"1e3"`                                    | `NaN`, `Infinity`, `"1e400"`, `true`                                            |
| `number.int` and its sizes, `@expect.int`, `@db.default.increment`, a count in a view | a whole number, also as text                                                          | `5.5`                                                                           |
| `number.timestamp`                                                                    | milliseconds since 1970, or a `Date`                                                  | an ISO text such as `"2026-03-01"`                                              |
| `decimal`                                                                             | text such as `"12.50"`, or a number                                                   | text that is no number, `NaN`                                                   |
| `long`                                                                                | text such as `"9223372036854775807"`, a `bigint`, a whole number up to 2<sup>53</sup> | anything outside 64 bits, `1.5`                                                 |
| `boolean`                                                                             | `true`, `false`, `1`, `0`                                                             | `"true"`                                                                        |
| `string`, `string.*`, `'new' \| 'paid'`                                               | text; a number or boolean is compared as its text                                     | a `Date`                                                                        |
| `string \| number` and other unions                                                   | what one of the members accepts                                                       | what none of them accepts                                                       |
| a list, on MongoDB and in memory                                                      | a value for [one element](/api/list-filters)                                          | a whole list                                                                    |
| a tuple, a `db.geoPoint`, a `@db.json` object, on MongoDB and in memory               | the whole value, after `$eq`, `$ne`, or inside `$in` and `$nin`                       | the whole value without an operator                                             |
| an optional field                                                                     | also `null`                                                                           | `null` inside a list is allowed, but [do not use it](/api/filters#empty-fields) |

- **TypeScript is stricter** than this table: for a `decimal` or `long` it takes only text, for a `number` only numbers, for a timestamp only milliseconds (`date.getTime()`). The other forms are for data from outside, such as JSON.
- **`decimal` and `long` are compared by value**: `"1.5"` finds `"1.50"`, and `"10"` is above `"9"`. See [Exact Numbers](/api/exact-numbers).
- **A number for a text field loses how it was written**: `1.0` becomes `"1"`. Send such codes as text.
- **A union of texts is not checked for its members** when the program runs: `{ status: "unknown" }` finds nothing, and is no error. TypeScript refuses it.
- **PostgreSQL** refuses a whole number outside 64 bits. A number that is only too big for the column finds nothing.

## Patterns

- `$regex` works on text. On whole-number fields it compares the digits: `{ id: { $regex: "^29" } }` finds `29461277`, but the database has to read every row for it. `decimal`, `long`, timestamps and numbers with a fraction refuse it.
- The flags `g` and `y` are ignored.
- A `RegExp` is refused inside `$in` and `$nin`, and after `$gt`, `$gte`, `$lt` and `$lte`.

## Refused filters

| Filter                                                         | Write                                                       |
| -------------------------------------------------------------- | ----------------------------------------------------------- |
| `{ status: ["new", "paid"] }`                                  | `{ status: { $in: ["new", "paid"] } }`                      |
| `{ status: { $in: "new" } }`                                   | `{ status: { $in: ["new"] } }`                              |
| `{ address: { city: "Berlin" } }`                              | `{ "address.city": "Berlin" }`                              |
| `{ "customer.name": "Ada" }`                                   | `{ customer: { $some: { name: "Ada" } } }`                  |
| `{ status: { $not: "new" } }`                                  | `{ $not: { status: "new" } }`                               |
| `{ $nor: [a, b] }`                                             | `{ $not: { $or: [a, b] } }`                                 |
| any other operator (`$all`, `$elemMatch`, `$type`)             |                                                             |
| a list or `@db.json` field on SQL databases, or a field inside | only `{ tags: { $exists: true } }`, with no second operator |
| an [encrypted](/api/encryption) field, also with `$exists`     | not possible: the code is `ENC_FIELD_FILTER`                |

The same names and rules hold for `updateMany()` and `deleteMany()`, for the conditions of [totals](/api/conditional-aggregates), and for filters that a controller adds on the server.

## Number of values

A database limits the values in one statement: 32,766 on SQLite, 65,535 on PostgreSQL and MySQL. A longer `$in` list fails with an error of the database. Split it into several calls.

SQL Server takes at most 2,100, but a long `$in` list is fine there: it is sent as one value. A filter that lists more than about 1,000 keys of several fields, as Atscript DB builds it to load related rows, is refused: see [Limits](/adapters/mssql#limitations).

## Next steps

- [Filter Rows](/api/filters)
- [Filter by Related Rows](/api/related-filters)
- [Filter in the URL](/http/query-syntax)

---
outline: deep
description: How to filter, sort, page and choose fields in the URL of a read request.
---

# Filter, Sort and Page in the URL

A read request takes its question from the URL. Names without a `$` are fields to filter by, names with a `$` are settings:

```http
GET /orders/query?status=new&quantity>2&$sort=-quantity&$limit=10
```

"New orders with a quantity above 2, the largest first, at most ten." The [HTTP client](./client) writes such URLs for you. In your own code the same questions are objects: [Filter Rows](/api/filters).

The examples use the orders and customers of the [Quick Start](/guide/quick-start). A customer also has an address here:

```atscript
address?: {
    city: string
    zip?: string
}
```

::: tip With curl
Put the URL in double quotes, write `\$` for `$` and `%20` for a space, and add `-g`, because curl gives `{ }` a meaning of its own: `curl -g "http://localhost:3000/orders/query?status{new,shipped}&\$limit=5"`.
:::

## Filter

| Write                          | Finds rows where the field                    |
| ------------------------------ | --------------------------------------------- |
| `status=new`                   | is this value                                 |
| `status!=new`                  | is another value                              |
| `quantity>2`, `>=`, `<`, `<=`  | is above, from, below, up to                  |
| `2<=quantity<7`                | is in a range; use `<` or `<=` on each side   |
| `status{new,shipped}`          | is one of these                               |
| `status!{new,shipped}`         | is none of these                              |
| `product~=/^Green/`            | matches a [pattern](#pattern-matching-regex)  |
| `$exists=note,price`           | has a value; several fields must all have one |
| `$!exists=note` or `note=null` | is empty                                      |

- The value `null` and a missing value are the same.
- On SQL databases `status!=new` leaves out the rows where the field is empty: see [Not equal](/api/filters#not-equal).
- An empty list `status{}` finds nothing, `status!{}` finds everything.

### Combine conditions

| Write                                    | Meaning               |
| ---------------------------------------- | --------------------- |
| `status=new&quantity>2`                  | and                   |
| `status=shipped^quantity>3`              | or                    |
| `!(status=new)`                          | not                   |
| `(status=new^status=shipped)&quantity>3` | parentheses, as usual |

`&` binds more strongly than `^`: `a=1^b=2&c=3` means `a=1`, or both `b=2` and `c=3`.

### Quote special characters {#quotes}

A value may be written without quotes when it has only the letters a to z and A to Z, digits, `_`, `.`, `+`, spaces, and hyphens inside a word: `status=in-progress`, `day=2026-01-01`. Everything else needs single quotes:

```http
GET /customers/query?email='ada@example.com'
GET /customers/query?address.city{'Washington, D.C.',Rome}
```

Without them the answer is a `400` with `Malformed query string`. In a quoted value, write `\'` for a quote and `\\` for a backslash. This function quotes and encodes a text for a URL:

```ts
const quote = (text: string) => encodeURIComponent(`'${text.replace(/[\\']/g, "\\$&")}'`);

const url = `/customers/query?name=${quote("O'Hara")}`;
```

Do not build the URL with `URLSearchParams`: it writes a space as `+`, and here a `+` is a plus.

The rules for quotes are for `/query`, `/pages` and `/geo`. In `/one?email=ada@example.com` the text is taken as it is, and so is the text of `$search`.

### Fields of a nested object

Write the path with dots: `address.city=Berlin`. That works in `$sort` and `$select` too. What is possible depends on how the object is stored:

| Stored as                                          | With a dotted path                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| columns, the normal case                           | filter, sort and select                                                                                                   |
| `@db.json`, or a list of objects                   | a `400` on SQL databases; `$exists=prefs` works for the whole field. On MongoDB and in memory you can filter by the parts |
| `@db.encrypted`                                    | a `400`                                                                                                                   |
| a [relation](/relations/), such as `customer.name` | a `400`. Use [`$some`](#relational-predicates) to filter, [`$with`](./advanced) to load                                   |

### Patterns {#pattern-matching-regex}

`product~=/^Green/i` is a regular expression with its flags. It works on texts and on whole numbers: `id~=/^29/` finds 29 and 2946.

How much of the language you can use depends on the database. SQLite knows `^`, `$`, `.`, `.*` and escaped characters, and answers anything else, such as `a|b`, with a `400`. On SQL Server, a pattern that a `LIKE` cannot express needs [SQL Server 2025 or Azure SQL](/adapters/mssql#regex), else it is a `400` too. SQLite and MySQL do not look at the flag `i`. See [What Differs Between Databases](/adapters/differences).

## Values and types {#type-coercion}

The server knows the type of each field and refuses a value that does not fit, with a `400` that names the field:

| Field                                   | Write                                    | Refused                   |
| --------------------------------------- | ---------------------------------------- | ------------------------- |
| number                                  | `price=12.5`                             | `price=high`              |
| whole number                            | `quantity=2`                             | `quantity>2.5`            |
| [`decimal`, `long`](/api/exact-numbers) | `price>12.50`, compared exactly          | `big=1.5` for a `long`    |
| timestamp                               | milliseconds: `createdAt>=1767225600000` | `createdAt>='2026-01-01'` |
| boolean                                 | `true`, `false`, `1`, `0`                | `gift=yes`                |
| text                                    | `status=new`                             |                           |

A text that looks like something else needs quotes when its exact form counts: `version='1.0'` is the text, `version=1.0` becomes `1`. The same goes for the texts `'null'` and `'true'`. All rules are in [Filter Values](/api/filter-values).

## Filter by related rows {#relational-predicates}

`$some` finds rows that have a matching related row, `$none` those that have none:

```http
GET /orders/query?customer=$some(address.city=Berlin)
GET /customers/query?orders=$some(status=new&quantity>2)
GET /customers/query?orders=$none()
```

"Orders from customers in Berlin", "customers with a large new order", "customers without any order".

The model must allow it, because the answer says something about the related rows:

```atscript
@db.rel.to
@db.rel.filterable
customer: Customer
```

- Inside the parentheses stand fields of the related table, and all operators of this page.
- `$some()` means "has any", `$none()` "has none". For "not", write `$none(…)` or `!(customer=$some(…))`.
- They can be nested, one relation per level: `customer=$some(orders=$some(quantity>5))`. At most 3 levels, and at most 8 of them in one request.
- They work in the filter of `$with` too, but never in `$having`, and not to name a row in `/one` or `DELETE`.

What a caller may ask this way is in [Permissions](./permissions#relational-predicates). The same filters in your own code: [Filter by Related Rows](/api/related-filters).

## Sort

```http
GET /orders/query?$sort=status,-quantity
```

By status, then by quantity from high to low. Rows that are equal in all these fields come in the order of their key, so the order is always the same.

### Empty values first or last {#sort-nulls}

`$sort=shippedAt:last` puts the rows without a value at the end, `:first` at the beginning, in both directions (`-shippedAt:last`). Without it the model decides with [`@db.sort.nulls`](/api/sort-and-page), otherwise the database. It is written only like this: `$nulls` is no parameter.

## Pages {#page-pagination-page-size}

|                 | `/pages`                                                    | `/query`                                         |
| --------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| Write           | `$page=2&$size=20`                                          | `$skip=20&$limit=20`                             |
| Without it      | page 1, 10 rows                                             | from the start, 1,000 rows; totals have no limit |
| Without `$sort` | in the order of the key; a view without `@meta.id` has none | in no certain order                              |
| Answers with    | rows and the number of all rows                             | rows                                             |

`$limit=0` gives no rows. An empty `$limit=` counts as not given. A search comes in the order of its relevance.

There is no highest `$limit` or `$size`. How to set one is in [Permissions](./permissions#limit-the-size).

## Choose fields {#projection-select}

```http
GET /orders/query?$select=product,quantity
GET /customers/query?$select=-address
```

The first answers with these fields only, the second with all but one. You cannot mix both forms: that is a `400`.

- The [key always comes along](./crud#read-response-baseline).
- `address` selects the whole object, `address.city` one part of it. A `@db.json` field can only be selected as a whole on SQL databases.
- Fields of related rows are chosen in `$with`: `$with=customer($select=name)`.
- An unknown field is a `400`. A [write-only field](./write-only) is left out without an error.

## Count

`$count` answers with the number of matching rows instead of the rows:

```http
GET /orders/query?status=new&$count
```

::: warning `$search` on a table that cannot be searched
It is ignored, and the answer has **all** rows. Look at `searchable` in [`/meta`](./meta), or add [a text index](/search/) or [`@db.column.searchable`](/search/fallback).
:::

## A query too long for a URL {#long}

Servers and proxies refuse a long URL, often from about 8,000 characters. A filter with hundreds of ids gets there. Send the same text in the body of a `POST` to the same path:

```http
POST /orders/query
Content-Type: application/json

{ "q": "id{17,23,42}&$sort=-id&$limit=10" }
```

`/pages` and `/geo` take it too, and so do the [lists of values](./dictionaries). The answer is the one of the `GET`, because the server runs the `GET` route for it: your [permissions](./permissions), guards and overridden methods count without a change. The [HTTP client](./client#query) switches to `POST` by itself.

- **The body may have up to 1 MB.** A longer one is a `413`. More than 5,000 conditions or 30,000 values are a `400`.
- **The whole query stands in the body.** Write `#` as `%23`, as in a URL. A plain `#`, a line break or a query in the address of the `POST` is a `400`.
- **A `POST` route of your own at the same path stays.** The controller then reads by `GET` only, and the client keeps to that.
- **A guard of your own that refuses every `POST`** to users who may only read refuses these too. Let `POST` pass for `/query`, `/pages` and `/geo`: they change nothing.
- **Interceptors of the app and of the class run twice**, for the `POST` and for the `GET`. A rate limit counts two requests. An interceptor that puts every answer into an object of its own must leave these out, or it does so twice.

## Next steps

- [Load Related Rows](./advanced) with `$with`
- [Totals in the URL](./aggregates): totals per group
- [Query Parameters](./query-parameters): all of them in one table

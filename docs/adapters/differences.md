---
description: "Where the same model and the same query give another result: text, order, filters, stored values, writes and search on SQLite, PostgreSQL, MySQL, MongoDB and in memory."
---

# What Differs Between Databases

Your models and queries stay the same on every database. Some results do not. Read this page when your tests run on another database than your app, or before you move to another one.

::: tip Test on the database that you use
SQLite in memory is fast and good for most tests. Run at least the tests about unique text, search and transactions on the real one. Memory is the farthest from all others.
:::

## Text {#text}

| Without annotations                             | SQLite    | PostgreSQL                                 | MySQL     | MongoDB   | Memory    |
| ----------------------------------------------- | --------- | ------------------------------------------ | --------- | --------- | --------- |
| `tea` is equal to `Tea`                         | no        | no                                         | **yes**   | no        | no        |
| `cafe` is equal to `café`                       | no        | no                                         | **yes**   | no        | no        |
| `tea` is equal to `tea` with a space at the end | no        | no                                         | **yes**   | no        | no        |
| `$regex: "^t"` finds `Tea`                      | **yes**   | no                                         | **yes**   | no        | no        |
| `$regex: "[ab]"`                                | **`400`** | yes                                        | yes       | yes       | yes       |
| `$sort` of `b`, `A`, `a`, `Z`                   | `A Z a b` | `a A b Z`, by the [locale](/api/collation) | `A a b Z` | `A Z a b` | `A Z a b` |

This applies to unique indexes and keys too: on MySQL, a second customer with the id `A` is a `CONFLICT` if there is an `a`. Set it in the model with [`@db.column.collate`](/api/collation). In memory this annotation does nothing.

## Order and empty values {#order}

|                                                                  | SQLite, MySQL                 | PostgreSQL                         | MongoDB, Memory                 |
| ---------------------------------------------------------------- | ----------------------------- | ---------------------------------- | ------------------------------- |
| Empty values in an ascending [`$sort`](/api/sort-and-page#nulls) | first                         | **last**                           | first                           |
| `{ note: { $ne: "x" } }` finds rows without a note               | no                            | no                                 | **yes**                         |
| A field without a value reads as                                 | `null`                        | `null`                             | not there, `undefined`          |
| Rows without `$sort`                                             | often in the order of the key | **a changed row moves to the end** | often in the order of insertion |

No database promises an order without `$sort`.

## Stored values {#values}

| You write                                                        | SQLite      | PostgreSQL                            | MySQL                                          | MongoDB   | Memory    |
| ---------------------------------------------------------------- | ----------- | ------------------------------------- | ---------------------------------------------- | --------- | --------- |
| `"12.50"` into a [`decimal`](/api/exact-numbers): you read       | `"12.5"`    | `"12.50"`                             | `"12.50"`                                      | `"12.50"` | `"12.50"` |
| `"9.005"` into a `decimal` without a precision                   | `"9.005"`   | **`"9.01"`**                          | **`"9.01"`**                                   | `"9.005"` | `"9.005"` |
| `"12345678901"` into the same field                              | stored      | **`400`**                             | **`400`**                                      | stored    | stored    |
| more than 15 digits into a `decimal`                             | **rounded** | exact                                 | exact                                          | up to 34  | exact     |
| milliseconds into a date with `@db.default.now`                  | stored      | stored                                | **[cut off](./mysql-time#fractional-seconds)** | stored    | stored    |
| a time before 1970 or after 2038 into such a date                | stored      | stored                                | **`400`**                                      | stored    | stored    |
| a text key of more than 255 characters                           | stored      | **`400`**, or set `@expect.maxLength` | **`400`**, or set `@expect.maxLength`          | stored    | stored    |
| two texts with the same first 255 characters into a unique field | stored      | stored                                | **[`CONFLICT`](./mysql-schema#unique-text)**   | stored    | stored    |
| the character `\0` in a text                                     | stored      | **`400`**                             | stored                                         | stored    | stored    |

## Filters {#filters}

| Filter                                                           | SQLite, PostgreSQL, MySQL | MongoDB, Memory |
| ---------------------------------------------------------------- | ------------------------- | --------------- |
| by a field inside [`@db.json`](/api/storage), `"settings.theme"` | **`400`**                 | yes             |
| by an item of a [list](/api/list-filters), or by `$size`         | **`400`**                 | yes             |

## Writes and transactions {#writes}

|                                                                                 | SQLite              | PostgreSQL                                 | MySQL                               | MongoDB                                              | Memory            |
| ------------------------------------------------------------------------------- | ------------------- | ------------------------------------------ | ----------------------------------- | ---------------------------------------------------- | ----------------- |
| An error in a [transaction](/api/transactions) undoes everything                | yes                 | yes                                        | yes                                 | only with a replica set                              | **no**            |
| An error that you catch inside the transaction                                  | it goes on          | **the next call and the transaction fail** | it goes on, except after a deadlock | **the function starts again**, for up to two minutes | it goes on        |
| Two transactions at the same time                                               | one after the other | yes                                        | yes                                 | yes                                                  | nothing is undone |
| [`lock`](/api/locking-reads) when reading                                       | no effect           | yes                                        | yes                                 | **refused**                                          | one lock for all  |
| [`isolation: "serializable"`](/api/isolation)                                   | always              | yes                                        | yes                                 | **refused**                                          | no effect         |
| [`noAction`](/relations/referential-actions): delete a row that others refer to | refused             | refused                                    | refused                             | **deleted**                                          | **deleted**       |
| `setDefault` in such a rule                                                     | yes                 | yes                                        | **no**                              | yes                                                  | yes               |

## Text search {#search}

|                              | SQLite     | PostgreSQL | MySQL       | MongoDB     | Memory    |
| ---------------------------- | ---------- | ---------- | ----------- | ----------- | --------- |
| `green tea` finds texts with | both words | both words | one of them | one of them | no search |
| `cup` finds "cups"           | no         | yes        | no          | yes         |           |

Set [the language and the way of matching](/search/languages) in the model to come closer. MySQL cannot do the second row.

## Next steps

- [Choose a Database](./): what each database can do
- [Compare Text](/api/collation)
- [Exact Numbers](/api/exact-numbers)

---
outline: deep
description: Reference for writes with related rows - what counts as a level, maxDepth, which keys can be used, what is checked and when, and the error codes.
---

# Nested Write Rules

These rules hold for every write that contains related rows: insert, replace and patch. The guides are [Write Related Rows](/relations/deep-operations) and [Patch Related Rows](/relations/patches).

## Levels {#levels}

[`@db.depth.limit`](/relations/deep-operations#depth-limit) on the table that you write says how many levels are allowed. Without it, the number is 0. The limits of the tables below do not count.

| In the payload                                                                       | A level?                              |
| ------------------------------------------------------------------------------------ | ------------------------------------- |
| a list of related rows (`items`)                                                     | yes                                   |
| many-to-many (`labels`): an entry creates or changes a label                         | yes                                   |
| many-to-many: all entries only link or unlink                                        | no, and nothing below them is counted |
| the one related row (`customer`), in your own code                                   | no, and nothing below it is counted   |
| the one related row, in a request to the REST API, or with `{ countToLevels: true }` | yes                                   |

Levels add up on the way down. The error names the relation where the limit is crossed: `Nested write depth 2 exceeds declared @db.depth.limit 1 at 'items[0].product'`.

An entry only links if it has the key of the label, and

- stands in an insert or in `$insert`, where its other fields are ignored,
- stands in a replace or in `$replace`, and has no other field,
- stands in `$remove`.

### `maxDepth`

A second limit belongs to the call. It counts every level, also the one related row, and is 3 unless you say otherwise:

```ts
await orders.insertOne({ items: [{ quantity: 1, productId: 1 }] }, { maxDepth: 1 });
```

Both limits apply. So a larger `@db.depth.limit` needs a larger `maxDepth` in your calls. The REST API always uses 3.

## Keys

- **On insert, keys between the rows are filled in.** A value in the payload for such a key is overwritten: the `orderId` of an item is always the key of its order.
- **Insert works with all kinds of keys**: generated ones, unique fields, and keys of several fields.
- **Replace and patch reach a list only through a foreign key of one field to the primary key.** Other keys are refused with `INVALID_QUERY`. A patch cannot change the one related row behind a key of several fields either.
- **Keys are compared as the database does it.** If it ignores case, as MySQL and SQL Server do by default, `"ABC"` finds the row `"abc"`.
- **A related table without a primary key** takes no `$remove`. Send the rest of the list with `$replace`.

## New rows in a patch

A row that a patch creates may bring its one related row, for example an item with a new product. It cannot bring lists of its own. Write those in a second call.

## What is checked

- **The rules of the model** are checked for the related rows too.
- **`guard`, `check` and `isFieldVisible`**, the [options of a write](/api/write-guards), are for the row itself only. They do not see the related rows.
- **Hooks of the REST controllers** for the related tables do not run ([what to do](/relations/deep-operations#depth-limit)).

## All or nothing

The call checks the whole tree before the first write, and writes it in one [transaction](/api/transactions). If you have already started one, it takes part in it.

Tables in memory, and MongoDB without a replica set, have no transactions. There, one mistake can leave a part of the rows written: a foreign key to a missing row, in a table that the same call also writes to. It is found only while writing, because an earlier part of the call could have created the row.

## Errors {#errors}

| Code                    | Cause                                                                                                                                            | REST |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| `DEPTH_EXCEEDED`        | more levels than `@db.depth.limit` or `maxDepth` allows                                                                                          | 400  |
| `NAV_PATCH_PLAIN_VALUE` | a patch has a plain array instead of [operators](/relations/patches)                                                                             | 400  |
| `NAV_NULL`              | a relation field is `null`. To remove the customer, write `customerId: null`                                                                     | 400  |
| `FK_VIOLATION`          | a key names a row that does not exist, or a patch changes the related row and there is none                                                      | 400  |
| `INVALID_QUERY`         | an entry without the key that it needs, a relation that cannot be written this way, or a patch that changes `customerId` and `customer` together | 400  |
| `NOT_SUPPORTED`         | `$remove` in a table without a primary key                                                                                                       | 400  |
| `CONFLICT`              | the related row belongs to another row, a label is not linked, a link exists already, or somebody changed a row at the same time                 | 409  |

`NAV_PATCH_PLAIN_VALUE` and `NAV_NULL` are codes of the entries in a `ValidatorError`. The others are codes of a `DbError`. For all codes, see [Errors](/http/errors).

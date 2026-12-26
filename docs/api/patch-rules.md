---
description: Reference for patches - where counters, list operators and the merge strategy work, the limits of a counter, what updateMany does with them, two patches at the same time, and the types.
---

# Patch Rules

The rules behind [Change Parts of a Row](/api/update-patch) and [Change Items of a List](/api/array-patches). They hold for `updateOne`, `bulkUpdate`, `updateMany` and `PATCH` over HTTP, on every database.

## What works where {#places}

| The field stands                                              | `$inc`, `$dec`, `$mul`        | `merge` on an object | List operators |
| ------------------------------------------------------------- | ----------------------------- | -------------------- | -------------- |
| at the top of the row                                         | yes                           | yes                  | yes            |
| in an object with `merge`                                     | yes                           | yes                  | yes            |
| in an object without it                                       | no                            | yes                  | yes            |
| in an item of a list                                          | no                            | no                   | no             |
| in a `@db.json` or `@db.encrypted` object, or on such a field | no                            | no                   | no             |
| in a union such as `Card \| Bank`, or in a tuple              | no                            | no                   | no             |
| in the one related row, such as `customer`                    | by the rules of its own table | the same             | the same       |

A refused operator is a `ValidatorError` at the path of the field. The codes are `FIELD_OP_CONTEXT` for `$inc` and the like, `ARRAY_OP_ON_JSON` for a list in or on a JSON or encrypted field, and `TYPE_ARRAY` for a list elsewhere. In a union the code is `UNION`, and the reason stands in `details`.

## Limits of a number {#limits}

`$inc`, `$dec` and `$mul` respect `@expect.min`, `@expect.max`, `@expect.exclusiveMin` and `@expect.exclusiveMax`, and the ranges of types such as `number.int.positive` or `number.int.uint8`. The new number exists only in the database, so the write reaches only the rows whose result is allowed.

| Case                                          | What happens                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| the result is outside of a limit              | `ValidatorError` with the limit, such as `FIELD_OP_MAX`. The row stays as it was               |
| there is no such row                          | `matchedCount` is 0                                                                            |
| the version in `$cas` is old                  | `matchedCount` is 0, whatever the result would be                                              |
| the field is empty                            | it counts as 0, and the result is checked too                                                  |
| `updateMany`, and one row would leave a limit | the call is refused, and no row is changed                                                     |
| `bulkUpdate`, and one row would leave a limit | the call is refused with the position of the row, as in `[1].stock`. The transaction is undone |

- **The whole result counts**, not the direction. If a stored `-5` is below `@expect.min 0` already, `$inc(1)` is refused, and `$inc(5)` works.
- **Without transactions**, in memory and on a MongoDB that is no replica set, a refused `bulkUpdate` keeps the rows that it changed before.
- **A row that changes during an `updateMany`** and would leave a limit now makes the call fail with `CONFLICT`. Try it again.
- **Speed:** `updateOne` stays one statement. `updateMany` reads twice before it writes, and MongoDB sends such rows of a `bulkUpdate` one by one. Fields without a limit cost nothing.

## Where a merge applies {#where-merge-applies}

`@db.patch.strategy 'merge'` works where a patch can reach the object field by field. Where a value is stored as a whole, the object must be complete, and it is written as you send it.

The same type can stand in both kinds of places:

```atscript
// src/customer.as
interface Contact {
    @db.patch.strategy 'merge'
    place?: {
        city: string
        street: string
        floor?: number
    }
}

@db.table 'customers'
export interface Customer {
    @meta.id
    id: number

    home?: Contact

    @db.json
    work?: Contact

    earlier?: Contact[]
}
```

```ts
const place = { city: "Rome" };
await customers.updateOne({ id: 1, home: { place } }); // street and floor stay
await customers.updateOne({ id: 1, work: { place } });
// ValidatorError: work.place.street: Expected string, got undefined
```

- **A field of type `T | null`** counts as a `T`: `merge` works there.
- **On a list**, `merge` works for one level: the fields of the item are merged, an object inside the item is replaced.
- **The compiler refuses the annotation** where it can never work: together with `@db.json` or `@db.encrypted`, or written directly inside a list item. If it comes along with a type, as `Contact` above, it is ignored there.

## What a patch makes of an object {#objects}

| In the patch                                            | Object without `merge`                         | Object with `merge`                                                                          |
| ------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| a field with a value                                    | set                                            | set                                                                                          |
| a required field is left out                            | the patch is refused                           | it keeps its value                                                                           |
| an optional field is left out                           | cleared                                        | it keeps its value                                                                           |
| a field that is `undefined`                             | the same as left out                           | the same as left out                                                                         |
| a [`@db.writeOnly`](/http/write-only) field is left out | it keeps its value                             | it keeps its value                                                                           |
| `{}`                                                    | all fields cleared, refused if one is required | nothing changes                                                                              |
| `null`                                                  | the whole object is cleared                    | the whole object is cleared                                                                  |
| the stored object is `null`                             | the new object is stored                       | the sent fields are stored, [required ones may be missing](/api/update-patch#merge-strategy) |

A cleared field reads as `null` on SQL databases. On MongoDB and in memory it can be missing instead.

## Lists in `updateMany` {#update-many}

Every row gets the result of its own list, as with `updateOne`:

```ts
await products.updateMany(
  { price: { $lt: 10 } },
  { tags: { $insert: ["cheap"], $remove: ["premium"] } },
);
```

MongoDB does this in one statement. The other databases read the lists of the matching rows, and write **each row with a statement of its own**, all in one transaction. So for many rows:

- work [in steps](/api/bounded-writes), so that the transaction stays short,
- the table needs a primary key. Without one the call is refused with `INVALID_QUERY`; use `updateOne` with a unique field.

`$replace` and plain values need none of this.

## Two patches at the same time {#read-modify-write}

- **`$inc`, `$dec`, `$mul`**: both count.
- **List operators**: both are applied, one after the other. The row is locked while its list is read and written.
- **Plain values**: the last one wins. To notice that somebody was faster, use a [row version](/api/versioning).

A stored value that is no list, for example after a change with SQL of your own, makes a list operator fail with `its stored value is not an array`. Nothing is written then.

## Types {#typed-operators}

The type of a patch is `DbPatch<Product>`, and it accepts:

- the operators on fields of type `number` and on lists,
- incomplete objects under `merge`,
- `$cas` for a [row version](/api/versioning).

An operator on another field is a type error, such as `{ name: { $inc: 1 } }`. The type cannot see that a list has `@db.json`: this is refused when the call runs. Inserts take no operators.

In your own signatures, `TDbFieldOp` is the type of `$inc(1)`, and `TDbArrayOps<string>` the type of the operators for a list of texts. Both come from `@atscript/db`.

## Next steps

- [Change Parts of a Row](/api/update-patch)
- [Change Items of a List](/api/array-patches)
- [Nested Write Rules](/relations/nested-write-rules): patches with related rows

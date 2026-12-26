---
description: "Values for fields that an insert leaves out: fixed values, counters, UUIDs and the current time, and when they are filled."
---

# Defaults

A default is the value of a field that you leave out:

```atscript
// src/shop.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.default 'new'
    status: 'new' | 'paid' | 'shipped'

    @db.default.uuid
    token: string

    createdAt: number.timestamp.created

    note?: string
}
```

```ts
import { Order } from "./shop.as.js";

const orders = db.getTable(Order);
const { row } = await orders.insertOne({}, { returning: true });
// {
//   id: 1,
//   status: "new",
//   token: "44f1c3dc-f29f-4ad8-919c-bf9bdae7279b",
//   createdAt: 1798157161115,
//   note: null,
// }
```

A value that you send wins over the default. `null` is a value too: `{ status: null }` is refused here. `undefined` counts as left out. A field with a default needs no `?` for inserts.

[`@meta.default`](https://atscript.dev/packages/typescript/create-data#write-defaults-and-examples) is something else: the value that a new form starts with. The database does not know it, and a form does not show the `@db.default`: see [Fields That the Database Fills](https://ui.atscript.dev/forms/optional-fields#fields-the-database-fills).

## Fixed values {#static-defaults}

`@db.default` takes a text, a number, `true` or `false`:

```atscript
@db.default 'new'
status: string

@db.default 0
points: number

@db.default 9.99
fee: decimal

@db.default false
gift: boolean
```

Write any other value as JSON in quotes:

```atscript
@db.default '[]'
tags: string[]

@db.default '{"theme":"light"}'
@db.json
settings: { theme: string }
```

- The compiler refuses a number or a boolean that does not fit the field. It does not check the text in quotes: with `'[oops'` on a list, every insert fails.
- Write whole numbers beyond 2⁵³ in quotes, for example for a [`long`](/api/exact-numbers).
- [`@normalize.lowercase`](/api/normalization) and the other normalizers apply to the default too.

## Generated values {#generated-defaults}

| Annotation                            | Value                                                          | Type of the field                    |
| ------------------------------------- | -------------------------------------------------------------- | ------------------------------------ |
| `@db.default.increment`               | 1, 2, 3 …, or from a start value: `@db.default.increment 1000` | `number`, or `long` for `"1"`, `"2"` |
| `@db.default.uuid`                    | a random UUID (version 4)                                      | `string`                             |
| `@db.default.now`                     | the time of the insert, in milliseconds since 1970             | `number`                             |
| `@db.default.now`                     | the time as text, `"2026-12-25T00:52:06.717Z"`                 | `string`                             |
| [`@db.default.store`](#default-store) | what the database or service behind your own adapter assigns   | any single value                     |

Use `@db.default.increment` for the primary key. On another field the compiler warns, because a database counts up only its key. On SQL Server, sync refuses such a table: see [Counted keys](/adapters/mssql-schema#increment).

### Time of creation {#semantic-types}

`number.timestamp.created` is a timestamp with `@db.default.now` built in. It has one more rule: at the top of the table, **no later write changes it**, neither an update nor a replace.

`number.timestamp.updated` is set by every update as well: see [Update Time and Change Counter](/api/update-stamps).

Timestamps are numbers, so they pass through JSON unchanged. `new Date(order.createdAt)` makes a date of them. On MySQL such a column keeps [whole seconds](/adapters/mysql-time) unless you say otherwise.

A type taken from another field, `createdAt: Order.createdAt`, brings the type but not the default.

## When defaults are filled {#when}

| Write                          | Fields that you leave out                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `insertOne`, `insertMany`      | get their default                                                                                         |
| `replaceOne`, `replaceMany`, … | **get their default again**, also a new UUID. To keep the stored value, see [Replace a Row](/api/replace) |
| `updateOne`, `updateMany`, …   | stay as they are                                                                                          |

**In nested objects** a default is filled only if you send the object. Without an `audit` object, there is no `audit.at` either:

```atscript
audit?: {
    by: string

    @db.default.now
    at: number.timestamp
}
```

- In a list of objects, each item gets its defaults.
- An update does not fill them. `updateOne({ id: 1, audit: { by: "Eve" } })` and an item that you add to a list are refused with `audit.at: Expected number, got undefined`. Send the value in these cases.
- In a union of several objects and in a tuple, defaults are not filled. The field is required there.

Rows that exist when you add a field with a default: see [Add a field](/sync/change-fields#add-a-field).

## Values from your own store {#default-store}

`@db.default.store` is for [your own adapter](/adapters/creating/values#nativedefaultfns), for example over a service that numbers its orders itself:

```atscript
@meta.id
@db.default.store
orderNo: string
```

An insert may leave out the field, and `insertedId` holds the value that the service assigned. If you send a value, the adapter receives it. The databases on this site do not support it: every use of such a table fails with `field "orderNo" is a @db.default.store; the … adapter does not list "store" in nativeDefaultFns()`.

It stands on a single value, not inside a list or a `@db.json` object, and not together with another default, `@db.column.version`, `@db.onUpdate.inc`, `@db.column.derived` or `@db.encrypted`.

## Next steps

- [Update Time and Change Counter](/api/update-stamps)
- [Create-Only and Update-Only Fields](/api/write-lifecycle)
- [Insert, Update, Delete](/api/crud)

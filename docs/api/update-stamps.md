---
description: "Let every update set the time of the last change, and count the changes of a row, without a field in the payload."
---

# Update Time and Change Counter

Two kinds of fields change by themselves whenever a row is written:

```atscript
// src/shop.as
@db.table 'products'
export interface Product {
    @meta.id
    id: number

    name: string

    price: number

    createdAt: number.timestamp.created

    updatedAt: number.timestamp.updated

    @db.onUpdate.inc
    changes: number.int
}
```

```ts
const product = { id: 1, name: "Green tea", price: 12 };
await products.insertOne(product); // changes: 0, updatedAt: the time of the insert
await products.updateOne({ id: 1, price: 13 }); // changes: 1, updatedAt: now
await products.updateOne({ id: 1 }); // nothing to write: both stay
```

## Time of the last change {#on-update}

`number.timestamp.updated` is short for a timestamp with two annotations:

```atscript
@db.default.now
@db.onUpdate.now
updatedAt: number.timestamp
```

The first one sets the time when the row is inserted, the second one with each later write. If you want to see only later changes, use the second one alone and make the field optional:

```atscript
@db.onUpdate.now
editedAt?: number.timestamp
```

- **Nobody can set it with an update or a replace.** A value in the payload is ignored, so a client cannot fake it.
- **An insert keeps a value that you send**, for example in an import. If clients must not choose it, remove it in [`onWrite`](/http/write-hooks#onwrite).
- All rows of one `updateMany()` get the same time.
- It is the clock of your server, in milliseconds. On MySQL the column keeps [whole seconds](/adapters/mysql-time) unless you say otherwise.

The field must be a `number`. The compiler refuses the annotation on the primary key, the version field, and encrypted or derived fields.

### In nested objects and lists

`audit.updatedAt` is set when a write contains `audit`. In a list of objects, every item that you add or change with an [array operator](/api/array-patches) gets the time.

- Give such a list a key with `@expect.array.key`. Without a key, items are compared as a whole, and the new time makes each of them different: `$upsert` always adds the item.
- In a tuple and in a union of several objects the field is not set. There it is a normal, required field.

## Count the changes {#on-update-inc}

`@db.onUpdate.inc` starts at 0 and adds 1 with each write of the row. Use it to find out whether a row has changed since you read it: two changes in the same millisecond have the same time, but never the same count.

- The database adds the 1 itself, so writes at the same time are all counted.
- A value in an update or a replace is ignored. An insert keeps a value that you send.
- When you add the field to a table with rows, they start at 0.
- It is a required whole number at the top of the table, `number.int`, without a default.

It does not protect against overwriting the change of somebody else. That is what [row versions](/api/versioning) with `$cas` are for.

## Which writes count {#which-writes}

| Write                                                                 | Time and counter                         |
| --------------------------------------------------------------------- | ---------------------------------------- |
| update and replace, of one or many rows, also over HTTP               | change                                   |
| a related row that is [written along](/relations/deep-operations)     | change in that row, if it has the fields |
| [raising a version without a change](/api/version-touch)              | change                                   |
| an update without any other field, or with these fields only          | stay                                     |
| SQL of your own, other programs, `ON DELETE SET NULL` by the database | stay                                     |

On MySQL, `@db.mysql.onUpdate "CURRENT_TIMESTAMP"` makes the server set the time for writes from outside too.

::: tip Fields that do not raise the version
An update of only [version-exempt](/api/version-exempt) fields sets the time and the counter, but does not raise the version.
:::

## Next steps

- [Defaults](/api/defaults)
- [Row Versions](/api/versioning)
- [Create-Only and Update-Only Fields](/api/write-lifecycle)

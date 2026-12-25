---
description: Let background values such as a view counter change without raising the row version, so that people who edit the row are not refused.
---

# Fields That Do Not Raise the Version

Every write raises the [version](/api/versioning) of a row. For a counter that changes all the time this is a problem: whoever edits the product in a form is refused, only because somebody looked at it. Mark such a field with `@db.column.version.exempt`:

```atscript
// src/product.as
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.column.version
    version: number.int

    @db.column.version.exempt
    views: number

    @db.column.version.exempt
    tags: string[]
}
```

```ts
import { $inc } from "@atscript/db/ops";

await products.updateOne({ id: 1, views: $inc() }); // the version stays
await products.updateOne({ id: 1, views: $inc(), name: "Tea" }); // the version goes up
```

Only what the patch contains decides. A client cannot switch it on or off.

## When the version goes up {#rules}

| Write                                      | Version                      |
| ------------------------------------------ | ---------------------------- |
| a patch with only exempt fields            | stays                        |
| the same with `$cas`                       | checked, goes up             |
| a patch with any other field               | goes up                      |
| `updateMany`                               | the same rules, for each row |
| `replaceOne`, `bulkReplace`, `replaceMany` | always goes up               |
| a [touch](/api/version-touch)              | always goes up               |

So a form that sends the version is still checked, and a job in the background simply leaves it out. This holds for the [REST API](/http/concurrency) too.

The [update time](/api/update-stamps) is set in each of these writes, and does not count as a change.

## Which fields can have it

- Simple fields, foreign keys, lists, and `@db.json` or `@db.encrypted` fields. A list counts with all its [operators](/api/array-patches).
- **An object**: then all its fields are exempt. You can also mark single fields in it. With the [`merge` strategy](/api/update-patch#merge-strategy), the sent fields decide. Without it, all fields of the object must be exempt, because the write replaces all of them.
- Not a field of the key, the version itself, a relation, a computed field, or something inside a list of objects or a `@db.json` field. The compiler refuses these.

Without a version field in the table the annotation does nothing, and the compiler warns.

::: warning The version no longer stands for the whole row
Do not use it as a key for a cache or as an `ETag` if exempt fields are in the answer. A [change counter](/api/update-stamps) counts every write.
:::

`modifiedCount` can be 0 for such a write on MySQL and MongoDB, when the value was the same already. Look at `matchedCount`.

## Next steps

- [Row Versions](/api/versioning)
- [Update Time and Change Counter](/api/update-stamps)

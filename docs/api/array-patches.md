---
description: Add, change and remove single items of a list that is stored in the row, with $insert, $update, $upsert, $remove and $replace.
---

# Change Items of a List

A list in a patch replaces the stored list. To change only some of its items, use an operator:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { $insert, $remove } from "@atscript/db/ops";
import { Product } from "./product.as.js";

const db = createAdapter("./shop.db");
const products = db.getTable(Product);

// stored: ["tea", "draft"]
await products.updateOne({ id: 1, tags: $insert(["organic"]) }); // ["tea", "draft", "organic"]
await products.updateOne({ id: 1, tags: $remove(["draft"]) }); // ["tea", "organic"]
```

This page is about lists **inside the row**. The items of an order are rows of another table: see [Patch Related Rows](/relations/patches).

```atscript
// src/product.as
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    @expect.array.uniqueItems
    tags: string[]

    variants: {
        @expect.array.key
        sku: string

        color: string
        stock: number.int
    }[]

    @db.patch.strategy 'merge'
    specs: {
        @expect.array.key
        name: string

        value: string
        visible: boolean
    }[]

    changes?: {
        at: number
        text: string
    }[]
}
```

## The operators

| Operator          | What it does                                                                         |
| ----------------- | ------------------------------------------------------------------------------------ |
| `$insert(items)`  | adds the items at the end                                                            |
| `$remove(items)`  | removes the matching items                                                           |
| `$update(items)`  | changes the matching items where they stand. An item without a match changes nothing |
| `$upsert(items)`  | changes the matching items, and adds the others at the end                           |
| `$replace(items)` | sets the whole list, the same as sending it without an operator                      |

The other items keep their order. An empty field counts as `[]`. The functions return plain objects: `$insert(["x"])` is `{ $insert: ["x"] }`.

All items are checked against the model, and [normalized](/api/normalization), as in an insert.

## Which item matches

### Lists of values {#primitive-arrays}

In a list of texts or numbers, an item matches if it is the same value. `$remove(["draft"])` removes every `"draft"`. `$update` has no use here.

With [`@expect.array.uniqueItems`](https://atscript.dev/packages/typescript/validation-rules#unique-items), `$insert` skips a value that is stored already:

```ts
// stored: ["tea", "draft"]
await products.updateOne({ id: 1, tags: $insert(["tea", "gift"]) }); // ["tea", "draft", "gift"]
```

A value that is twice in your own list is refused: `Duplicate items are not allowed`.

### Lists of objects with a key {#keyed-object-arrays}

`@expect.array.key` marks the field that tells the items apart. Then the key is enough to remove an item, and to find the one to change. A form of [Atscript UI](https://ui.atscript.dev/forms/patch-rules#lists) can send such changes by itself:

```ts
import { $insert, $remove, $update, $upsert } from "@atscript/db/ops";

await products.updateOne({
  id: 1,
  variants: $insert([{ sku: "T-100", color: "green", stock: 10 }]),
});
await products.updateOne({
  id: 1,
  variants: $update([{ sku: "T-100", color: "green", stock: 8 }]),
});
await products.updateOne({
  id: 1,
  variants: $upsert([{ sku: "T-250", color: "green", stock: 3 }]),
});
await products.updateOne({ id: 1, variants: $remove([{ sku: "T-100" }]) });
```

- `$insert` skips an item whose key is stored already. It never adds a second one.
- `$update` and `$upsert` **replace** the whole item. Required fields must be there, and an optional field that you leave out is removed. Only [`@db.writeOnly`](/http/write-only) fields are kept. In `$upsert` a required one must be sent all the same.
- A plain list may still contain a key twice: only the operators look at it. Then `$update` changes both items.
- Several fields can be the key together. Then all of them must be equal.

### Lists of objects without a key {#keyless-object-arrays}

Without a key, two items match only if everything in them is equal. The order of the properties does not matter:

```ts
await products.updateOne({ id: 1, changes: $insert([{ at: 1, text: "New photo" }]) });
await products.updateOne({ id: 1, changes: $remove([{ text: "New photo", at: 1 }]) });
```

`$update` changes nothing here. `$insert` adds the item even if an equal one is stored, unless the list has `@expect.array.uniqueItems`.

## Change one field of an item {#merge}

With `@db.patch.strategy 'merge'` on the list, `$update` takes only the key and the fields that change:

```ts
import { $update } from "@atscript/db/ops";

// stored: [{ name: "weight", value: "100 g", visible: true }]
await products.updateOne({ id: 1, specs: $update([{ name: "weight", value: "250 g" }]) });
// now: [{ name: "weight", value: "250 g", visible: true }]
```

`$upsert` keeps the other optional fields too, but its items must be complete, because each could be a new one.

`$inc` and `$dec` do not work inside an item. Send the new number, and protect it with a [row version](/api/versioning) if others may change it too. A stock that is counted often is better kept in a table of its own.

## Several operators {#combine}

Write them into one object. They always run in the order `$remove`, `$update`, `$upsert`, `$insert`:

```ts
await products.updateOne({
  id: 1,
  tags: $insert(["reviewed"]),
  variants: {
    $remove: [{ sku: "OLD" }],
    $update: [{ sku: "T-100", color: "green", stock: 5 }],
    $insert: [{ sku: "T-500", color: "green", stock: 10 }],
  },
});
```

`$replace` stands alone: other operators next to it are ignored.

## Lists inside an object

The operators work there as well: `details: { labels: $insert(["x"]) }`. For the rest of the object, [its own strategy](/api/update-patch#embedded-object-patches) counts. Without `merge` the object is replaced, so its other optional fields are cleared.

## When something is wrong

| Code                   | Cause                                                                        |
| ---------------------- | ---------------------------------------------------------------------------- |
| `ARRAY_OP_ON_JSON`     | the list has `@db.json`, or stands in an object with it. Send the whole list |
| `PATCH_KEY_REQUIRED`   | an item of `$update` or `$remove` has no key                                 |
| `PATCH_FIELD_REQUIRED` | an item of `$update` is not complete, and the list has no `merge`            |
| `FIELD_OP_CONTEXT`     | `$inc`, `$dec` or `$mul` in an item                                          |
| `TYPE_ARRAY`           | neither a list nor one of the five operators, for example `{ $push: ["x"] }` |

A mistake in an item has its place in the path: `variants.$update[0].stock`, but `variants.0.stock` for `$insert` and `$upsert`.

::: tip Large lists on SQL databases
SQLite, PostgreSQL, MySQL and SQL Server store a list as one value. Each change reads the whole list and writes it back, in a transaction that locks the row. Nothing gets lost, but for long lists with many changes a [related table](/relations/) is faster.
:::

## Next steps

- [Patch Rules](/api/patch-rules): lists in `updateMany`, and the exact limits
- [Filter by a List Field](/api/list-filters)
- [Patch Related Rows](/relations/patches)

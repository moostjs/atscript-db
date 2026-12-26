---
description: Count a number up or down without reading it first, and change one field of a nested object while the rest stays.
---

# Change Parts of a Row

`updateOne` sets fields to new values. This page is about finer changes: add to a number, or change a part of a nested object.

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { $dec, $inc } from "@atscript/db/ops";
import { Product } from "./product.as.js";

const db = createAdapter("./shop.db");
const products = db.getTable(Product);

await products.updateOne({
  id: 1,
  name: "Green tea, 100 g", // set
  stock: $dec(2), // 2 less than before
  stats: { sold: $inc(2) }, // the other fields of stats stay
});
```

The product of this page:

```atscript
// src/product.as
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string

    price: number

    stock: number.int

    size?: {
        width: number
        height: number
        depth?: number
    }

    @db.patch.strategy 'merge'
    stats?: {
        views: number
        sold: number
        rating?: number
    }

    @db.json
    options?: {
        color: string
        engraving?: string
    }
}
```

## Count up and down {#field-ops}

| Operator  | What it does                        |
| --------- | ----------------------------------- |
| `$inc(n)` | adds `n`; `$inc()` adds 1           |
| `$dec(n)` | subtracts `n`; `$dec()` subtracts 1 |
| `$mul(n)` | multiplies by `n`                   |

The database calculates. So two calls at the same time never lose a change, which would happen if each of them read the number, added to it and wrote it back.

- The functions come from `@atscript/db/ops`, which also works in a browser. They return plain objects: `$dec(2)` is `{ $dec: 2 }`.
- An empty field counts as 0. `NaN` and `Infinity` are refused.
- They work on fields of type `number`, not on `decimal`, `long` or a text.
- On a whole-number field such as `number.int`, the amount must be a whole number too: `$inc(0.5)` and `$mul(1.1)` are refused with the code `FIELD_OP_NOT_INTEGER`.
- They work in `updateOne`, `bulkUpdate` and `updateMany`, at the top of the row and in an object with the [merge strategy](#merge-strategy).
- On a [foreign key](/relations/foreign-keys), MongoDB and the memory adapter refuse them with the code `NOT_SUPPORTED`: there Atscript DB checks the key before the write, when the result is not known yet.

### Limits {#field-op-limits}

The result must keep the limits of the model, such as `@expect.min 0`, or the call is refused with a `ValidatorError`:

```ts
// stored: { stock: 1 }
await products.updateOne({ id: 1, stock: $dec(2) });
// ValidatorError: stock: The result must be at least 0
```

The codes are `FIELD_OP_MIN`, `FIELD_OP_MAX`, `FIELD_OP_EXCLUSIVE_MIN` and `FIELD_OP_EXCLUSIVE_MAX`; a text that you give the rule in the model replaces the message. The check is part of the write, so two calls at the same time cannot pass a limit together. More about it is in [Patch Rules](/api/patch-rules#limits).

## Nested objects {#embedded-object-patches}

### By default, the object is replaced {#replace-strategy-default}

An object in a patch is the whole new object:

```ts
// stored: { width: 10, height: 20, depth: 5 }
await products.updateOne({ id: 1, size: { width: 12, height: 20 } });
// now: { width: 12, height: 20, depth: null }
```

- Its required fields must be there. `size: { width: 12 }` is refused: `size.height: Expected number, got undefined`.
- An optional field that you leave out becomes empty.
- `$inc` and the others are refused inside, with the code `FIELD_OP_CONTEXT`.

### With `merge`, the rest of the object stays {#merge-strategy}

`@db.patch.strategy 'merge'` on the object changes that. A patch then contains only what changes:

```ts
// stored: { views: 10, sold: 2, rating: 4.5 }
await products.updateOne({ id: 1, stats: { views: $inc(), rating: 4.8 } });
// now: { views: 11, sold: 2, rating: 4.8 }
```

The annotation holds for this one level. An object inside `stats` is replaced again, unless it has the annotation too.

::: warning A patch into an empty object can leave it incomplete
If `stats` is `null`, the patch `{ rating: 5 }` makes it `{ rating: 5 }`, **without** the required `views` and `sold`. Nothing refuses this. Give the object its complete value when you insert the row, or send all required fields when it may be empty.
:::

### `merge` inside a replaced object {#merge-inside-a-replaced-object}

An object with `merge` keeps its other fields even when the object around it is replaced. Assume a field `page` without the annotation, which contains `seo` with it:

```ts
// stored: { title: "Tea", seo: { theme: "dark", lang: "en" } }
await products.updateOne({ id: 1, page: { seo: { theme: "light" } } });
// now: { title: null, seo: { theme: "light", lang: "en" } }
```

`title` is cleared, because `page` is replaced. To clear `seo` as well, leave it out or send `null`. To keep it as it is, send `seo: {}`.

### Secrets inside an object {#write-only-fields}

A field with [`@db.writeOnly`](/http/write-only) is kept when a patch replaces the object around it without naming it, because a client cannot send what it never sees. The same holds for an object that contains such a field: left out, it stays as it is. `null` clears both. If nothing is stored yet, a required write-only field must be sent.

### Where a merge applies {#where-merge-applies}

In the items of a list, in JSON fields and in unions, an object is always written as a whole: see [Patch Rules](/api/patch-rules#where-merge-applies).

## JSON fields {#json-fields}

An object or a list with `@db.json` is stored as one value. You always send it completely, and operators are refused:

```ts
await products.updateOne({ id: 1, options: { color: "blue" } });
// engraving is gone
```

To change only a part, read the row, change the object and write it back. Use a [row version](/api/versioning) when others may do the same. If you need this often, remove `@db.json`: then each field has a column of its own, and `merge` works.

## Lists {#embedded-array-patches}

A list in a patch is the whole new list. To add, change or remove single items, see [Change Items of a List](/api/array-patches).

## Many rows at once {#array-ops-update-many}

`updateMany` takes the same patches. Each row is changed from its own values:

```ts
await products.updateMany({ price: { $lt: 10 } }, { price: $mul(1.1), stock: $inc(10) });
```

How this works for lists is in [Patch Rules](/api/patch-rules#update-many).

## Next steps

- [Change Items of a List](/api/array-patches)
- [Patch Related Rows](/relations/patches): the items of an order, the labels of a product
- [Row Versions](/api/versioning): change a row only if nobody else did meanwhile
- [`PATCH` over HTTP](/http/crud#patch-update)

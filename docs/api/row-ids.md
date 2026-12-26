---
description: Which row an id names - by primary key, by a unique field or by several fields - in findById, updateOne and deleteOne, and how to limit it to the rows of one tenant.
---

# Name a Row

`findById` and `deleteOne` take an id, `updateOne` finds it among the fields that you send. An id can be the primary key or a unique value:

```ts
await customers.findById(1); // the primary key
await customers.findById("ada@example.com"); // the same row: email is unique
await customers.deleteOne("dan@example.com");
await customers.updateOne({ email: "bob@example.com", name: "Robert" });
```

The examples use [the shop](/api/queries#shop). An id that names no row gives `null`, `deletedCount: 0` or `matchedCount: 0`, and is no error. The value `null` never names a row.

| Call                             | Finds the row by                                                   |
| -------------------------------- | ------------------------------------------------------------------ |
| `findById(id)`, `deleteOne(id)`  | primary key, then each unique index                                |
| `updateOne(patch)`, `bulkUpdate` | the primary key if the patch contains it, otherwise a unique index |
| `replaceOne(row)`, `bulkReplace` | the primary key only                                               |

A patch without any of them is refused: `Missing primary key field "id" in payload`.

## Keys of several fields {#composite}

Mark each field of the key with `@meta.id`. The id is then an object:

```atscript
// src/price.as
@db.table 'product_prices'
export interface ProductPrice {
    @meta.id
    productId: number

    @meta.id
    currency: string

    price: number
}
```

```ts
import { ProductPrice } from "./price.as.js";

const prices = db.getTable(ProductPrice);

const { insertedId } = await prices.insertOne({ productId: 1, currency: "EUR", price: 12 });
// { productId: 1, currency: "EUR" }

await prices.findById({ productId: 1, currency: "EUR" });
await prices.updateOne({ productId: 1, currency: "EUR", price: 13 });
await prices.deleteOne({ productId: 1, currency: "EUR" });
```

A unique index over several fields works in the same way: `findById({ tenant: "north", slug: "tea" })`. All fields of the key or of the index must be there. If one is missing, `findById` and `deleteOne` find nothing, and `updateOne` and `replaceOne` throw an error that names it.

::: warning Do not let the database count up one part of a key
`@db.default.increment` on one of several key fields works on PostgreSQL, on SQL Server, on MongoDB and in memory. **SQLite stores such rows without a number**, so their key is incomplete. MySQL needs the counted field to be the first one of the key, and `insertMany` does not know the new ids there: `insertedIds` contains `undefined`.
:::

## When an id fits two rows {#id-resolution}

With a text as primary key and another unique text, one value can name two rows:

```atscript
// src/product.as
@db.table 'products'
export interface Product {
    @meta.id
    id: string

    @db.index.unique
    slug: string

    shop: string
}
```

```ts
// rows: { id: "p1", slug: "tea", shop: "north" }, { id: "tea", slug: "pot", shop: "south" }
await products.findById("tea"); // the row with the id "tea": the primary key wins
await products.findById({ slug: "tea" }); // the row p1
```

The primary key is tried first, then the unique indexes. The first match is the row. `deleteOne` follows the same rule and deletes exactly this one row.

If the ids of your URLs are the slugs, say so with [`@db.table.preferredId.uniqueIndex`](/api/tables#preferred-identifier). Then a plain value is compared **only** with this index, and no longer with the primary key.

## Only among some rows: `scope` {#scope}

An id from a client must often be valid only within one tenant or for one customer. `scope` is a filter that the row must match:

```ts
const scope = { shop: "north" };

await products.findOneByRow("tea", { scope }); // the row p1
await products.deleteOne("pot", { scope }); // { deletedCount: 0 }: that row is in the south
```

A row outside the scope behaves as if it did not exist. So `"tea"` finds the row with this slug here, although another shop has a product with the id `"tea"`.

`updateOne` has no `scope`. Check the row in a [guard](/api/write-guards#row-rule), in the same transaction.

If the caller may not even know that a unique field exists, add `isFieldVisible: (field: string) => field !== "slug"`. Ids are then not compared with it.

## From an id to a filter

These methods give you the filter, for a query of your own:

| Method                                | Answer                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `findOneByRow(id, options)`           | the row, or `null`. Takes `scope`, `isFieldVisible`, and `controls` such as `$select`                                  |
| `await resolveRowFilter(id, options)` | a filter for the one row, by its primary key: `{ id: "tea" }`. `null` if the id has the wrong shape                    |
| `resolveIdFilter(id, options)`        | a filter for everything that the id could mean. It can match **two rows**: `{ $or: [{ id: "tea" }, { slug: "tea" }] }` |
| `recordFilter(patch, options)`        | the filter that `updateOne` uses for this patch. Throws `INVALID_QUERY` if there is no key in it                       |

`resolveRowFilter` uses `scope` only to choose between two rows. Its answer can still name a row outside, so combine both: `{ $and: [filter, scope] }`.

## Next steps

- [Insert, Update, Delete](/api/crud)
- [Unique indexes](/api/indexes#unique-index)
- [Read one row over HTTP](/http/crud#get-one)

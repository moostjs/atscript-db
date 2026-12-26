---
description: "Sort rows, place empty values, keep a stable order, and read one page at a time."
---

# Sort and Page

```ts
await orders.findMany({
  controls: {
    $sort: { createdAt: -1 },
    $limit: 20,
    $skip: 40,
  },
}); // the third page of 20, newest orders first
```

`1` sorts upwards, `-1` downwards. With several fields, the first one counts most:

```ts
await orders.findMany({ controls: { $sort: { status: 1, total: -1 } } });
// new: 5 (25), 3 (9) · paid: 4 (40), 1 (24) · shipped: 2 (64), 6 (49)
```

- A field of a nested object is named with dots: `{ "address.city": 1 }`. You cannot sort by an object, a list or a `@db.json` value. An [encrypted](/api/encryption) field answers `ENC_FIELD_SORT`.
- Rows cannot be sorted by a field of a related table. Make a [view](/views/) that has the field.
- **Without `$sort` there is no order.** The database may answer in a different order each time. Only searches have an order of their own.

## Empty values {#nulls}

Where rows without a value go depends on the database:

| `$sort`             | SQLite, MySQL, SQL Server, MongoDB, memory | PostgreSQL  |
| ------------------- | ------------------------------------------ | ----------- |
| `{ shippedAt: 1 }`  | empty first                                | empty last  |
| `{ shippedAt: -1 }` | empty last                                 | empty first |

`$nulls` puts them where you want, in both directions and on every database:

```ts
await orders.findMany({
  controls: { $sort: { shippedAt: -1 }, $nulls: { shippedAt: "last" } },
}); // orders 6 and 2, then those that are not shipped
```

To set it once for a field, write [`@db.sort.nulls 'last'`](/adapters/annotations#db-sort-nulls) in the model. It holds for every query that sorts by the field, until a query says something else.

In the URL it stands behind the field: [`$sort=-shippedAt:last`](/http/query-syntax#sort-nulls).

::: warning It can cost the index
If you ask for what the database does anyway (see the table), `$nulls` costs nothing. The other way round, a large table gets slower:

- PostgreSQL sorts the rows itself, unless an index was made with the same `NULLS FIRST` or `NULLS LAST`.
- MySQL, SQL Server and MongoDB always sort the rows themselves, without an index.
- SQLite still uses the index.

On a required field, `$nulls` is ignored, and the index works as always.
:::

A [custom adapter](/adapters/creating-adapters) may not support `$nulls`. Then it refuses it, and ignores the annotation.

## Rows with the same value {#tie-breaker}

Many orders have the same status. So that they always come in the same order, the primary key, with all its fields, is added at the end of your `$sort`. It takes the direction of your last field:

| You write                  | The database sorts by                  |
| -------------------------- | -------------------------------------- |
| `{ status: 1 }`            | `status`, then `id` upwards            |
| `{ status: 1, total: -1 }` | `status`, `total`, then `id` downwards |

So pages never show a row twice or leave one out, as long as nobody writes in between.

- An index that ends with the primary key, such as status and `id`, serves the whole order.
- Nothing is added when your fields identify a row already: the primary key itself, or a unique index of required fields.
- It holds for `findMany`, `findOne`, `findManyWithCount`, a text search with a `$sort`, and [related rows](/relations/loading#per-relation-controls) with a `$sort`.
- It does not hold for [totals](/api/aggregation), nor for a [view](/views/) without `@meta.id` on one of its own fields.

## Skip and limit

- Both take a whole number from 0. Anything else is refused, also the text `"20"`.
- `$limit: 0` gives no rows. Without `$limit` you get all of them.
- Always sort when you use `$skip`. Without an order, pages can repeat rows.
- For "page 3 of 12", read the page and the number of all rows together with [`findManyWithCount()`](/api/queries#the-methods).

A high `$skip` is slow, because the database reads all the skipped rows. When users only go forward, filter by the last row they saw instead:

```ts
const lastId = 4;
await orders.findMany({
  filter: { id: { $gt: lastId } },
  controls: { $sort: { id: 1 }, $limit: 20 },
}); // orders 5 and 6
```

Over HTTP, [`GET /pages`](/http/query-syntax) takes a page number and always has an order.

## Next steps

- [Choose Fields](/api/select)
- [Load Related Rows](/relations/loading): sort and limit them for each parent
- [Indexes](/api/indexes)

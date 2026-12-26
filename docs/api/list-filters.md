---
description: "Find rows by the elements or the length of a list field on MongoDB and in memory."
---

# Filter by a List Field

A product of [the shop](/api/queries#shop) has `tags: string[]`. On MongoDB and in memory you filter such a field by its **elements**:

```ts
await products.findMany({ filter: { tags: "tea" } }); // Green tea, Black tea
await products.findMany({ filter: { tags: { $in: ["organic", "ceramic"] } } }); // Green tea, Teapot
await products.findMany({ filter: { tags: { $regex: "^org" } } }); // Green tea
await products.findMany({ filter: { tags: { $ne: "tea" } } }); // Teapot, Gift card
```

A row matches when **some** element fits. `$ne` and `$nin` are the opposite: **no** element may fit, so they also find an empty list and a missing one.

::: warning Not on SQL databases
SQLite, PostgreSQL, MySQL and SQL Server store a list as one JSON column. There a list accepts only `$exists`, and everything else is refused with `INVALID_QUERY`. If you need to filter by the elements on SQL, give them a table of their own and use a [filter by related rows](/api/related-filters).
:::

## Length

`$size` compares the number of elements:

```ts
await products.findMany({ filter: { tags: { $size: 2 } } }); // Green tea
await products.findMany({ filter: { tags: { $size: 0 } } }); // Gift card: the list is empty

// for an optional list: empty, or no list at all
await products.findMany({
  filter: { $or: [{ tags: { $size: 0 } }, { tags: { $exists: false } }] },
});
```

- It takes one whole number from 0 to 2147483647, no range.
- A row without the list never matches, not even with `$size: 0`.
- It works on lists only: not on a `db.geoPoint`, and not on a list inside a list of objects.
- There is no way to write it in a URL. Over HTTP, add it on the server, for example in [`transformFilter`](/http/row-access).

## Good to know

- **Compare with one element, never with a whole list.** `{ tags: { $eq: ["tea"] } }` is refused.
- **Each operator is checked on its own.** For a list of numbers, `{ scores: { $gt: 10, $lt: 20 } }` finds `[5, 25]`: 25 is above 10, and 5 is below 20. There is no operator that asks for one element that fits both.
- **Lists of objects:** on MongoDB, `{ "lines.sku": "A1" }` finds the rows where some object of the list has this value. In memory the same filter finds nothing.

## Next steps

- [Filter Rows](/api/filters): all other operators
- [Change Items of a List](/api/array-patches)

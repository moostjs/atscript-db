---
description: "Order of text search results: relevance, weights of fields, your own $sort, and searches without ranking."
---

# Order of Search Results

Without a `$sort`, a [text search](./) returns the best matches first. The database decides what is best, for example by how often the words appear and how long the text is. So the order can differ between databases.

```ts
await products.search("tea", { controls: { $select: ["id", "name"] } });
// [
//   { id: 2, name: "Black tea" },
//   { id: 1, name: "Green tea" },
//   { id: 4, name: "Tea cups" },
//   { id: 3, name: "Teapot" },
// ]
```

The examples use the products of [Text Search](./). Rows with the same relevance come in the order of the primary key, so the pages of a result do not overlap. Only MongoDB Atlas has no fixed order for them. The relevance itself is not in the row.

## Weights {#weights}

The number after the index name says how much a field counts. The default is 1:

```atscript
@db.index.fulltext 'catalog', 3
name: string

@db.index.fulltext 'catalog'
description: string
```

| Database                         | Weights                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------- |
| SQLite, MongoDB                  | used as they are                                                             |
| PostgreSQL                       | only as steps: it knows four levels, the highest weight gets the highest one |
| MySQL, SQL Server, MongoDB Atlas | ignored                                                                      |

## Your own order

With `$sort`, relevance does not matter any more:

```ts
await products.search("tea", { controls: { $sort: { name: 1 }, $select: ["name"] } });
// Black tea, Green tea, Tea cups, Teapot
```

A search often finds a long tail of weak matches. Sorted by date or name, they stand among the good ones. So combine `$sort` with a filter, or with words that [must all be there](./languages#match).

## Numbers come first

If the index has [whole numbers](./numbers) and the search text is a number, the rows found by number come before those found by text. MongoDB Atlas does not do this.

## Without ranking {#unranked}

`$rank: false` finds the same rows, but does not rank them. They come in the order of `$sort`, or of the primary key:

```ts
const candidates = await products.search("tea", {
  controls: { $rank: false, $select: ["id"], $limit: 500 },
});
// ids 1, 2, 3, 4
```

Over HTTP: `?$search=tea&$rank=false`.

- **It makes broad searches on PostgreSQL faster.** To rank, PostgreSQL has to read the text of every match, also of those behind the `$limit`. The index does not help with that.
- On MongoDB Atlas it can be slower: Atlas ranks anyway, and all matches are sorted afterwards.
- Vector and geo searches refuse it, because their order is their result.

## Next steps

- [Search Snippets](./snippets)
- [Languages and Matching](./languages)

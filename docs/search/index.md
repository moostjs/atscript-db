---
description: "Search the words of one or more text fields: declare the index, search in code and over HTTP, filter and page the results."
---

# Text Search

A text search finds rows by the words in their text fields, the best matches first. It needs an index, which you declare in the model:

```atscript
// src/shop.as
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    @db.index.fulltext 'catalog', 3
    name: string

    @db.index.fulltext 'catalog'
    description: string

    category: 'tea' | 'tableware'
}
```

Fields with the same index name are searched together. The `3` is a weight: a word in the name counts three times as much as one in the description ([more](./ranking#weights)). Run [`asc db sync`](/sync/) to create the index, then search:

```ts
const found = await products.search("green tea", {
  controls: { $select: ["id", "name"], $limit: 20 },
});
// [{ id: 1, name: "Green tea" }, { id: 3, name: "Teapot" }]
```

The teapot is found because its description says "one litre of green tea".

## Filter, sort and count

The second argument is a normal [query](/api/queries). Its filter applies in addition to the search:

```ts
await products.search("tea", { filter: { category: "tea" }, controls: { $limit: 10 } });

const page = await products.searchWithCount("tea", {
  filter: { category: "tableware" },
  controls: { $skip: 0, $limit: 1 },
});
page.data.length; // 1
page.count; // 2: all matches
```

- Without `$sort`, the best matches come first. With `$sort` your order wins: [Order of Search Results](./ranking).
- Without `$limit` you get all matches, on MongoDB [at most 1,000](/adapters/mongodb-queries#search-limit).
- An empty text finds nothing.
- [Grouped queries](/api/aggregation) search too: `$search: "tea"` in the controls of `aggregate()` counts only the matches.
- [`$snippet`](./snippets) returns the part of a text where the words are.

## Which words match

The databases differ here. For the search `cups of tea`:

| Database   | All words or any        | Word forms                                   |
| ---------- | ----------------------- | -------------------------------------------- |
| SQLite     | all words must be there | exactly the word: `cup` does not find `cups` |
| PostgreSQL | all                     | English: `cup` finds `cups`                  |
| MySQL      | any of them is enough   | exactly the word                             |
| SQL Server | any                     | exactly the word                             |
| MongoDB    | any                     | English: `cup` finds `cups`                  |

Both can be changed in the model: [Languages and Matching](./languages). Phrases, `*` and alternatives are in [What a Search Term Can Contain](./terms).

A search finds whole words, not parts of words: `pot` is not found in the word "Teapot". To search by parts, see [Search Without an Index](./fallback).

## Over HTTP {#http}

The [REST API](/http/) takes the text as `$search`, on `/query` and `/pages`:

```bash
curl "http://localhost:3000/products/query?\$search=green+tea&\$select=id,name"
```

```json
[
  { "id": 1, "name": "Green tea" },
  { "id": 3, "name": "Teapot" }
]
```

Filters, `$sort`, `$select` and paging work as [always](/http/query-syntax). `$count=true` answers the number of matches. An empty `$search=` is no search: you get all rows.

::: warning A table without a search ignores `$search`
If the table has neither a text index nor a field with [`@db.column.searchable`](./fallback), `/query?$search=tea` returns **all rows**, not an error. This also happens on the memory database, which has no text index. The method `search()` does refuse it: `Table "products" has no text search index`.
:::

## Several indexes {#target-an-index}

Fields with different index names are searched separately. Name the index in the third argument:

```atscript
// src/article.as
@db.table 'articles'
export interface Article {
    @meta.id
    id: number

    @db.index.fulltext 'title'
    title: string

    @db.index.fulltext 'body'
    body: string
}
```

```ts
await articles.search("shipping", {}, "body");
```

- Over HTTP: `?$search=shipping&$index=body`.
- Without a name, the first index with a text field is used.
- Without a name in the annotation, **every field gets an index of its own**, called like the field.
- An unknown name is refused: `Search index "x" not found`.
- MongoDB allows only one text index per collection. A model with two is refused.
- SQL Server keeps them all in [one full-text index](/adapters/mssql-search#one-index) of the table, so a field has one language there.

`articles.getSearchIndexes()` lists the indexes, those for [vectors](./vector-search) included. `articles.isSearchable()` is `true` if there is a text index.

## Numbers {#integer-prefix}

An index can also contain whole numbers such as an article number, and find them by their first digits. See [Search by Number](./numbers).

## On each database

| Database      | Index                                                                       | [Weights](./ranking#weights) | [Snippets](./snippets) |
| ------------- | --------------------------------------------------------------------------- | ---------------------------- | ---------------------- |
| SQLite        | FTS5 table                                                                  | yes                          | yes                    |
| PostgreSQL    | GIN                                                                         | yes                          | yes                    |
| MySQL         | `FULLTEXT`                                                                  | no                           | no                     |
| SQL Server    | [full-text index](/adapters/mssql-search#setup), one per table              | no                           | no                     |
| MongoDB       | text index                                                                  | yes                          | no                     |
| MongoDB Atlas | Atlas Search, with [annotations of its own](/adapters/mongodb-atlas-search) | no                           | yes                    |
| memory        | none                                                                        |                              |                        |

Encrypted and [write-only](/http/write-only) fields cannot be part of an index. Sync also creates what keeps the index up to date. Text that you write is found at once; on Atlas Search it takes a moment, on SQL Server [a few seconds](/adapters/mssql-search#delay). SQL Server also needs its Full-Text Search feature and a primary key of one field: [What it needs](/adapters/mssql-search#setup).

Atlas Search can do more: complete words [while the user types](/adapters/mongodb-atlas-search#autocomplete), and accept [typing errors](/adapters/mongodb-atlas-search#fuzzy-search) with `$fuzzy`. `$fuzzy=1` or `2` allows that many wrong letters, `$fuzzy=0` none. All other databases ignore `$fuzzy`.

## Next steps

- [Order of Search Results](./ranking) and [Search Snippets](./snippets)
- [What a Search Term Can Contain](./terms)
- [Vector Search](./vector-search): find by meaning
- [Geo Search](./geo-search): find what is nearby

---
description: "What a text search finds on MySQL: short words, stop words, no languages, no weights and no snippets. Storing vectors, and why they cannot be searched."
---

# Full-Text Search and Vectors on MySQL

[Text search](/search/) works on MySQL without any setting. Sync creates a `FULLTEXT` index for each search index. It can do less than on other databases, so read this page before you build on it.

## Full-text search {#fulltext-indexes}

| Feature                                                    | On MySQL                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Several words                                              | one of them is enough. [`@db.index.fulltext.match 'all'`](/search/languages#match) requires all |
| [Languages](/search/languages)                             | none. `cup` does not find "cups". The annotation is ignored, and sync writes a warning          |
| [Weights](/search/ranking#weights)                         | ignored: all fields count the same                                                              |
| [Snippets](/search/snippets)                               | refused with `NOT_SUPPORTED`                                                                    |
| Beginning of a word, `tea*`                                | only with `match 'all'`                                                                         |
| [Alternatives, `milk\|coffee`](/search/terms#alternatives) | yes                                                                                             |
| [Numbers](/search/numbers)                                 | yes                                                                                             |

These words are **not in the index**:

- words of one or two letters,
- very common English words, such as `the`, `is` and `on`.

A search for only such words finds nothing. With `match 'all'` they are not required, so `the green tea` still finds texts with "green" and "tea". If your server has another [shortest length or list of common words](https://dev.mysql.com/doc/refman/8.4/en/fulltext-fine-tuning.html), Atscript DB does not know this, and with `match 'all'` a search for such a word can find nothing.

Everything that is not a letter or a digit separates words, also an apostrophe, a hyphen and an emoji. `O'Brien` is the two words `O` and `Brien`.

If this is not enough, PostgreSQL and SQLite have a better text search, or use a [search without an index](/search/fallback) for a small table.

## Vectors {#vector-support-mysql-9-0}

**There is no [vector search](/search/vector-search) on MySQL or MariaDB.** The server functions that it needs do not exist together in either of them. Use PostgreSQL, SQLite or MongoDB Atlas for it.

You can store vectors. Leave out `@db.search.vector` then:

```atscript
// src/shop.as
@db.table 'products'
export interface Product {
    @meta.id
    id: number

    name: string

    embedding?: number[]
}
```

This is a `JSON` column on every server. With `@db.search.vector` it depends on the version:

| Server                | Column      | Write a vector | `vectorSearch()`                                 |
| --------------------- | ----------- | -------------- | ------------------------------------------------ |
| MySQL 8               | `JSON`      | works          | `NOT_SUPPORTED`                                  |
| MySQL 9, MariaDB 11.7 | `VECTOR(N)` | fails          | fails, although `isVectorSearchable()` is `true` |
| older MariaDB         | sync fails  |                |                                                  |

## Next steps

- [Languages and Matching](/search/languages)
- [What Differs Between Databases](./differences)
- [MySQL](./mysql)

---
description: "Set the language of a text index, so that cup finds cups, and whether all words of a search must be there or one is enough."
---

# Languages and Matching

Two annotations at the interface say how an index treats words. Set both if your app should behave the same on more than one database:

```atscript
// src/shop.as
@db.table 'products'
@db.index.fulltext.language 'english'
@db.index.fulltext.match 'all'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    @db.index.fulltext 'catalog'
    name: string

    @db.index.fulltext 'catalog'
    description: string
}
```

They apply to all text indexes of the interface. With a second argument they apply to one: `@db.index.fulltext.language 'german', 'catalog'`. This one wins over the general one.

## Language {#language}

With a language, the database knows the forms of a word: `cup` finds "cups", and `steaming` finds "steamed". It also leaves out very common words such as `the`.

The values are `danish`, `dutch`, `english`, `finnish`, `french`, `german`, `hungarian`, `italian`, `norwegian`, `portuguese`, `romanian`, `russian`, `spanish`, `swedish`, `turkish`, and `none` for exactly the words as written.

| Database      | What it can do                                                                                                                                | Without annotation |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| PostgreSQL    | all languages. [`textSearchConfigs`](/adapters/postgresql-search#text-search-configs) replaces the rules of one                               | English            |
| MongoDB       | all languages                                                                                                                                 | English            |
| SQLite        | only English. For the others, words are indexed as written, and sync warns, unless you load a [tokenizer](/adapters/sqlite-search#tokenizers) | words as written   |
| MySQL         | none: the annotation is ignored, and sync warns                                                                                               | words as written   |
| MongoDB Atlas | not used: Atlas has [settings of its own](/adapters/mongodb-atlas-search)                                                                     |                    |

When you change the language, the next [sync](/sync/) builds the index again.

## All words or any {#match}

| Value   | `green teapot` finds                                       |
| ------- | ---------------------------------------------------------- |
| `'all'` | texts with both words                                      |
| `'any'` | texts with one of them. Those with both usually come first |

Without the annotation, SQLite and PostgreSQL require all words, MySQL and MongoDB any.

The annotation also changes a few details:

- **PostgreSQL** then understands a `"phrase"`. With `'all'` it also understands `-word` and `or`. With `'any'`, a `-` in front of a word is dropped.
- **MySQL** with `'all'` understands `tea*`. Words that it does not index, such as `the` and words of one or two letters, are not required. If your server has [other rules](/adapters/mysql-search) for short words, a search for one can find nothing.
- **MongoDB** with `'all'` looks for each word as you wrote it: `steaming` does not find "steamed" any more, a `-` in front of a word is ignored, and [alternatives](./terms#alternatives) are refused.

## Several languages {#several-languages}

An index has one language. If each text exists in several languages, give each language a field and an index:

```atscript
// src/article.as
@db.table 'articles'
@db.index.fulltext.language 'english', 'en'
@db.index.fulltext.language 'german', 'de'
export interface Article {
    @meta.id
    id: number

    @db.index.fulltext 'en'
    bodyEn: string

    @db.index.fulltext 'de'
    bodyDe?: string
}
```

```ts
await articles.search("lieferung", {}, "de");
```

- This works on PostgreSQL, and on SQLite with a tokenizer.
- MongoDB has only one text index per collection. If a document has a field with the name `language`, MongoDB takes its value as the language of this document, and refuses values that it does not know.
- If one field mixes languages, PostgreSQL can use a [configuration of your own](/adapters/postgresql-search#text-search-configs).

## Next steps

- [What a Search Term Can Contain](./terms)
- [Search Snippets](./snippets): the words that were found, in their text

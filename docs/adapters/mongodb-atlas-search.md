---
description: "Atlas Search on MongoDB: choose the fields, complete words as the user types, accept typing errors, set analyzers, and return snippets."
---

# Atlas Search

The text index of MongoDB finds whole words. Atlas Search can do more: complete words while the user types, accept typing errors, and return [snippets](/search/snippets). It runs on MongoDB Atlas. We have not tested it with a server on which you run the search process of MongoDB yourself.

Declare the index at the interface and put fields into it:

```atscript
// src/shop.as
@db.table 'products'
@db.mongo.collection
@db.mongo.search.static 'lucene.english', 1, 'catalog'
export interface Product {
    @db.mongo.search.autocomplete 'catalog'
    name: string

    @db.mongo.search.text 'lucene.english', 'catalog'
    description: string

    price: decimal
}
```

These annotations need [`MongoPlugin()`](./mongodb). [Sync](/sync/) creates the index, and Atlas needs some seconds to build it. You search as on every other database, in code or [over HTTP](/search/#http):

```ts
await products.search("green tea", { controls: { $limit: 20 } });
```

A write also takes a moment until a search finds it.

## Declare an index {#static}

`@db.mongo.search.static analyzer, fuzzy, name, strategy`. All values can be left out:

| Value      | Default             | Meaning                                                                             |
| ---------- | ------------------- | ----------------------------------------------------------------------------------- |
| `analyzer` | `'lucene.standard'` | how texts are split into words, see [Analyzers](#analyzers)                         |
| `fuzzy`    | `0`                 | how many typing errors are accepted, see [Typing errors](#fuzzy-search)             |
| `name`     | `'DEFAULT'`         | the fields name the index with it, and so does [`$index`](/search/#target-an-index) |
| `strategy` | `'compound'`        | what counts as a match, see [As the user types](#autocomplete)                      |

A field joins with one of two annotations:

- `@db.mongo.search.text analyzer, name`: finds whole words. Without an analyzer the field takes the one of the index.
- `@db.mongo.search.autocomplete name, …`: finds the beginnings of words too.

<a id="atlas-string-fields"></a>The field must hold text: `string`, text literals, or a list of them. It may be in a nested object or in a list of objects. Every other type is a compile error. For whole numbers see [below](#numbers).

## As the user types {#autocomplete}

With `@db.mongo.search.autocomplete`, `gre` finds "Green tea". More values choose which parts of a word count:

| Value            | Default      | Meaning                                                                                                     |
| ---------------- | ------------ | ----------------------------------------------------------------------------------------------------------- |
| `indexName`      | `'DEFAULT'`  | the index                                                                                                   |
| `tokenization`   | `'edgeGram'` | `'edgeGram'`: the beginning of a word. `'nGram'`: any part, `ree` finds "green". `'rightEdgeGram'`: the end |
| `minGrams`       | `2`          | the shortest part that is found                                                                             |
| `maxGrams`       | `15`         | the longest part                                                                                            |
| `foldDiacritics` | `true`       | `cafe` finds "café"                                                                                         |
| `analyzer`       | of the index | for the search by whole words in this field                                                                 |

`'nGram'` makes the index much larger. Take it only if you need the middle of a word.

The `strategy` of the index says how the two kinds of match go together:

| Strategy               | Finds                                              |
| ---------------------- | -------------------------------------------------- |
| `'compound'` (default) | whole words and beginnings. Whole words come first |
| `'autocomplete'`       | only beginnings, in the fields with `autocomplete` |
| `'text'`               | only whole words, in all fields                    |

### The same field in two ways {#search-variants}

An index always works in the same way. For a search page and a box with suggestions, declare two:

```atscript
@db.table 'customers'
@db.mongo.collection
@db.mongo.search.static 'lucene.standard', 0, 'words'
@db.mongo.search.static 'lucene.standard', 1, 'typing', 'autocomplete'
export interface Customer {
    @db.mongo.search.text 'lucene.standard', 'words'
    @db.mongo.search.autocomplete 'typing'
    name: string
}
```

`search("art")` uses the first index, `search("art", {}, "typing")` or `?$search=art&$index=typing` the second.

## Typing errors {#fuzzy-search}

`fuzzy` is the number of letters that may be wrong in a word: `1` finds "mango" for `mongo`, `2` finds "search" for `saerch`. `0` accepts none. Start with `1`: with `2` short words match many others.

A request can change it: `?$search=mongo&$fuzzy=2`, or `$fuzzy: 0` in the controls.

## Analyzers {#analyzers}

An analyzer splits a text into words and brings them into one form. These are common:

| Analyzer                                    | What it does                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `lucene.standard`                           | words in lower case                                                            |
| `lucene.english`, `lucene.german`, and more | knows the forms of words, `cups` and `cup`, and leaves out words such as `the` |
| `lucene.simple`                             | splits at everything that is no letter, lower case                             |
| `lucene.whitespace`                         | splits at spaces only, keeps capital letters                                   |
| `lucene.keyword`                            | the whole text is one word                                                     |

The editor completes the names, and [the MongoDB docs](https://www.mongodb.com/docs/search/indexes/analyzers/overview/) describe them. A name that Atlas does not know fails the sync. `@db.index.fulltext.language` has no effect here.

## All fields at once {#dynamic}

`@db.mongo.search.dynamic 'lucene.english', 1` at the interface indexes **every** text field, with an analyzer and `fuzzy` as above. The fields need no annotation.

::: warning Not with secrets
Every field also means the ones that nobody may read. So it is a compile error in a model with an [encrypted](/api/encryption) field. If the model has a [write-only](/http/write-only) field, the REST API answers `$search` with a `400`. Use `@db.mongo.search.static` there.
:::

## Numbers {#numbers}

<a id="integer-members-in-atlas"></a>To find [whole numbers](/search/numbers), give the number field an `@db.index.fulltext`. All Atlas indexes of the table then search it too, also with [the first digits](/search/numbers#integer-prefix). In contrast to other databases, rows found by number do not come first. When the search text is a number, the `fuzzy` of the index does not apply, only that of the request.

## Snippets {#atlas-snippets}

[`$snippet`](/search/snippets) returns the best sentence of a field, shortened to the length you ask for. It works for text fields of the index, but not in a list of objects.

**It can cost much more than the page suggests.** Atlas prepares the snippets before it sorts and filters. With a filter, a `$sort`, `$rank: false` or a `$skip`, it does so for all rows that it passes on, not only for those you get. A [row limit](/http/row-access) of your controller is a filter too.

## Which index is searched {#index-priority}

A table can have several. Without a name, `search()` takes the dynamic one, else the first static one, else the [text index](./mongodb-schema#text-index).

## Vectors {#vectors}

[Vector Search](/search/vector-search) on MongoDB runs on Atlas too. A filter applies **before** the search, so that the page is full, when all of this is true:

- the field has `@db.search.filter`, and no [`@db.column.collate`](/api/collation);
- the condition is `=`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in` or `$nin` with a text, a number, a boolean, a `long` or an ObjectId;
- it is not inside an `$or` or a `$not`.

All others remove rows from the result afterwards: a `decimal`, an empty value, a pattern, related rows.

## Limits {#limits}

- **Number of indexes:** [3 on a free cluster, 10 on Flex](https://www.mongodb.com/docs/vector-search/deployment/compatibility-limitations/), text and vectors together. When Atlas refuses one more, the sync fails, and tries again at the next run.
- **On a server without Atlas Search**, for example in tests, sync leaves out these indexes with a warning, and a search throws `NOT_SUPPORTED`.
- `|` in a search text acts like a space, and one of the words is enough.
- Without `$limit` you get at most 1,000 rows, and 20 of a vector search.
- If the filter names a field with a [collation](/api/collation), the search fails when two results have a text `_id` that differs only in case, `"aB3"` and `"Ab3"`.

For a `$search` pipeline of your own, you need [the real name of the index](./mongodb-driver#physical-index-names).

## Next steps

- [Text Search](/search/): paging, sorting and counting the results
- [Vector Search](/search/vector-search)

# mongo-annotations (`@db.mongo.*`, Atlas Search)

Need `MongoPlugin()` from `@atscript/db-mongo/plugin` in `atscript.config`. Indexes, vectors, patches use the general annotations: [annotations.md](annotations.md).

| Annotation                                                                                             | On        |                                                           |
| ------------------------------------------------------------------------------------------------------ | --------- | --------------------------------------------------------- |
| `@db.mongo.collection`                                                                                 | interface | `_id: mongo.objectId` is the key                          |
| `@db.mongo.capped bytes, max?`                                                                         | interface | [capped collection](adapters-mongo.md#capped-collections) |
| `@db.mongo.timeseries step?`, `.expireAfter n, unit`                                                   | interface | [time series](adapters-mongo.md#time-series)              |
| `@db.mongo.timeseries.key`                                                                             | field     | its key; the time has the type `mongo.timeseries.time`    |
| `@db.mongo.search.static analyzer?, fuzzy?, name?, strategy?`                                          | interface | Atlas Search index                                        |
| `@db.mongo.search.dynamic analyzer?, fuzzy?`                                                           | interface | Atlas index over every text field                         |
| `@db.mongo.search.text analyzer?, name?`                                                               | field     | whole words                                               |
| `@db.mongo.search.autocomplete name?, tokenization?, minGrams?, maxGrams?, foldDiacritics?, analyzer?` | field     | beginnings of words too                                   |

Types: `mongo.objectId`, `mongo.timeseries.time`.

## Atlas Search

Only on MongoDB Atlas; elsewhere sync leaves these indexes out with a warning and the search throws `NOT_SUPPORTED`. For plain word search `@db.index.fulltext` works on every server.

```atscript
@db.table 'customers'
@db.mongo.collection
@db.mongo.search.static 'lucene.english', 0, 'words'
@db.mongo.search.static 'lucene.standard', 1, 'typing', 'autocomplete'
export interface Customer {
    @db.mongo.search.text 'lucene.english', 'words'
    @db.mongo.search.autocomplete 'typing'
    name: string
}
```

`customers.search("art")` uses the first index, `search("art", {}, "typing")` or `$index=typing` the second. **How an index matches is fixed in the model**: for two behaviours declare two indexes.

| Value          |                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `analyzer`     | default `'lucene.standard'`; `lucene.english`, … know word forms; `lucene.keyword` = the whole text. An unknown name fails the sync |
| `fuzzy`        | letters that may be wrong: `0` (default), `1`, `2`; per request `$fuzzy`. Not for a search text that is a number                    |
| `strategy`     | `'compound'` (default): words and beginnings, words first; `'autocomplete'`: only beginnings; `'text'`: only words                  |
| `tokenization` | `'edgeGram'` (default) beginning, `'nGram'` any part (large index), `'rightEdgeGram'` end; `minGrams` 2, `maxGrams` 15              |

- Search fields hold text: `string`, text literals, lists of them, also in nested objects. A number field → `@db.index.fulltext` on it: all Atlas indexes of the table then find it.
- `dynamic` is a compile error with an encrypted field; with a `@db.writeOnly` field `$search` over HTTP is a 400.
- Without an index name: the dynamic one, else the first static one, else the text index.
- `$snippet` works here (not in lists of objects) and is expensive with a filter, `$sort` or `$skip`.
- `|` acts like a space.
- Number of indexes, vectors included: 3 on a free cluster, 10 on Flex; one more fails the sync.
- An index needs some seconds after sync, and a write a moment until it is found.

Vectors (`@db.search.vector`, Atlas): a filter applies before the search only for `@db.search.filter` fields without a collation, with `=`, `$ne`, ranges, `$in`, `$nin`, outside of `$or` / `$not`; other conditions remove rows from the page afterwards. 20 rows without `$limit`.

Docs: https://db.atscript.dev/adapters/mongodb-atlas-search

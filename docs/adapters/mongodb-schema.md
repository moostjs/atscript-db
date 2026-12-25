---
description: "What schema sync does on MongoDB: fields and types of stored documents, unique and text indexes, and capped collections that keep only the newest rows."
---

# Collections and Indexes on MongoDB

A collection has no columns, so [schema sync](/sync/) has less to do on MongoDB: it creates the collections, the views and the indexes. This page says what happens to the documents that you have when the model changes, and what is special about indexes.

**Run the sync before the first write.** Without it the first write creates the collection too, but without its indexes, and never as a [capped collection](#capped).

## Changes of the model {#documents}

| Change in the model                                                          | What happens to the documents                                                                                  |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| a new optional field                                                         | nothing                                                                                                        |
| a new field with a fixed `@db.default 'x'`                                   | gets this value where the field is missing. A version or a counter gets `0`                                    |
| **a new required field** without one, also with `@db.default.now` or `.uuid` | **nothing.** You read `undefined` in the old rows, although the type says `string`                             |
| `@db.column.renamed`, `@db.table.renamed`                                    | the values move, an object with everything in it                                                               |
| an optional field that becomes required                                      | nothing, also with a default                                                                                   |
| a removed field                                                              | is deleted from all documents, also inside objects, lists and `@db.json`. Not [with `--safe`](/sync/safe-mode) |
| **another type**, also `@db.json` added to an object or removed              | **refused**, see below                                                                                         |

SQL databases fill a new required field with an empty value. On MongoDB you do it yourself, best in a [data step](/sync/data-steps) that runs once:

```ts
await orders.updateMany({ channel: { $exists: false } }, { channel: "web" });
```

::: warning Another type: MongoDB converts nothing
A change from `string` to `number` stops the sync of this table until you add `@db.sync.method`. `'recreate'` then copies the documents **as they are**: the text `"12"` stays a text, in a field that your code takes for a number. `'drop'` deletes them. To convert the values, add a new field, fill it in a data step, and remove the old one later.
:::

## Unique indexes {#unique}

- **Optional fields:** any number of documents can have no value. The index holds only documents with one, and still serves a filter by the field.
- For a field with several types, `string | number`, and for a `mongo.objectId` in a nested object, the unique index does not serve filters. Add `@db.index.plain` too, if you filter by such a field.
- **An index over several fields ignores case for all of them** as soon as one of them has [`'nocase'`](/api/collation). With `'unicode'` it ignores accents too.
- If the stored rows are not unique, the index is not created. The sync fails for this table and names a value that is there twice. An index that existed before stays as it was.

## Text index {#text-index}

`@db.index.fulltext` works on every MongoDB, not only on Atlas. But **a collection has only one text index**. Give all fields the same name:

```atscript
// src/article.as
@db.table 'articles'
export interface Article {
    @meta.id
    @db.default.increment
    id: number

    @db.index.fulltext 'content', 3
    title: string

    @db.index.fulltext 'content'
    body: string
}
```

Two names, and also two annotations without a name, are refused at the first use of the table: `MongoDB allows one text index per collection`. An index of [numbers only](/search/numbers) does not count.

How such a search treats words and phrases is on [Text Search](/search/) and [What a Search Term Can Contain](/search/terms). To search parts of words, or fields separately, use [Atlas Search](./mongodb-atlas-search).

## Indexes of your own {#names}

Sync changes and deletes only indexes whose name begins with `atscript__`. You can create others by hand, for example one that deletes old documents. They stay.

## Capped collections {#capped}

A capped collection has a fixed size. When it is full, each new document pushes out the oldest one. That fits a log:

```atscript
// src/log.as
@db.table 'log_entries'
@db.mongo.capped 10485760, 10000
@db.sync.method 'recreate'
export interface LogEntry {
    level: 'info' | 'error'

    message: string

    @db.default.now
    createdAt: number.timestamp
}
```

The first number is the size in **bytes**, here 10 MB. The second is the largest number of documents and may be missing. The annotation needs `MongoPlugin()`.

::: danger A new size needs a new collection
What happens to the documents depends on `@db.sync.method`:

- `'recreate'` copies them. The old collection is replaced only when the copy is complete. If the new size is smaller, the oldest documents do not fit and are lost.
- **`'drop'` deletes them all.**
- Without the annotation the sync fails for this table as long as it has rows, and nothing changes.
:::

MongoDB accepts no transaction on a capped collection. So do not write to it inside a [transaction](/api/transactions), nor together with [related rows](/relations/deep-operations). If `insertMany()` fails in the middle, for example at a duplicate key, the rows before it are stored.

**On an ordinary collection that exists already, `@db.mongo.capped` does nothing**, and sync does not say so. The other way round it is the same: without the annotation the collection stays capped. Use a table with a new name instead, and copy the rows.

To delete by age instead of by size, use a [time series](./mongodb-time-series#model) with `expireAfter`.

## Next steps

- [Schema Sync](/sync/)
- [Indexes](/api/indexes)
- [Queries and Views on MongoDB](./mongodb-queries#indexes): indexes for related rows

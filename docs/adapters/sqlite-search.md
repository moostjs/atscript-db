---
description: "Choose how SQLite splits texts into words, search by parts of words and by prefixes, and set up sqlite-vec for vector search."
---

# Full-Text and Vector Search on SQLite

[Text search](/search/) works on SQLite without any setting: sync creates an FTS5 table for each index and keeps it up to date. This page has the options that only SQLite has, and the setup of [vector search](#vector-search).

::: tip Several fields in one search
Give the fields the same index name, `@db.index.fulltext 'catalog'`. Without a name, each field gets an index of its own, and a search uses only the first.
:::

## Languages {#tokenizers}

With `@db.index.fulltext.language 'english'`, a search for `cup` finds "cups". SQLite has such rules for English only. For [other languages](/search/languages) it indexes the words as they are written, and sync writes a warning.

To add a language, load an SQLite extension that brings a stemmer, and say which language uses it:

```ts
import { createAdapter } from "@atscript/db-sqlite";

const db = createAdapter("./shop.db", {
  loadExtensions: ["/opt/sqlite/fts5stemmer"],
  ftsTokenizers: { german: "snowball german unicode61" },
});
```

- The value is the [`tokenize` option of FTS5](https://www.sqlite.org/fts5.html#tokenizers): words of letters, digits and `_` with spaces between them. FTS5 itself has `unicode61`, `porter`, `ascii` and `trigram`.
- The key is a language of the annotation. An index without `@db.index.fulltext.language` is not changed by any entry, also not by `english`.
- A change builds the indexes of this language again at the next sync.
- If SQLite does not know the tokenizer, sync fails and keeps the old index.
- **Every connection that writes to the table must load the extension**, also a script or a database tool. The index is updated by triggers in the database.

## Parts of words {#parts-of-words}

A text search finds whole words. The tokenizer `trigram` finds any part of at least three letters. Give it to the language `none`, and use this language for the index:

```atscript
// src/shop.as
@db.table 'customers'
@db.index.fulltext.language 'none', 'people'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.fulltext 'people'
    name: string
}
```

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Customer } from "./shop.as.js";

const db = createAdapter("./shop.db", { ftsTokenizers: { none: "trigram" } });
// The list holds all your models: a table that is missing in it is deleted.
await syncSchema(db, [Customer]);

const customers = db.getTable(Customer);
await customers.insertMany([{ name: "Emma Lovelace" }, { name: "Émile" }]);

await customers.search("love", { controls: { $select: ["name"] } });
// [{ name: "Emma Lovelace" }]
```

- Upper and lower case do not matter. `"trigram case_sensitive 1"` changes that.
- `"trigram remove_diacritics 1"` also finds "Émile" for `emil`.
- One or two letters alone find nothing. In a search of several words, such a short word is ignored.
- The length of a [snippet](/search/snippets) then counts about one per letter, not per word.
- The index is much larger than one of whole words.

For a small table, a [search without an index](/search/fallback) does the same.

## Words that begin with … {#prefix}

`tea*` finds all words that begin with `tea`, without a setting. On a large table it is faster with an index for the first letters. That helps when you search while the user types:

```ts
import { createAdapter } from "@atscript/db-sqlite";

const db = createAdapter("./shop.db", { ftsPrefix: [2, 3] });
```

This speeds up `te*` and `tea*`. Longer beginnings work as before. You can give up to 31 lengths from 1 to 999, and each one makes the index larger. The option applies to all text indexes of the space, and a change builds them again at the next sync.

## Vector search {#vector-search}

[Vector search](/search/vector-search) needs the extension [`sqlite-vec`](https://github.com/asg017/sqlite-vec). npm installs it together with `@atscript/db-sqlite`, unless you leave out optional packages. You only switch it on:

```ts
import { createAdapter } from "@atscript/db-sqlite";

const db = createAdapter("./shop.db", { vector: true });
```

- **Numbers are rounded to 32 bits.** A stored `0.1` reads as `0.10000000149011612`. So do not compare vectors with `===`.
- **A search looks at no more than 4,096 rows**, `$skip` and `$limit` together. More is a `400`.
- **Without the extension**, vectors can be stored and read, but `vectorSearch()` throws.
- **Decide before you have data.** If you turn `vector` on or off later, the type of the column changes, and sync refuses the table until you add [`@db.sync.method 'recreate'`](/sync/change-types).
- **If you change the length of the vectors in the model**, the rows with the old length stay, but are not found until you write them again. Sync says how many there are.

In your own SQL, a vector is a `BLOB` of 32-bit floats. After a [patch of the list](/api/array-patches) it is JSON text instead. `typeof(embedding)` tells which.

## Your own SQL on a text index

The FTS5 table of an index is called `products__fts__catalog`: the table, `__fts__`, the index. Join it by `rowid`. If you compare the `rowid` with a value, bind it as a `BigInt`, or write `CAST(? AS INTEGER)`. `better-sqlite3` sends a JavaScript number as a float. FTS5 then ignores the condition without an error, and you get **all** matches.

## Next steps

- [What a Search Term Can Contain](/search/terms)
- [Order of Search Results](/search/ranking)
- [Vector Search](/search/vector-search): scores, filters, HTTP

---
description: "Give a small table a search box without a text index: $search over HTTP looks for the typed text anywhere in the fields that you mark."
---

# Search Without an Index

For a small table a text index is often too much. Mark the fields instead, and `$search` of the [REST API](/http/) looks for the typed text **anywhere** in them:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    id: number

    @db.column.searchable
    name: string

    @db.column.searchable
    phone?: string

    @db.column.searchable
    customerNo: number.int
}
```

```bash
curl "http://localhost:3000/customers/query?\$search=ada&\$select=name"
```

```json
[{ "name": "Ada Lovelace", "id": 1 }]
```

Filters, `$sort`, paging and `$count` work as always. `searchable` in [`/meta`](/http/meta) is `true`, so a user interface can show a [search box](https://ui.atscript.dev/tables/search#what-the-server-needs).

## How it differs from a text search {#difference}

|                      | Without an index                          | [Text search](./)         |
| -------------------- | ----------------------------------------- | ------------------------- |
| Finds                | the typed text, also inside a word        | whole words               |
| `ada berlin`         | exactly this text, with the space         | two words                 |
| Upper and lower case | does not matter                           | does not matter           |
| `*`, quotes, `\|`    | normal characters                         | [have a meaning](./terms) |
| Order                | `$sort`, not by relevance                 | best matches first        |
| `$snippet`           | refused, `NOT_SUPPORTED`                  | on some databases         |
| Speed                | reads the whole table each time           | uses the index            |
| Available            | over HTTP only. `search()` in code throws | everywhere                |

It works on every database, also in memory.

::: warning A text index replaces it
It is used only while the table has no text index. As soon as one field has `@db.index.fulltext`, `$search` uses the index, and the fields with `@db.column.searchable` alone are not searched any more. The memory database has no text index: there these fields are used even if the table declares one. So mark the text fields with both annotations if you test in memory.
:::

## Numbers {#numbers}

On a whole number the text may stand anywhere in the digits: `29` finds 2946, 1290 and -29. Numbers with a fraction, decimals and timestamps cannot be marked.

`@db.column.searchable 'prefix'` finds only numbers that begin with the digits. This one is fast, if the field has an index. The rules are the same as for [a number in a text index](./numbers#integer-prefix):

```atscript
@db.index.plain
@db.column.searchable 'prefix'
@expect.min 10000
@expect.max 39999
code: number.int
```

If no field can match the text, for example `abc` when all marked fields are numbers of this kind, the answer is empty.

## Which fields take part

Encrypted and [write-only](/http/write-only) fields cannot be marked: the compiler refuses it. A field that is [hidden from the user](/http/field-access) is not searched, so a result never gives away its value.

If no field is marked and the table has no text index, `$search` is ignored, and you get [all rows](./#http).

## Next steps

- [Text Search](./): for long texts and large tables
- [Search by Number](./numbers)
- [Filter, Sort and Page](/http/query-syntax)

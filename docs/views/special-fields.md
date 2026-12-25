---
description: What a view shows of JSON columns, write-only fields and encrypted fields of its table - values inside JSON as normal columns, and values that stay hidden.
---

# JSON, Write-Only and Encrypted Fields

A view can take a value out of a JSON column and make a normal column of it. It never shows a hidden value that its table hides.

```atscript
// src/account.as
@db.table 'accounts'
export interface Account {
    @meta.id
    id: number

    name: string

    @db.json
    settings?: {
        theme?: string
        fontSize?: number
        beta?: boolean
    }

    @db.writeOnly
    pin?: string
}

@db.view 'account_themes'
@db.view.for Account
export interface AccountTheme {
    @meta.id
    id: Account.id

    theme?: Account.settings.theme
    fontSize?: Account.settings.fontSize
}
```

```ts
const themes = db.getView(AccountTheme);

await themes.findMany({ filter: { theme: "dark" }, controls: { $sort: { fontSize: 1 } } });
// [{ id: 1, theme: "dark", fontSize: 14 }]
```

On SQL databases you cannot filter the table itself by `settings.theme`, because the whole object is one column there.

## Values inside JSON {#reading-json-leaves}

- The path must end at a text, a number or a boolean. An object or a list inside the JSON is a compile error.
- You can also group by such a column and use it in [totals](/views/aggregation-views).
- **Values are not converted.** A missing key is `null`, and so is a value of another type: the text `"14"` is not a number. MongoDB does not look at the type and gives you what is stored. That matters only for rows that were not written with Atscript DB.
- Whole numbers above 2^53 lose digits.
- In `@db.view.filter` and in the condition of a join, such a path is not possible on SQL databases: `JSON paths are not supported in view conditions`. Filter when you read, or put a second view with the filter on top.

To take the whole JSON object, write `@db.json` above the field of the view too. Without it, sync fails: `source is a JSON column — add @db.json to the view field`. A `@db.json` field that holds a simple value, such as a number, needs no annotation: the view has the number.

::: warning No index helps
The database reads the JSON of every row to filter or sort by the column. For a large table, make it a column of the table with [`@db.column.derived`](/api/derived-columns). That one can have an index, and a view reads it like any other column.
:::

## Write-only fields {#write-only-and-encrypted-source-fields}

A column that reads a `@db.writeOnly` field is write-only in the view as well, also under another name, and also as `@db.agg.max 'pin'`. You need no annotation. As on the table, it is hidden from [HTTP requests](/http/write-only), and your own code on the server still sees it.

If a list or a JSON object has a write-only field inside, the view must know about it. It reads such a value in one piece, and could not hide what it does not know:

```text
"items" is read whole, with the sealed field "items.key" the view does not declare — declare "key" there too (it stays sealed), or leave "items" out of the view
```

The simplest way is to take over the type: `items: Account.items`.

In a normal nested object you can leave a field out, and the view does not have it. See [Fields](/views/define#what-a-field-reads).

## Encrypted fields

A column that reads an [encrypted](/api/encryption) field is encrypted in the view too. Your server gets the plain value, if its `DbSpace` has the key. A filter is refused with `ENC_FIELD_FILTER`, sorting with `ENC_FIELD_SORT`, and a total fails when the view is created: `ciphertext cannot be aggregated`.

## Next steps

- [Store Objects and Lists](/api/storage): when to use a JSON column
- [Define a View](/views/define)

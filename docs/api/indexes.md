---
description: "Declare plain and unique indexes in the model, over one field or several, and see which annotation gives a text, vector or geo index."
---

# Indexes

An index makes filters and sorts on a large table fast. A unique index also stops two rows from having the same value. You declare both at the fields:

```atscript
// src/shop.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    invoiceNo?: string

    @db.index.plain
    status: 'new' | 'paid' | 'shipped'

    @db.index.plain 'by_customer'
    customerId: number

    @db.index.plain 'by_customer', 'desc'
    createdAt: number.timestamp
}
```

This table gets three indexes: a unique one on `invoiceNo`, one on `status`, and one on `customerId` and `createdAt` together. [Sync](/sync/) creates them, and removes an index when you delete its annotation.

The primary key has an index already. For which other fields you need one depends on your queries. Good candidates are:

- fields that you often filter or sort by,
- foreign keys, for [relations](/relations/loading) and [filters by related rows](/api/related-filters),
- the group and the order of a query with [`first` and `last`](/api/first-last).

## Several fields in one index {#composite-indexes}

Fields with the same index name share one index, in the order of the interface. `by_customer` helps to find the orders of one customer, and to find them sorted by date. It does not help a filter on `createdAt` alone, because the first field must be known.

The second argument is the direction, `'asc'` (default) or `'desc'`. It matters only when you sort by several fields.

::: warning Without a name, every field gets an index of its own
Two fields with `@db.index.plain` are two indexes, each called like its field. Give both the same name if you want one.
:::

A field can be part of several indexes. Write one annotation for each:

```atscript
@db.index.unique
@db.index.plain 'by_email_and_name'
email: string

@db.index.plain 'by_email_and_name'
name: string
```

## Unique index {#unique-index}

A second row with the same value is refused:

```ts
await orders.insertOne({ invoiceNo: "A-1", status: "new", customerId: 1, createdAt: Date.now() });

try {
  await orders.insertOne({ invoiceNo: "A-1", status: "new", customerId: 2, createdAt: Date.now() });
} catch (error) {
  if (!(error instanceof DbError)) throw error;
  error.code; // "CONFLICT"
  error.errors[0]; // { path: "invoiceNo", message: "Value must be unique", code: "UNIQUE", … }
}
```

### Your own error text {#unique-message}

`Value must be unique` tells a user little. Write your own text as the second argument, after the name of the index:

```atscript
@db.index.unique 'invoice_no', 'There is an invoice with this number already'
invoiceNo?: string
```

The error has this text, and `custom: true` marks it as yours. The code and the `params` stay the same:

```ts
error.errors[0];
// {
//   path: "invoiceNo",
//   message: "There is an invoice with this number already",
//   code: "UNIQUE",
//   params: { index: "invoice_no", fields: ["invoiceNo"] },
//   custom: true,
//   …
// }
```

- An index over several fields has one text. Write it at any one of its fields. Two different texts are a compile error.
- The text can be [translated](/http/i18n#message-ids).
- The text is not part of the database. You can change it without a sync.

### Good to know {#unique-rules}

- **Empty values do not collide.** Any number of rows can have no `invoiceNo`. In a unique index over several fields, a row is left out as soon as one of its fields is empty. On SQL Server a unique [derived field](/api/derived-columns), and a unique field that a foreign key refers to, allow only [one empty value](/adapters/mssql-schema#unique-optional).
- A unique value can name a row, as in [`findById("A-1")`](/api/row-ids).
- **Unique per tenant:** give both fields the same index name, `@db.index.unique 'tenant_email'` on `tenant` and on `email`. Then only the pair must be unique.
- Whether `"A-1"` and `"a-1"` are the same value depends on the database: see [Compare Text](/api/collation).
- To skip or update rows that exist instead of failing, see [Skip or Update Existing Rows](/api/upsert).

::: warning MySQL and SQL Server: set a maximum length on unique text
Without `@expect.maxLength`, MySQL compares only the first 255 characters of a unique text. Two longer texts with the same beginning collide. With a maximum length up to 768 characters the whole value counts.

On SQL Server a text field with an index, unique or not, holds at most 255 characters without `@expect.maxLength`. A longer value is refused with a `400`. See [Text length and long keys](/adapters/mssql-schema#text-length).
:::

## Other indexes

| For                                                | Annotation                                  | Page                                              |
| -------------------------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| <a id="full-text-search-index"></a>words in a text | `@db.index.fulltext`                        | [Text Search](/search/)                           |
| similar meaning                                    | `@db.search.vector`                         | [Vector Search](/search/vector-search)            |
| places nearby                                      | `@db.index.geo`                             | [Geo Search](/search/geo-search)                  |
| a field inside a JSON value                        | `@db.column.derived` together with an index | [Index a Field Inside JSON](/api/derived-columns) |

<a id="column-precision"></a>The number of digits of a `decimal`, `@db.column.precision`, is on [Exact Numbers](/api/exact-numbers#precision).

## Next steps

- [Compare Text](/api/collation): ignore upper and lower case
- [Keys, Indexes and Foreign Keys](/sync/keys-and-indexes#indexes): what happens to an index when the model changes
- [Handle Errors](/api/db-errors): tell the user which value is taken

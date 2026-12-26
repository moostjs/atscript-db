---
description: "Describe a table in an .as file: its name, its primary key, its columns, and the fields that stay out of the database."
---

# Tables and Keys

A table is an [interface](https://atscript.dev/packages/typescript/interfaces-types) with `@db.table`. Each field becomes a column:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    email: string.email

    name: string

    phone?: string
}
```

- `'customers'` is the name of the table in the database.
- `@meta.id` marks the primary key.
- `phone?` may be empty. All other columns must have a value. `phone: string | null` is stored in the same way.

[Compile](/guide/setup#compile-the-models) the file, run [`asc db sync`](/sync/) to create the table, and get it with [`db.getTable(Customer)`](/guide/connect).

## Declaring a table {#declaring-a-table}

You can leave out the name. Then the table is called like the interface, here `Coupon`:

```atscript
@db.table
export interface Coupon {
    @meta.id
    code: string

    percent: number
}
```

With a name of its own, the table does not change when you rename the interface.

## The primary key

`@meta.id` only says which field is the key. Say with a second annotation who fills it:

| Annotation under `@meta.id` | Field          | Value of the key                                                   |
| --------------------------- | -------------- | ------------------------------------------------------------------ |
| `@db.default.increment`     | `id: number`   | counted up: 1, 2, 3                                                |
| `@db.default.increment`     | `id: long`     | the same as text, `"1"`, for keys [beyond 2⁵³](/api/exact-numbers) |
| `@db.default.uuid`          | `id: string`   | a random UUID                                                      |
| none                        | `code: string` | your app sends it with each insert                                 |

More about generated values is in [Defaults](/api/defaults). Without a primary key, `updateOne()`, `replaceOne()` and `deleteOne()` can find a row only by a [unique field](/api/indexes#unique-index).

Only the fields at the top of the interface can be the key. A `@meta.id` in a nested object belongs to that object, for example to [match the items of a list](/api/array-patches). It is no key of the row.

### A key of several fields {#composite-primary-keys}

Mark each of them with `@meta.id`. Only the combination has to be unique:

```atscript
@db.table 'product_tags'
export interface ProductTag {
    @meta.id
    productId: number

    @meta.id
    tag: string

    note?: string
}
```

A row is then named by an object with all parts, for example `findById({ productId: 1, tag: "organic" })`: see [Name a Row](/api/row-ids#composite).

### Another field as the id {#preferred-identifier}

`findById()` and `deleteOne()` accept the primary key and every unique value. To make one unique field the id of the row, for example a slug for your URLs, name its index at the table:

```atscript
@db.table 'products'
@db.table.preferredId.uniqueIndex 'by_slug'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'by_slug'
    slug: string

    name: string
}
```

```ts
await products.findById("green-tea"); // looks at the slug only
await products.findById({ id: 1 }); // the primary key still works
```

The name of the index can be left out when the table has only one unique index. The annotation goes on the interface that has `@db.table`: it is not inherited.

## Custom column names {#custom-column-names}

Use `@db.column` when the column has another name than the field, for example in a table that exists already:

```atscript
@db.column 'phone_number'
phone?: string
```

Your code, filters and errors always use `phone`. Only the database knows `phone_number`.

- Do not put `@db.column` on a nested object: sync and the first use of the table fail with `@db.column cannot rename a flattened object field`. Name the fields inside it. Such an object has [a column per field](/api/storage), and only the last part changes: `address__postal_code`.
- MongoDB renames fields at the top of the document only. A name on a nested field is ignored there.

To rename a column or a table that has data, see [Rename](/sync/rename). Without its annotation, the values are lost.

## Excluding fields {#excluding-fields}

A field with `@db.ignore` has no column. It is part of the type only:

```atscript
@db.ignore
couponCode?: string
```

You may send it with a write. It is validated, and then left out. A read never returns it, and it cannot be used in a filter. An update that sends only such a field changes nothing. The field may have any type and may stand in a nested object too; annotations inside its type do nothing. The primary key cannot be ignored.

For a value that is calculated on each read, use a [computed column of a view](/views/computed-columns).

## Database schemas {#database-schemas}

`@db.schema` puts the table into a schema:

```atscript
@db.table 'invoices'
@db.schema 'billing'
export interface Invoice {
    @meta.id
    id: number

    total: decimal
}
```

| Database                | What happens                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL              | the table is `billing.invoices`. Sync creates the schema if it is missing                                                                                                                                     |
| MySQL                   | the schema is another database on the same server, which must exist                                                                                                                                           |
| SQL Server              | the table is `billing.invoices`. Sync creates the schema if it is missing. Without `@db.schema`, the table goes into the [default schema of your login](/adapters/mssql-schema#schema-support), usually `dbo` |
| SQLite, MongoDB, memory | the schema is ignored, the table is `invoices`                                                                                                                                                                |

Use each table name only once, also in different schemas. Sync refuses two models with the name `users`, on every database: `Two models are named "users", in the schema "auth" and the schema "shop"`.

## Filters and sorts over HTTP {#filter-sort-gating}

Clients of the [REST API](/http/) can filter and sort by every field of the table. To allow only the fields that you mark, use `@db.table.filterable 'manual'` and `@db.table.sortable 'manual'`: see [Limit What Clients Filter and Sort By](/http/query-gate).

## Next steps

- <a id="exact-numbers"></a>[Field Types](/api/field-types) and [Exact Numbers](/api/exact-numbers): `decimal` for prices, `long` for large integers
- [Nested Objects and JSON](/api/storage)
- [Defaults](/api/defaults) and [Indexes](/api/indexes)
- <a id="generated-class"></a>[Types of a Table](/api/generated-types): what TypeScript knows about a table
- [Relations](/relations/): connect tables
- [Append-Only Tables](/api/append-only): rows that are never changed or deleted

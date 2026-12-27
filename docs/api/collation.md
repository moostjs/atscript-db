---
description: "Whether text with other upper and lower case is equal, what each database does by default, and how to choose it with @db.column.collate."
---

# Compare Text

Is `Ada@example.com` the same value as `ada@example.com`? That decides what a filter finds, and whether a unique index refuses the second one. Without an annotation, **MySQL and SQL Server say yes, and all other databases say no**.

Set it yourself with `@db.column.collate`, so that your app does not depend on the default:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    @db.column.collate 'nocase'
    email: string

    @db.index.unique
    @db.column.collate 'binary'
    voucher?: string
}
```

```ts
await customers.insertOne({ email: "ada@example.com", voucher: "aB3" });
await customers.count({ filter: { email: "Ada@Example.com" } }); // 1
await customers.count({ filter: { voucher: "AB3" } }); // 0
```

## What is equal {#equal}

| Database   | Without annotation       | `'binary'` | `'nocase'`                       | `'unicode'`              |
| ---------- | ------------------------ | ---------- | -------------------------------- | ------------------------ |
| SQLite     | exact                    | exact      | ignores case, but only of a to z | exact                    |
| PostgreSQL | exact                    | exact      | ignores case                     | exact                    |
| MySQL      | ignores case and accents | exact      | ignores case and accents         | ignores case and accents |
| SQL Server | ignores case             | exact      | ignores case                     | ignores case             |
| MongoDB    | exact                    | exact      | ignores case                     | ignores case and accents |
| memory     | exact                    | exact      | **exact**                        | exact                    |

"Exact" means that every character counts, except spaces at the end on MySQL and SQL Server. "Ignores accents" means that `é` is equal to `e`. This holds for `=`, `$ne`, `$in`, `$nin`, for unique indexes and for the groups of a [total](/api/aggregation). A group of `Berlin` and `berlin` shows one of the two.

- `'nocase'` and `'binary'` mean nearly the same everywhere. `'unicode'` does not: use it only for the order of rows.
- The memory database ignores the annotation. A test in memory does not show what `'nocase'` does.
- On PostgreSQL, `'nocase'` needs the extension `citext`. Sync installs it if it may.
- On SQL Server, text without the annotation follows the collation of the database. A stock server ignores case, but not accents. A foreign key always has the collation of the field that it refers to. See [SQL Server](/adapters/mssql#text).
- On MySQL and SQL Server, `=` ignores spaces at the end, with `'binary'` too: `"aB3 "` finds `"aB3"`. [`@normalize.trim`](/api/normalization) keeps them out.
- On MongoDB, the filter of `updateMany()` and `deleteMany()` compares a `'nocase'` field exactly, and grouped queries refuse some comparisons and group a `'unicode'` field by the exact text: see [Upper and lower case on MongoDB](/adapters/mongodb-queries#collation).

::: tip For email addresses, store one form
[`@normalize.lowercase`](/api/normalization) changes the value before it is stored, and the value of a filter in the same way. That works the same on every database, also in memory.
:::

If you add or change the annotation on a column that has data, [sync](/sync/) changes the column. When two values become equal by this, a unique index cannot be made, and the sync of the table fails.

## Patterns

A `$regex` follows the annotation on PostgreSQL, MySQL and SQL Server only. On SQLite, a pattern always ignores the case of a to z. On MongoDB and in memory it is exact unless you give the flag `i`. See [Text patterns](/api/filters#text-patterns).

## The order of rows

For `b`, `A`, `a`, `B`, `é`, `z` and `$sort: { name: 1 }`:

| Database        | Without annotation                                                    | `'nocase'`    | `'binary'`    |
| --------------- | --------------------------------------------------------------------- | ------------- | ------------- |
| SQLite          | `A B a b z é`, capital letters first                                  | `A a b B z é` | as without    |
| PostgreSQL      | the locale of the database, usually as in a dictionary: `a A b B é z` | `A a b B é z` | `A B a b z é` |
| MySQL           | as in a dictionary: `A a b B é z`                                     | as without    | `A B a b z é` |
| MongoDB, memory | `A B a b z é`                                                         | `A B a b z é` | as without    |

MongoDB sorts a `'nocase'` field without regard to case only if the filter of the query uses such a field too.

SQL Server sorts by the collation of the column. On a stock server without the annotation, `b`, `A`, `a`, `Z` sort as `A a b Z`. There, and with `'nocase'`, `A` and `a` are equal, so they come in no fixed order. See [What Differs Between Databases](/adapters/differences#text).

## Collations of the database

`@db.pg.collate`, `@db.mysql.collate`, `@db.mysql.charset` and `@db.mssql.collate` take the names that your database knows, for example `tr-x-icu`. They win over `@db.column.collate`. See [PostgreSQL](/adapters/postgresql), [MySQL](/adapters/mysql) and [SQL Server](/adapters/mssql#mssql-specific-annotations).

## Next steps

- [Filter Rows](/api/filters)
- [Trim and Lowercase Values](/api/normalization)
- [Search Languages](/search/languages): text search has rules of its own

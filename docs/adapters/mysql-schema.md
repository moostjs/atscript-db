---
description: "What schema sync does on MySQL: what stays after a failed run, type changes, changing the collation, text and uuid keys, long unique texts, and databases as schemas."
---

# Schema Changes on MySQL

[Schema sync](/sync/) changes most things on MySQL in place. This page is about what is special there. What each change does to your rows is in [What Sync Changes](/sync/what-gets-synced).

## After a failed run {#failed-run}

MySQL cannot undo a change of a table. Each change is stored at once, so after an error the changes before it stay:

```text
[schema-sync] failed: 1 error
[schema-sync] "customers" failed: Column sync failed on customers:
  Data truncated for column 'zip' at row 2
```

Here one customer has the text `n/a` in `zip`, which became a number in the model. The column `zip` is unchanged, with all its values. But a new field of the same model may be in the table already, and other tables have their changes. Correct the value and sync again: the next run goes on with what is missing.

With [`@db.sync.method 'recreate'`](/sync/change-types), an error while the rows are copied leaves the old table as it was. If the error comes after that, when the old table is gone already, the rows are only in the new one, called `customers__tmp_` and a number. The message names it. Rename it back to `customers`.

::: warning The running app may not be able to insert
If the new field is required and has no default, an app that does not know it yet cannot insert any more: `Field 'country' doesn't have a default value`. So finish a failed run soon, or make new fields optional first, as in [Deploy](/sync/ci-cd).
:::

## Change a type {#strict-conversions}

MySQL converts the stored values. During a sync this is always strict, whatever the server is set to: a value that does not fit is an error, and nothing is cut off or replaced.

| Change                                                 | Result                                                                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| text to number, one value is `n/a`                     | fails                                                                                                              |
| `@expect.maxLength` shorter than a stored text         | fails                                                                                                              |
| a date that gets `@db.default.now`                     | the numbers become a [`TIMESTAMP`](./mysql-time), milliseconds are cut off. A time before 1970 or after 2038 fails |
| the same for a field of the primary key                | refused: change the column yourself                                                                                |
| fewer digits after the point in `@db.column.precision` | rounded without a message                                                                                          |

You need [`@db.sync.method`](/sync/change-types) only for what MySQL cannot do in place. A change makes MySQL build large tables again, and writes wait meanwhile.

## Change the collation {#collation}

If you add or change [`@db.column.collate`](/api/collation) at a field, sync changes the column. If two texts of a unique field are equal under the new collation, the sync fails with `Duplicate entry`, and the column stays as it was.

**With `@db.mysql.collate` and `@db.mysql.charset` sync does not change a column that exists**, and reports no error. At the interface, the annotation changes the table, but only for columns that are added later. Convert the table yourself, then add the annotation:

```sql
ALTER TABLE customers
  CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs;
```

For a single field: `ALTER TABLE customers MODIFY voucher VARCHAR(20) COLLATE utf8mb4_bin NOT NULL`. Give the complete definition of the column, with `NOT NULL` and the default.

If a foreign key uses a text of the table, convert both tables, and switch the check off meanwhile with `SET foreign_key_checks = 0` in the same connection.

## Text in keys {#string-foreign-keys}

MySQL can use only texts of a limited length as keys. So a `string` that is a primary key, or that a foreign key refers to, is a `VARCHAR(255)` and not a `TEXT`. A longer value is refused, unless you allow more, up to 768 characters:

```atscript
// src/shop.as
@db.table 'categories'
export interface Category {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    @expect.maxLength 400
    slug: string // VARCHAR(400)
}

@db.table 'articles'
export interface Article {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    category?: Category.slug // VARCHAR(400) too
}
```

- **Sync all models together.** The type of `slug` depends on the foreign key in another table. If you create single tables with `ensureTable()`, call `getTable()` for all of them first.
- The field with the foreign key takes over the type, the character set and the collation of the other one. Annotations of its own for these are ignored, with a warning.
- **A field that gets its first foreign key** changes from `TEXT` to `VARCHAR`. If a stored value is too long, the sync fails.

### UUIDs {#uuid-columns}

`@db.default.uuid` makes a `CHAR(36)`, in the foreign keys too. If the type of such a key changes, sync removes the foreign keys, changes all tables, and creates the foreign keys again. **What is written meanwhile is not checked.** So do this while the app does not write.

## Long unique texts {#unique-text}

::: warning Only the first 255 characters count
On a `string` without a length, `@db.index.unique` looks at the first 255 characters. Two different texts with the same beginning are a `CONFLICT`.
:::

`@expect.maxLength` makes the whole text count, up to 768 characters. All fields of one index together may have at most 3,072 bytes, which is 768 characters of `utf8mb4`. Otherwise the sync fails: `Specified key was too long`.

For longer texts, such as web addresses, store a hash in a second field and make that one unique.

## Databases as schemas {#schema-support}

`@db.schema 'analytics'` puts a table into another **database** on the same server. Sync does not create it. Create it before, and give the user the rights for it. Otherwise the sync fails: `Unknown database 'analytics'`.

## Next steps

- [Refused and Failed Runs](/sync/errors)
- [Change a Type](/sync/change-types)
- [MySQL](./mysql): column types and annotations

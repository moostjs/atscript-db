---
description: "Give a field, a table or a view another name and keep the values: @db.column.renamed, @db.table.renamed and @db.view.renamed, and how to rename only in the code."
---

# Rename

Sync compares names. If `email` is called `mail` in the model, it sees a field that is gone and a field that is new, deletes the first one **with all its values**, and creates the second one empty. So say what the old name was:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.column.renamed 'email'
    mail: string.email
}
```

```text
~ customers — altered
    ~ mail — renamed
```

A [safe run](./safe-mode) renames too.

## Remove the annotation later {#lifecycle}

Leave it in the model until every database had the sync: yours, the ones of your colleagues, test and production. A database without it loses the values.

After the rename it does nothing. If you use the old name for another field later, remove it first.

The annotation holds one name. Before you rename the same field a second time, every database must have had the first rename: one that missed it loses the values.

## A field in an object

Write only the name of the field, not the path:

```atscript
address: {
    @db.column.renamed 'zip'
    postalCode: string
}
```

**The object itself cannot be renamed** on SQL databases, if it is stored [in columns](/api/storage). `address` to `home` creates new columns and deletes the old ones, also with the annotation. Add `home` as a second, optional field, copy the values in a [data step](./data-steps), and remove `address` in a later deployment. With `@db.json`, and on MongoDB, an object is renamed like any other field.

## A table {#table}

```atscript
@db.table 'purchases'
@db.table.renamed 'orders'
export interface Purchase {
```

Rows, indexes and foreign keys come along. The name of the interface is up to you and has no effect on the database.

- **A new table under the old name** must wait for a later sync. In the same one the run is refused: `Table "purchases" is renamed from "orders", and a table "orders" is declared too — sync the rename first`.
- **If both tables exist**, the run is refused: `Table "purchases" is renamed from "orders", and both exist`. Look where your rows are before you go on:
  - **In `purchases`**, the rename is done. Remove `@db.table.renamed`, and sync deletes `orders`.
  - **In `orders`**, and `purchases` is empty: this happens after a [safe](./safe-mode) sync without the annotation. Do not just remove it, `orders` would be deleted. Drop the empty table, rename the other one by hand (`ALTER TABLE orders RENAME TO purchases`), remove the annotation, and sync with `--force`.
- The memory database [does not rename](/adapters/memory): the new table is empty.

## A view

```atscript
@db.view 'new_orders'
@db.view.renamed 'open_orders'
@db.view.for Order
@db.view.filter `Order.status = 'new'`
export interface NewOrder {
    @meta.id
    id: Order.id
}
```

A view has no rows, so nothing is lost without the annotation: sync creates the new view and deletes the old one.

## Rename only in the code {#only-in-code}

Often the column can keep its name. Then no database changes, and an old version of your app keeps working:

```atscript
@db.column 'email'
mail: string.email
```

Your code, filters and the REST API say `mail`, the table says `email`. For a table, change only the name of the interface.

## Together with other changes {#one-at-a-time}

A new type, a new default, or optional to required can go into the same sync as the rename.

Only **do not use the old name for another field** in that sync. On PostgreSQL and MySQL it fails, with `column "email" of relation "customers" does not exist` or `Unknown column 'email'`. The rename is done then, and the next run adds the field.

## If both names exist {#conflicts}

```text
✗ customers — error
    Column rename conflict on customers: cannot rename "email" → "mail" because "mail" already exists. Copy the values you still need from "email" to "mail" yourself, then remove @db.column.renamed from "mail".
```

This happens after a sync without the annotation in [safe mode](./safe-mode), which added `mail` and kept `email`. The old values are still in `email`:

1. Copy what you need, for example with `UPDATE customers SET mail = email`. On MongoDB use [the driver](/adapters/mongodb-driver): `updateMany({}, [{ $set: { mail: "$email" } }])`.
2. Remove the annotation from the model.
3. Sync without `--safe`. This deletes `email`.

## Next steps

- [Two versions at once](./ci-cd#two-versions): a rename while the app is running
- [Tables and Keys](/api/tables#custom-column-names): names of tables and columns

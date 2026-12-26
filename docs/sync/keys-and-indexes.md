---
description: "Change the primary key, indexes and foreign keys of a table that has rows, delete tables that others refer to, and what sync does with changes made by hand."
---

# Keys, Indexes and Foreign Keys

A key or an index must fit the rows that are stored already. This page says when it does not, and what to do.

## Change the primary key {#primary-key}

Move `@meta.id` to another field, or add it to one more:

```atscript
// src/shop.as
@db.table 'products'
export interface Product {
    id: number

    @meta.id
    code: string

    name: string
}
```

```text
! PK (id) → (code) — rebuild (rows satisfy the new key)
```

Sync looks at the rows first. It changes the key if each row has a value in `code` and no two are the same. Otherwise [the whole run is refused](./errors#refused), and nothing changes:

```text
✖ refused: products
    Primary key of "products" changed (id → code) but 3 rows have a NULL or duplicate (code) — fix or remove them (or migrate manually) and re-run.
```

- **The new key cannot be a new field**, because its rows have no value yet. Add the field, sync, fill it, and make it the key in a second sync. An empty table takes any key.
- **Foreign keys that refer to the old key** must refer to the new one in the same sync.
- **A field with `@db.default.increment`** cannot leave the key.
- The order of the fields in a key of several fields does not matter.
- On MongoDB, `_id` never changes. Another `@meta.id` is a unique index there.

## Indexes {#indexes}

Add or remove [`@db.index.*`](/api/indexes), and sync creates or deletes the index. If the fields or the order of an index change, it is built again. The plan names each one:

```text
~ orders — alter
    + index atscript__plain__orders__status — add
    ~ index atscript__plain__orders__by_customer — rebuild
    - index atscript__plain__orders__createdAt — drop
```

Sync takes care only of indexes whose name begins with `atscript__`. On PostgreSQL and SQLite the name of the table follows, and a name longer than 63 bytes is cut and ends in a short code.

### A unique index over equal values {#unique}

```text
✗ customers — error
    Index/FK sync failed on customers: index sync failed for 1 operation(s): create index "atscript__unique__customers__email": UNIQUE constraint failed: customers.email
```

The rows and the other changes of the table stay, only the index is missing. Every sync tries again, and fails until you have cleaned up the rows. Do this in the same run, with a [data step before the constraints](./data-steps#before-constraints).

**A new required field with `@db.index.unique` always fails** if the table has two rows, because both get the same empty value. Make it optional: any number of rows may have no value.

## Foreign keys {#foreign-keys}

### A new field {#new-foreign-key}

A new **required** foreign key fails on a table with rows, because the old rows refer to nothing:

```text
Index/FK sync failed on orders: insert or update on table "orders" violates foreign key constraint "orders_customerId_fkey"
```

Take two syncs:

1. Add it as an optional field, and sync: `customerId?: Customer.id`.
2. Fill it: `updateMany({ customerId: null }, { customerId: 1 })`.
3. Remove the `?`, and sync again.

If you have seen the error already, the column may be there, with `0` or `""` in the old rows. Add the `?` and replace this value in step 2: `updateMany({ customerId: 0 }, { customerId: null })`. Then sync again.

### On a field that has values

If you add `@db.rel.FK` to `customerId`, every order must have a customer that exists. On PostgreSQL and MySQL the sync fails if one does not.

::: warning SQLite and MongoDB do not check the old rows
There the sync succeeds, and orders without a customer stay in the table. Look for them yourself before you add the annotation.
:::

### Change or remove it

- **Another `@db.rel.onDelete` or `.onUpdate`** changes no row.
- **Another table** (`customerId: Guest.id`) keeps the values. They must exist in the new table, otherwise the sync fails as above. If the ids are different ones, use a second field.
- **Removing `@db.rel.FK`** keeps the values too.

If a foreign key refers to a table that is neither in the models nor in the database, the run is refused: `FK orders.customerId references "customers" which is neither in the sync inventory nor present in the database`.

## Delete a table that others refer to {#drop-table}

- **A model still refers to it:** the run is refused, and nothing changes. Usually you have [forgotten a model](./model-manifest).
- **A table of your own refers to it:** the table stays, and its entry is an error: `Cannot drop "customers": it is still referenced by ext.customer_id → customers.` Remove the foreign key, and sync again.
- **You remove both tables:** sync finds the right order, also if they refer to each other.

Sync never uses `CASCADE` when it deletes a table, so everything that it deletes is in the plan. The one exception is [`@db.sync.method 'drop'`](./change-types#drop) on SQLite.

## Changes by hand {#by-hand}

Somebody changed the database without the model:

| Change by hand                             | What sync does                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| a table of your own                        | nothing, as long as no model has its name                                                                                                      |
| **a column of your own in a synced table** | **deletes it**, unless you use `--safe`. Add it to the model instead                                                                           |
| an index or a trigger of your own          | keeps it, see [below](#own-rules) for a table that is built again                                                                              |
| a view of your own                         | nothing. On PostgreSQL it [blocks a change](./views#postgresql) of the columns it reads, on MySQL it stops working when one of them is deleted |
| an index of the model is missing           | creates it again                                                                                                                               |
| a foreign key is missing, or one too many  | PostgreSQL and MySQL: corrects it. SQLite does not notice                                                                                      |
| other `ON DELETE` of a foreign key         | does not notice. Remove the foreign key by hand, then sync                                                                                     |

It does so only when the models have changed, or with `--force`. `npx asc db sync --dry-run` always shows such differences.

::: danger A model with the name of a table that exists
After its first successful sync, the table belongs to the model. Sync **deletes the columns that the model does not have**, and the whole table when you remove the model later. So before you describe an existing table in a model, write down all its columns, look at the plan with `--dry-run`, and sync with `--safe`.
:::

### When the table is built again {#own-rules}

Indexes and triggers that you created yourself belong to the old table. So do `CHECK` rules:

| Database   | What happens to them                                                                                                                                                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PostgreSQL | They are created again. If one does not fit the new table, the sync fails and names it: delete it, and sync again. A table with row-level security is refused. **Rights given with `GRANT` are gone**: give them again                           |
| MySQL      | A table with triggers or `CHECK` rules is not built again, and the sync fails: drop them, sync, and create them again. The user of the sync needs the `TRIGGER` right, or it does not see them. **Your own indexes are gone**: create them again |
| SQL Server | They are created again, as on PostgreSQL. What is refused, and what is not carried, such as rights given with `GRANT`, is on [Rebuild a Table on SQL Server](/adapters/mssql-rebuild)                                                            |
| SQLite     | Indexes and triggers are created again, as on PostgreSQL. **A `CHECK` rule is gone**: write it as a trigger                                                                                                                                      |

On PostgreSQL, MySQL and SQL Server this happens only with [`'recreate'`](./change-types#recreate).

**On SQLite** a table is built again when a field changes between optional and required, and when a default, a collation, a foreign key, the primary key or a type changes. An index can often be written in the [model](/api/indexes).

## Next steps

- [Foreign Keys](/relations/foreign-keys) and [Indexes](/api/indexes): the annotations
- [Change Data Once](./data-steps)
- [Refused and Failed Runs](./errors)

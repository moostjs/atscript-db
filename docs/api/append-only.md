---
description: "Tables whose rows are inserted and read, never changed or deleted: ledgers, audit logs, incoming events."
---

# Append-Only Tables

A ledger, an audit log or a list of incoming events keeps every row as it was written. `@db.table.appendOnly` makes sure that your own code cannot change one by mistake:

```atscript
// src/ledger.as
@db.table 'accounts'
@db.depth.limit 1
export interface Account {
    @meta.id
    id: number

    name: string

    @db.rel.from
    entries?: LedgerEntry[]
}

@db.table 'ledger_entries'
@db.table.appendOnly
export interface LedgerEntry {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    @db.rel.onDelete 'restrict'
    accountId: Account.id

    amount: decimal
    note?: string
}
```

```ts
await entries.insertOne({ accountId: 1, amount: "12.50" });

await entries.updateOne({ id: 1, amount: "99.00" });
// DbError "INSERT_ONLY":
// Table "ledger_entries" is insert-only (@db.table.appendOnly): its rows are not updated or replaced
```

To correct an entry, insert a second one that takes the first one back.

## What a write does {#writes}

| Works                                                                                          | `INSERT_ONLY`                                                        |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `insertOne`, `insertMany`, also with [`onConflict: "ignore"`](/api/upsert)                     | every update and replace, `touchMany`                                |
| entries [inserted with their account](/relations/deep-operations), or added to it (`$insert`)  | `deleteOne`, `deleteMany`                                            |
| keys, unique indexes, defaults, [transactions](/api/transactions), [guards](/api/write-guards) | a write of the account that changes, removes or replaces its entries |

- An account that is saved with a list, `entries: [...]` in a replace or `$replace` in an update, is always refused, because this removes the entries that are not in the list. Use `$insert`.
- The same holds for the links of a [many-to-many relation](/relations/many-to-many) if the table between is append-only: links are added, never removed.
- `entries.appendOnly` is `true` for such a table.

::: warning Only writes through Atscript DB are refused
SQL of your own, or another program, can still change the rows. If that must not happen, add a [trigger](/api/db-errors#rule-violation) to the database, or take the rights from the database user. When sync builds a table again, it [keeps your triggers](/sync/keys-and-indexes#own-rules), or on MySQL refuses.
:::

## Deleting the other row

An account can be deleted only when no entry refers to it. Write `@db.rel.onDelete 'restrict'`, as above: [without a rule](/relations/referential-actions#db-rel-ondelete) MongoDB and the memory adapter delete the account and leave the entries behind.

## Not possible {#compile-errors}

The compiler refuses `@db.table.appendOnly` together with

- `'cascade'`, `'setNull'` and `'setDefault'` in `@db.rel.onDelete` and `@db.rel.onUpdate` of a foreign key of the table, because these change or delete its rows;
- `@db.sync.method 'drop'`, because sync would delete the rows. `'recreate'` copies them;
- a [time series](/adapters/mongodb-time-series) of MongoDB, which has its own rules.

It warns about a field with [`@db.writable.update`](/api/write-lifecycle), which would never get a value.

## Over HTTP {#http}

A [controller](/http/setup) for the table, or for a [writable view](/http/writable-views) of it, has the reads and `POST`. `PUT`, `PATCH` and `DELETE` are a `400` with `INSERT_ONLY`, and `crud` in [`/meta`](/http/meta#crud) does not list them.

## Sync

[Schema sync](/sync/) works as for every table: it adds and removes columns, and if you remove the model, it deletes the table with its rows. To fill a new column in the old rows, use [`rewriteRowsStep`](/sync/rewrite-rows). A data step that calls `updateMany` is refused.

## Next steps

- [Create-Only and Update-Only Fields](/api/write-lifecycle): protect single fields instead of the whole row
- [Handle Errors](/api/db-errors)
- [Upsert and Skip](/api/upsert): insert the same event twice without an error

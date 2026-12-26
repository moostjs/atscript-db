---
description: "Change the type of a field that has values: what is converted, when you need @db.sync.method, what 'recreate' and 'drop' do, and values that do not fit."
---

# Change a Type

In this example, `zip` was a `string` and becomes a number:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    zip?: number
}
```

PostgreSQL, MySQL and SQL Server change the column in place and convert the values. The plan shows it as `! zip: TEXT → number — changed in place, values are converted`.

SQLite and MongoDB cannot do that. There the sync of this table stops, and nothing changes:

```text
✗ customers — error
    Type change on customers.zip (TEXT → number). Add @db.sync.method "recreate" or "drop", or migrate manually.
```

## Build the table again: `@db.sync.method` {#recreate}

```atscript
@db.table 'customers'
@db.sync.method 'recreate'
export interface Customer {
```

| Method       | Rows                                                                   | For                                                  |
| ------------ | ---------------------------------------------------------------------- | ---------------------------------------------------- |
| `'recreate'` | are copied into a new table, which then takes the place of the old one | all real data                                        |
| `'drop'`     | **are deleted**, the table is created empty                            | caches, sessions, other rows that you can do without |

- With the annotation, PostgreSQL, MySQL and SQL Server build a new table too, instead of changing the column in place. They do not need it.
- For a table with many rows the copy takes time, and writes wait meanwhile.
- If the copy fails, the old table stays with all rows. New and renamed fields of the same sync may be in it already. On MySQL there is [one exception](/adapters/mysql-schema#failed-run).
- **MongoDB converts nothing.** `'recreate'` copies the documents as they are, and the run says that all is well. The text `"12"` stays a text in a field that is a number now. Use [a second field](#second-field) there.
- **Indexes, triggers and `CHECK` rules that you created yourself** are [not treated alike](./keys-and-indexes#own-rules): PostgreSQL creates them again, MySQL refuses the change if there are any triggers or rules. SQL Server creates them again, and refuses [a few kinds](/adapters/mssql-rebuild#refused) before it changes anything.

### `'drop'` deletes all rows {#drop}

It does so whenever the type of a **column** changes, and that happens more often than you think. On PostgreSQL and MySQL a first `@db.default` or another `@expect.maxLength` on a text is enough, on SQL Server another `@expect.maxLength`. Another primary key can be enough too, also on SQLite.

Rows of **other tables** that refer to this one are not safe either:

- **SQLite, MySQL and MongoDB:** they stay, and point to rows that are gone. No delete rule runs.
- **PostgreSQL and SQL Server:** the sync of this table fails, and all rows stay.

So remove `'drop'` from the model when the data becomes real. A sync [with `--safe`](./safe-mode) leaves such a change out.

## Values that do not fit {#values}

If one customer has `abc` in `zip`, the sync of this table fails, and the column stays as it was. This is the same on SQLite, PostgreSQL, MySQL and SQL Server:

```text
✗ customers — error
    Column sync failed on customers: invalid input syntax for type double precision: "abc"
```

Correct the value, and sync again. Other changes of the same run may [have been made already](./errors#failed).

Some values fit, but change:

| Change                                  | Result                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `@db.column.precision 10, 3` to `10, 1` | `1.239` becomes `1.2`, **without a message**                                                               |
| `boolean` to `string`                   | `"true"` on PostgreSQL, `"1"` on SQLite, MySQL and SQL Server                                              |
| `number` to `string`                    | `"5"`, on SQLite `"5.0"`                                                                                   |
| a date gets its first `@db.default.now` | PostgreSQL and MySQL [change the column](/adapters/mysql-schema#strict-conversions) to a date of their own |

These changes run in [safe mode](./safe-mode) too.

## Changes that sync does not see

- **Rules** such as `@expect.min` or another list of allowed texts are not part of the table. Only `@expect.maxLength` is, on PostgreSQL, MySQL and SQL Server. Rows that break a new rule stay: see [Bring Stored Rows in Line](./rewrite-rows).
- **SQLite has few types.** A text of another length, or another `@db.column.precision`, is no change there.

## When converting is not enough {#second-field}

A list cannot be made out of a text, and a full name cannot be split by a conversion. Use a second field:

1. Add `phones?: string[]` next to `phone`, and sync.
2. Fill it, best in a [data step](./data-steps) that runs in the same sync.
3. Remove `phone` in a later deployment: [Remove a field](./change-fields#remove).

Do not change `phone: string` to `phone: string[]` in place. The sync fails and the rows stay, but PostgreSQL and MySQL accept a text that happens to be JSON: `"12"` becomes the number `12`, which is no list. On SQL Server a text with `@expect.maxLength` is [not checked at all](/adapters/mssql-schema#column-type-changes): a row with other text than JSON cannot be read afterwards.

## Next steps

- [PostgreSQL](/adapters/postgresql-schema#column-type-changes), [MySQL](/adapters/mysql-schema#strict-conversions) and [SQL Server](/adapters/mssql-schema#column-type-changes): more conversions
- [Change Data Once](./data-steps)
- [Refused and Failed Runs](./errors)

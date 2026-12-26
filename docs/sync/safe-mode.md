---
description: "What a sync with --safe leaves out, what it changes all the same, and when the rest is done."
---

# Safe Mode

A sync in safe mode deletes no column and no table. It does the rest, and remembers what it left out.

```bash
npx asc db sync --yes --safe
```

```ts
await syncSchema(db, models, { safe: true });
```

```text
Schema synced — work skipped in safe mode is still pending; a run without --safe applies it.

Tables:
  ~ customers — altered
      + phone — added
      ~ mail — renamed

  ~ orders — altered
      ! product — drop — skipped (safe mode)
```

## What it does and what it leaves out

| Change                                                                                                                             | With `--safe`                      |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| new tables, columns, indexes and foreign keys                                                                                      | done                               |
| renamed tables, columns and views                                                                                                  | done                               |
| changed and removed indexes, changed foreign keys                                                                                  | done                               |
| changed views                                                                                                                      | done                               |
| **another type**                                                                                                                   | **done, the values are converted** |
| engine, character set and collation of a MySQL table                                                                               | done                               |
| removed fields, tables and views                                                                                                   | left out                           |
| a type change with [`@db.sync.method 'drop'`](./change-types)                                                                      | left out                           |
| optional to required and back, another default, another collation                                                                  | left out, except on MongoDB        |
| another primary key                                                                                                                | left out                           |
| another source of a [derived column](/api/derived-columns)                                                                         | left out                           |
| a new size of a [capped collection](/adapters/mongodb-schema#capped), a shorter [expiry](/adapters/mongodb-time-series#collection) | left out                           |

If a removed field waits, everything that builds its table again waits too, because the new table would not have the column. This is a type change with `@db.sync.method 'recreate'`, and on SQLite also a changed foreign key. A type change waits as well while a table that you removed still refers to the column.

::: danger Safe does not mean that no value changes
A type change in place runs in safe mode. If `@db.column.precision 10, 3` becomes `10, 1`, PostgreSQL, MySQL and SQL Server make `1.2` out of `1.239`, and say nothing. The plan shows the change with `!`, so read it first: `npx asc db sync --safe --dry-run`.
:::

## A removed field {#removed-field}

The column stays in the database with its values. Your app no longer sees it: no read returns it, and nobody can filter by it.

But **the column is still there when you insert**. If the field was required, every insert fails, because your model no longer has a value for it:

```text
NOT NULL constraint failed: orders.product
```

So make a field optional before you remove it, and sync that step **without `--safe`**, which would leave it out: [Remove a field](./change-fields#remove).

## When the rest is done {#pending}

| Left out                                 | Done by                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| something in a table that you still have | the next run without `--safe`                                                 |
| a table or a view that you removed       | the next run without `--safe` **that has something else to do**, or `--force` |

- Further runs with `--safe` have nothing to do. They do not warn again.
- [`--check`](./cli#check) keeps answering with `1` or `2`, as a reminder.

::: warning A table that waits is deleted later without being asked for
Weeks after you removed a model, somebody adds a field and syncs without `--safe`. This run also deletes the old table. It is in the plan (`- customers — drop table`), but easy to miss. If you want to keep the rows, copy them, or keep the model.
:::

## In code

`entry.skipped` names what was left out, and `entry.pending` is `true`. The plan with `{ safe: true }` has the same entries as the run:

| Value                 | Left out                                                          |
| --------------------- | ----------------------------------------------------------------- |
| `"drop-columns"`      | columns of removed fields                                         |
| `"nullable-defaults"` | optional or required, defaults, collation                         |
| `"recreate"`          | a type change that builds the table again                         |
| `"retype"`            | a type change that waits for a removed table                      |
| `"pk-rebuild"`        | another primary key                                               |
| `"foreign-keys"`      | a changed foreign key that builds the table again                 |
| `"derived"`           | a derived column with another source                              |
| `"table-options"`     | an option that needs a new table, or after which rows are deleted |

Removed tables and views have no entry in a safe run. The logger gets a warning for each.

## Next steps

- [Deploy](./ci-cd)
- [What Sync Changes](./what-gets-synced)

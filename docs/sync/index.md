---
description: "Change a model, run one command, and the database follows: what schema sync does, what it does not do, and the ways to run it."
---

# Schema Sync

Schema sync makes the tables of your database fit your models. You change an `.as` file and run one command. It compares the models with the database, shows a plan, and changes what differs. There are no migration files to write or to keep in order.

In this example, `email` got a new name and `phone` is an additional field:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.column.renamed 'email'
    mail: string.email

    phone?: string
}
```

```bash
npx asc db sync
```

```text
Tables:
  ~ customers — altered
      + phone — added
      ~ mail — renamed

  ✓ orders — in sync
```

The customers in the table stay, with their addresses.

## What it does to your rows

Most changes keep all rows. Some give them a value that you did not choose, and some delete data. Read the table in [What Sync Changes](./what-gets-synced) before the first change of a table with real data.

::: danger There is no way back
Sync keeps no history and cannot undo a change. Make a backup before you remove a field or a table, or change a type.
:::

- **A new name looks like a removed field and a new one**, and the values are lost. Say that it is the same field, as in the example: [Rename](./rename).
- **A model that you leave out is a table that sync deletes.** The [command](./cli#inventory) finds all models itself. In code, use the [generated list](./model-manifest).
- **It knows only what a model can say.** Users, rights, triggers, procedures and settings of the server are yours. So are tables that you created yourself, as long as no model has [the same name](./keys-and-indexes#by-hand).

## Ways to run it {#how-it-works}

| When                                 | How                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------- |
| while you develop                    | [`npx asc db sync`](./cli)                                                             |
| in a deployment                      | [`npx asc db sync --yes --safe`](./ci-cd), after a `--check`                           |
| from your code, for example at start | [`syncSchema(db, models)`](./at-startup), also for [changes of the rows](./data-steps) |

A run that has nothing to do costs one small read, and only one process at a time changes the database.

## Safe mode {#safe-mode}

With `--safe`, sync adds and renames, but does not delete columns or tables. What it left out waits for a run without the option: see [Safe Mode](./safe-mode).

## Refused runs {#pre-flight-refusals}

A change that cannot work, such as a new primary key over rows with the same value, is refused before anything happens. All messages are in [Refused and Failed Runs](./errors).

## Next steps

- [The Sync Command](./cli): read the plan, options, exit codes
- [What Sync Changes](./what-gets-synced): every change, and what happens to the rows
- [Deploy](./ci-cd): sync a database that is in use

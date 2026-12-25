---
description: "What schema sync does on PostgreSQL: what stays after a failed run, type changes with stored values, drops, lost grants, counters after an import, and schemas."
---

# Schema Changes on PostgreSQL

[Schema sync](/sync/) changes most things on PostgreSQL in place, without a copy of the table. This page is about what is special there. What each change does to your rows is in [What Sync Changes](/sync/what-gets-synced).

## After a failed run {#failed-run}

A sync is **not one transaction**. Each change is stored at once, and a change that fails does not undo the ones before it. For example, you add a field and make a number out of a text:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string

    country: string // added

    zip: number // was a string
}
```

One customer has the value `n/a` in `zip`:

```text
[schema-sync] failed: 1 error
[schema-sync] "customers" failed: Column sync failed on customers:
  invalid input syntax for type double precision: "n/a"
```

| Part                         | State afterwards                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `zip`                        | still text, all values are there                                                                   |
| `country`                    | **added already**                                                                                  |
| other tables of the same run | changed, as far as they had no error. [Removed tables and fields](/sync/errors#failed) are deleted |

Correct the values that do not fit, and run the sync again. It goes on with what is missing.

An app that does not know `country` yet can go on inserting customers: the column has the empty value `""` as its default in the database. More in [Deploy](/sync/ci-cd).

Only [`@db.sync.method 'recreate'`](/sync/change-types) is all or nothing: the new table is built in one transaction, and an error leaves the old one as it was.

## Change a type {#column-type-changes}

PostgreSQL converts the stored values by way of their text. If one of them does not fit, the sync of this table fails, and the column stays as it was:

| Change                                                                     | Result                        |
| -------------------------------------------------------------------------- | ----------------------------- |
| text to number, all values are numbers                                     | converted                     |
| text to number, one value is `n/a`                                         | fails                         |
| `@expect.maxLength` shorter than a stored text                             | fails. Nothing is cut off     |
| `number` to `number.int`, one value is `1.5`                               | fails                         |
| `number.timestamp` to a date with `@db.default.now`, one value is `1000.6` | rounded to `1001`             |
| fewer digits after the point, `@db.column.precision 10, 3` to `10, 1`      | **rounded without a message** |

## Drops {#drops-never-cascade}

Sync never uses `CASCADE`. If something else still needs a table, the table stays, and you get an error for it:

```text
Drop of "orders" failed: cannot drop table orders because other objects depend on it
```

This happens with

- a view that you made yourself. It also blocks a type change of the columns it reads: `cannot alter type of a column used by a view or rule`,
- a foreign key of a table that is not in your models,
- `@db.sync.method 'drop'` on a table that another table refers to. Take `'recreate'`, which works there.

Remove what is in the way, and sync again.

## Grants of a view are lost {#grants}

When the definition of a [view](/views/) changes, or a column that it reads, sync drops the view and creates it again. Rights that you gave to other roles with `GRANT` are gone then. Give them again after such a sync.

Rights on tables stay, except after `@db.sync.method`, which builds a new table.

## Counters after an import {#auto-increment}

`@db.default.increment` is an identity column. Rows that you insert with your own `id`, for example from a backup, do not move its counter. The next row without an `id` can then get one that exists, which is a `CONFLICT`.

Sync moves the counter behind the highest `id`, but only when it has something to do. After an import, tell it to look at everything:

```bash
npx asc db sync --force
```

In code this is [`syncSchema(db, models, { force: true })`](/sync/programmatic).

## Schemas {#schema-support}

`@db.schema 'analytics'` puts a table or a view into a schema of PostgreSQL. Sync creates the schema if it is missing, for which the user needs the right `CREATE` on the database. Without the annotation the table goes where your connection creates tables, normally `public`.

```atscript
// src/visit.as
@db.schema 'analytics'
@db.table 'visits'
export interface Visit {
    @meta.id
    @db.default.increment
    id: number

    page: string
}
```

Relations and views work across schemas.

## Next steps

- [Refused and Failed Runs](/sync/errors)
- [Change a Type](/sync/change-types)
- [PostgreSQL](./postgresql): column types and extensions

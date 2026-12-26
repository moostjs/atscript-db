---
description: Store the rows of a view and refresh them on PostgreSQL, read a view that exists already in the database, and what works with the memory adapter.
---

# Materialized and External Views

Most views are managed: they have `@db.view.for`, sync creates them, and each read calculates their rows. There are two other kinds:

| Kind             | Written as                  | Created by sync | Rows                                             |
| ---------------- | --------------------------- | --------------- | ------------------------------------------------ |
| managed          | `@db.view.for`              | yes             | calculated at each read, always up to date       |
| **materialized** | and `@db.view.materialized` | yes             | stored on PostgreSQL, up to date after a refresh |
| **external**     | only `@db.view 'name'`      | no              | whatever the view in the database gives          |

## Materialized views {#materialized-views}

Totals over millions of rows take time at every read. PostgreSQL can store the result:

```atscript
import { Order } from './shop'

@db.view 'status_totals'
@db.view.for Order
@db.view.materialized
export interface StatusTotal {
    status: Order.status

    @db.agg.sum 'total'
    revenue: number
}
```

```ts
await orders.insertOne({ status: "new", total: 6 });

const totals = db.getView(StatusTotal);
await totals.findOne({ filter: { status: "new" } }); // { status: "new", revenue: 34 }

await totals.refresh();
await totals.findOne({ filter: { status: "new" } }); // { status: "new", revenue: 40 }
```

- **The rows are as old as the last `refresh()`.** Neither a write to the table nor a sync renews them. Call it after an import, or with a timer.
- PostgreSQL blocks reads of the view while it refreshes.
- Sync fills the view when it creates it. After a change of the definition it creates it again.
- **Only PostgreSQL stores the rows.** SQLite, MySQL, SQL Server and MongoDB make a normal view of it, which is always up to date. `refresh()` does nothing there, so the same code runs everywhere. The memory adapter refuses such a view.

## External views {#external-views}

For a view that somebody else created in the database, leave out `@db.view.for`, and write the types yourself:

```atscript
@db.view 'legacy_report'
export interface LegacyReport {
    @meta.id
    reportId: number

    title: string
    total: number
}
```

You read it like any other view, and views of your own can join it. Sync never creates, changes or deletes it. But it checks it: if the view is missing, or does not have one of the columns, the sync fails, for example with `External view "legacy_report" is missing columns: total`. When it checks again is on [Views in Sync](/sync/views#external).

## In memory {#read-through-on-backends-without-native-views}

The [memory adapter](/adapters/memory) has no views. It reads the table instead and applies the filter and the choice of fields. That works for simple views:

- `@db.view.for` is a table, not a view,
- no joins, totals or computed columns, and not materialized,
- every field has the name that it has in the table, and is not a value from inside a JSON column,
- the filter compares fields with values: no comparison of two fields, no `null` in a list, and no `not (…)` around an optional field.

`@db.ignore` fields and fields that [your server fills](/views/host-computed) are possible too. Every other view is refused by `db.getView()` and by the sync:

```text
View "open_orders": MemoryAdapter has no native views, so the view is read through its entry table — that works for projection views only (no joins, aggregates, computed columns or renamed fields): it joins "customers"
```

Test such views with SQLite and `:memory:`. An external view works in memory if [you provide its rows](/adapters/memory-provider).

## How sync treats views {#schema-sync-behavior}

When a view is created, changed, renamed (`@db.view.renamed`) or deleted, and what happens to `GRANT`s on PostgreSQL: see [Views in Sync](/sync/views).

## Next steps

- [Totals per Group](/views/aggregation-views)
- [Read a View](/views/querying-views)

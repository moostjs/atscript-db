---
outline: deep
---

# View Types

<!--@include: ../_experimental-warning.md-->

Atscript supports three kinds of database views, differing in whether schema sync manages them and whether results are physically stored.

## Overview

| Type                  | Created by sync? | Stored?          | Use case                                              |
| --------------------- | ---------------- | ---------------- | ----------------------------------------------------- |
| **Managed** (virtual) | Yes              | No — query-based | Joins, filters, projections you define in `.as`       |
| **Materialized**      | Yes              | PostgreSQL only  | Expensive aggregations read far more than they change |
| **External**          | No               | Already exists   | Pre-existing views not managed by Atscript            |

## Managed Views

A managed view has `@db.view.for` — schema sync creates, updates, and drops it automatically. The view SQL is generated from your annotations (joins, filter, having):

```atscript
@db.view 'active_tasks'
@db.view.for Task
@db.view.joins User, `User.id = Task.assigneeId`
@db.view.filter `Task.status != 'done'`
export interface ActiveTask {
    id: Task.id
    title: Task.title
    assigneeName?: User.name
}
```

Managed views are the most common type. Schema sync tracks changes to the view definition and recreates the view when it detects a difference.

::: tip
Use `@db.view.renamed` when renaming a view so sync maps the old name to the new one and cleans up the old view — see [Schema Sync Behavior](#schema-sync-behavior) below.
:::

## Materialized Views

Add `@db.view.materialized` to store a view's rows in the database. On PostgreSQL (since 0.1.205) the view is a native materialized view: reads are fast, and its rows are those of its creation or its last refresh — **stale until refreshed**:

```atscript
@db.view 'order_stats'
@db.view.for Order
@db.view.materialized
export interface OrderStats {
    category: Order.category

    @db.agg.sum "amount"
    totalRevenue: number

    @db.agg.count
    orderCount: number
}
```

```typescript
const stats = db.getView(OrderStats);
await stats.refresh(); // REFRESH MATERIALIZED VIEW "order_stats"
```

Call `refresh()` when the sources changed and the view should catch up — after a batch import, on a timer. See [Querying Views → Refreshing materialized views](./querying-views#refreshing-materialized-views).

### Adapter Support

| Adapter                    | `@db.view.materialized` renders                                              | `refresh()`                 |
| -------------------------- | ---------------------------------------------------------------------------- | --------------------------- |
| **PostgreSQL**             | `CREATE MATERIALIZED VIEW`, populated on creation                            | `REFRESH MATERIALIZED VIEW` |
| **MySQL, SQLite, MongoDB** | A plain view — always live                                                   | No-op                       |
| **Memory**                 | Refused — see [Read-through](#read-through-on-backends-without-native-views) | —                           |

Before 0.1.205 PostgreSQL also created a plain view for `@db.view.materialized`. The first sync after upgrading recreates each materialized view once — see [Schema Sync Behavior](#schema-sync-behavior).

## External Views

When you have a pre-existing view in your database that Atscript should not manage, declare it with `@db.view` alone — without `@db.view.for`:

```atscript
@db.view 'legacy_report'
export interface LegacyReport {
    @meta.id
    reportId: number
    title: string
    total: number
}
```

External views:

- Are **not** created, modified, or dropped by [schema sync](/sync/)
- Can be queried with the same API as managed views (see [Querying Views](./querying-views))
- Declare field types directly — no chain references to source tables

This is useful when you have views created by migration scripts, DBAs, or other systems that Atscript should read but not manage.

## Schema Sync Behavior

Schema sync manages the lifecycle of managed and materialized views:

- **Creation** — managed views are created as `CREATE VIEW` statements during sync (`CREATE MATERIALIZED VIEW` for a materialized view on PostgreSQL). If a **physical table** already exists under the view's name, sync refuses the run instead of skipping the view (since 0.1.128).
- **Updates** — views are dropped and recreated when their definition changes (there is no `ALTER VIEW`). The definition is the entry table, the joins **and their `ON` conditions**, `@db.view.filter`, `@db.view.having`, the materialized flag and the field set (since 0.1.128; before, join conditions and `having` were not part of it). `@db.ignore` fields are not part of the definition and are not selected by the generated `CREATE VIEW`.
- **Views over views** — a view is created after the views it reads and recreated with them; see [What gets synced → Views](/sync/what-gets-synced#views-that-read-views).
- **First-row joins and computed columns** (since 0.1.147) — the ordering of a [first-row join](./#first-row-joins) (keys, directions, the appended primary key) and every [computed column](./computed-columns) expression are part of the definition: changing one recreates the view. They are recorded only when present, so views without them hash exactly as before — upgrading recreates nothing. An adapter whose `viewCapabilities()` lacks the feature makes sync refuse the view.
- **Renames** — track view renames with `@db.view.renamed` so sync drops the view under its old name and creates it under the new one (instead of leaving the old view behind):

```atscript
@db.view 'premium_users'
@db.view.renamed 'vip_users'
@db.view.for User
@db.view.filter `User.status = 'active'`
export interface PremiumUsers {
    id: User.id
    name: User.name
}
```

- **External views** — ignored by sync entirely
- **Materialized views on PostgreSQL** (since 0.1.205) — a sync that finds the view unchanged neither recreates nor refreshes it: it keeps its rows until you call `refresh()`. A changed definition drops it (`DROP MATERIALIZED VIEW`) and creates it again, populated. The first sync after upgrading to 0.1.205 recreates every `@db.view.materialized` view once, because it used to be a plain view: `plan()` shows it as an `alter`, the creation scans its sources, and its `GRANT`s are lost — re-grant them. Plain views are untouched.
- **Rebuilt tables** (since 0.1.205) — a sync that drops, recreates or retypes a table recreates the managed views reading it — see [What gets synced → Views that read views](/sync/what-gets-synced#views-that-read-views).

::: warning Upgrading to 0.1.128
Because join conditions and `having` now participate in the definition hash, every managed view that has joins, a filter or a having clause is recreated **once** on the first sync after upgrading. On PostgreSQL that discards the view's `GRANT`s (re-grant them), and a user-created view depending on a managed view makes the recreate fail with an `error` entry until it is dropped or the managed view is excluded from the inventory — sync never drops with `CASCADE`. On MongoDB materialized views are plain views, so the recreate is metadata-only.
:::

For full details on the sync process, see [Schema Sync](/sync/).

## Read-through on Backends without Native Views

A backend without views of its own — the [memory adapter](/adapters/memory) — cannot create a managed view. Since 0.1.205 it reads a **projection view** through its entry table instead: the view's rows are the table's rows, filtered by its `@db.view.filter`, with only the view's columns. Schema sync creates nothing for such a view. Before 0.1.205 a managed view on memory read as an empty table.

A view qualifies when:

| Rule | The view…                                                                                                                                                                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1   | is managed (`@db.view.for`) and not `@db.view.materialized`                                                                                                                                              |
| T2   | reads a table as its entry, not a view                                                                                                                                                                   |
| T3   | has no `@db.view.joins`, no `@db.agg.*` field, no `@db.view.having` and no `@db.compute` field                                                                                                           |
| T4   | reads each field from the entry's field of the same name and column — inherited through `extends`, an untyped same-name field, or `x: Entry.x` without a `@db.column` rename — and extracts no JSON leaf |
| T5   | may have `@db.ignore` and [host-computed](./host-computed) fields (they hold no column)                                                                                                                  |
| T6   | has a `@db.view.filter` that compares fields with values only (no field-to-field comparison), negates (`not (…)`) no optional field, and lists no `null` in an `in` / `not in`                           |

Any other managed view is refused — by `db.getView()` (every call) and by the schema sync [pre-flight](/sync/#pre-flight-refusals):

```
View "task_rows": MemoryAdapter has no native views, so the view is read through its entry table — that works for projection views only (no joins, aggregates, computed columns or renamed fields): it joins "customers"
```

Test views with joins, aggregates or computed columns on SQLite `:memory:` instead. External views are not affected: on memory they stay the adapter's own (provider-backed) objects. A custom adapter opts into read-through by returning `false` from [`supportsNativeViews()`](/adapters/creating-adapters#supports-native-views).

## Next Steps

- [Defining Views](./) — annotation reference for building views
- [Writable Views](./writable-views) — a view as its table's read model
- [Aggregation Annotations](./aggregations) — computing sums, averages, and counts in views
- [Querying Views](./querying-views) — read-only API for accessing view data
- [Schema Sync](/sync/) — how sync manages the full lifecycle of views and tables

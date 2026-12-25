---
description: "Create the views of the model in your database: with the shared SQL builder, with calculated columns and first-row joins, and what to do without views."
---

# Views

Users define [views](/views/) in the model: joins, filters, totals and calculations. In a database with views, your adapter creates them in `ensureTable`. Reading is the same as for a table: your `findMany` gets the name of the view.

## Create a view {#create}

`buildCreateView` writes the statement. This adapter extends the one of [Indexes and Foreign Keys](./sync-indexes):

```ts
// src/view-adapter.ts
import { ALL_VIEW_CAPABILITIES, isAtscriptDbView } from "@atscript/db";
import * as sql from "@atscript/db-sql-tools";
import { dialect, quote } from "./dialect.ts";
import { IndexAdapter } from "./index-adapter.ts";

export class ViewAdapter extends IndexAdapter {
  override async ensureTable() {
    const view = this._table;
    if (!isAtscriptDbView(view)) return super.ensureTable();
    this.driver.exec(
      sql.buildCreateView(dialect, this.table, view.viewPlan, view.getViewColumnMappings(), (ref) =>
        view.resolveFieldRef(ref),
      ),
    );
  }

  override async dropViewByName(name: string) {
    this.driver.exec(`DROP VIEW IF EXISTS ${quote(name)}`);
  }

  override async getObjectKind(name: string) {
    const text = "SELECT type FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')";
    return this.all({ sql: text, params: [name] })[0]?.type as "table" | "view" | undefined;
  }

  override viewCapabilities() {
    return ALL_VIEW_CAPABILITIES;
  }
}
```

```sql
CREATE VIEW IF NOT EXISTS "order_totals" AS
SELECT "orders"."customerId" AS "customerId", SUM("orders"."total") AS "revenue"
FROM "orders" GROUP BY "orders"."customerId"
```

- **Never use `instanceof` to recognize a view.** An app can load two copies of the library, and then you would create an empty table instead. Use `isAtscriptDbView(this._table)`, or `this._table.isView`.
- **When a view changes**, sync calls `dropViewByName` and then `ensureTable`. A missing view is no error, and [`CASCADE` is forbidden](./sync#tables) here too.
- **A view without a definition in the model**, an [external view](/views/view-types#external-views), is never created or dropped.
- **Convert values with `viewSourceField`**: see [Convert values](./values#format-value).

## What your views can do {#view-capabilities}

By default, sync refuses views with one of these features: `… is not supported by this adapter (viewCapabilities())`. Return what you support:

| In the set    | Feature                                                       | Needs with the shared builder                 |
| ------------- | ------------------------------------------------------------- | --------------------------------------------- |
| `"compute"`   | [calculated columns](/views/computed-columns), `@db.compute`  | `castDouble` in the dialect                   |
| `"firstJoin"` | [joins with only the first row](/views/joins#first-row-joins) | `limitOne`, if your database has no `LIMIT 1` |

`ALL_VIEW_CAPABILITIES` has both. The functions for totals must be in [`aggregateFns()`](./aggregates#aggregate-functions).

A view field that reads [inside a `@db.json` object](/views/special-fields) needs `jsonExtract`. For SQLite:

```ts
  jsonExtract(column, path, type) {
    const at = `${column}, ${jsonDollarPath(path)}`;
    if (type === "string") return `CASE json_type(${at}) WHEN 'text' THEN json_extract(${at}) END`;
    if (type === "boolean") return `CASE json_type(${at}) WHEN 'true' THEN 1 WHEN 'false' THEN 0 END`;
    return `CASE WHEN json_type(${at}) IN ('integer', 'real') THEN json_extract(${at}) END`;
  },
```

Return `NULL` if the value is missing or has another type. Never convert it: `"5"` is no number. The SQL must have no parameters.

If your database has schemas, set `schemaQualified: true`. Then the tables in the view get their [`@db.schema`](/api/tables).

## Write the definition yourself {#own-renderer}

Without SQL, read these two:

- **`view.viewPlan`**: `entryTable`, `joins`, `filter`, `having`, `materialized`. A join has a `targetTable`, a `condition`, and the name in `scope`, which conditions use. If `scope` differs from `targetTable`, it is an [alias](/views/joins#join-aliases-and-self-joins).
- **`view.getViewColumnMappings()`**: one entry per column, with the source or a function.

| If an entry has | Do this                                                                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expr`          | calculate it from other columns of the view. Floating-point numbers, and `null` for an empty value or a division by zero. Call `assertExprTreeArity(expr, path)` first |
| `pick`          | return only these keys of an object, never the whole object. The others may be [secret](/api/write-guards)                                                             |

A join with `first` takes one row only: the first by `first.order`, where an empty value is the smallest.

## Derived columns {#derived-columns}

A [derived column](/api/derived-columns) reads a value out of a JSON column of the same row. It needs the same `jsonExtract`. In `ensureTable` and `syncColumns`, go through `columnDescriptors`, and write these fields as generated columns:

```ts
const type = field.derived
  ? `${this.typeMapper(field)} GENERATED ALWAYS AS (${sql.derivedColumnExpr(dialect, field)})`
  : this.typeMapper(field);
```

No `NOT NULL` and no `DEFAULT` there. Return `generated: true` for them in [`getExistingColumns`](./sync#columns). If you [store objects](./values#nested-objects), there is nothing to do.

## Materialized views {#refresh-view}

A [materialized view](/views/view-types#materialized-views) stores its rows. If your database can do this, look at `viewPlan.materialized` in `ensureTable`, and write `refreshView()`, which reads the data again. Return `"materialized"` from `getObjectKind`. If not, create an ordinary view. Then `refresh()` does nothing, because the view is always up to date.

## Create all views again {#view-render-revision}

Sync creates a view again only if its definition in the model changes. If you correct a mistake in the way you write views, those that exist keep the mistake. So raise the number that `viewRenderRevision()` returns:

```ts
  override viewRenderRevision() {
    return "2";
  }
```

The next sync creates every view of your adapter once more. The default is `undefined`.

## Without views {#supports-native-views}

A store without views returns `false` from `supportsNativeViews()`. The table then reads a view [through its first table](/views/view-types#read-through-on-backends-without-native-views): only simple views work, without joins and totals. Sync creates nothing for them. Your adapter must obey `$select`, because a view may hide fields.

## Skip joins {#view-join-pruning}

A read that uses no column of a `left` join [does not need this join](/views/performance). Some databases find this out themselves. For others, read from `viewReadSource` instead of the name:

```ts
  override viewJoinPruning = true;

  override async findMany(query: DbQuery) {
    const from = this.viewJoinPruning
      ? sql.viewReadSource(dialect, this._table, this.table, query, "rows")
      : this.table;
    return this.all(sql.buildSelect(dialect, from, sql.buildWhere(dialect, query.filter), query.controls));
  }
```

The last argument is `"rows"`, `"count"` or `"aggregate"`. For a table, the function returns the name unchanged. All builders for reads take its result.

## Next steps

- [Schema Sync](./sync)
- [`SqlDialect` Reference](./sql-dialect)
- [Views](/views/), as the user sees them

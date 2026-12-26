---
description: "When schema sync creates a view again, what is lost then on PostgreSQL, renamed and removed views, and errors of external views."
---

# Views in Sync

[Views](/views/) have no rows of their own. So when a view changes, sync deletes it and creates it again. No data is at risk, and a [safe run](./safe-mode) does it too.

```text
Views:
  ~ [V] big_orders — recreated
      · definition changed
  ~ [V] huge_orders — recreated
      · upstream "big_orders" changed
```

The [command](./cli#destructive) asks before it does this, and `--check` ends with `2`, because rights on the view can get lost.

## When a view is created again {#recreated}

- Its fields, joins, filter or totals changed. Another order of the fields is no change.
- A view that it reads is created again.
- A table that it reads is built again, or a column that it reads gets another type.

A field that you add to the table does not concern the view, and neither do labels or rules such as `@expect.min`.

The table and the view can change in the same sync. If you remove a field from both, sync deletes the view first, then the column, and creates the view again.

## Order {#order}

A view may [read another view](/views/define#views-over-views). Sync creates each view after the ones that it reads, and deletes them in the opposite order. If one of them fails, the views that read it are not created: `Upstream view "big_orders" failed — "huge_orders" was not created over it`. The next run tries again.

## On PostgreSQL {#postgresql}

- **`GRANT`s on the view are lost** when it is created again. Give them again in your deployment script, or set default rights in the database with `ALTER DEFAULT PRIVILEGES`.
- **A [materialized view](/views/view-types#materialized-views) is filled again**, which reads all its tables. A view that did not change keeps its old rows: sync does not refresh it.
- **A view of your own that reads a view of the model blocks the change:**

  ```text
  ✗ [V] big_orders — error
      View sync failed on big_orders: cannot drop view big_orders because other objects depend on it
  ```

  Drop your view, sync, and create it again. Or describe it in an `.as` file, then sync does this for you. The same holds for a view of your own over a table whose column is deleted or changed.

MySQL does not stop here. If a column is gone, your own view fails when somebody reads it. SQLite refuses to delete a column that a view of yours reads.

On SQL Server a schema-bound view of your own blocks a change of a column that it reads, and the message [names it](/adapters/mssql-schema#dependants). A [materialized view](/adapters/mssql-views#views) is a normal view there, always up to date, so nothing is filled again. Which views fail at sync there is on [Views and Derived Fields on SQL Server](/adapters/mssql-views#views).

## Rename and remove {#rename}

`@db.view.renamed 'old_name'` gives a view another name. Without it, sync creates the new view and deletes the old one, which comes to the same.

A view that you remove from the models is deleted. If another view still reads it, the run is refused: `Cannot drop view "big_orders": it is still referenced by view "huge_orders"`. The memory database has [no views](/views/view-types#read-through-on-backends-without-native-views): nothing is created there.

## The name is taken {#name-conflict}

If a table has the name of a view, or the other way round, the run is refused:

```text
✖ refused: [V] big_orders
    A physical table "big_orders" exists where managed view "big_orders" is declared — drop or rename it
```

## External views {#external}

An [external view](/views/view-types#external-views) belongs to somebody else. Sync never creates, changes or deletes it, but checks that it is there and has the columns of the model:

```text
✗ [E] legacy_report — error
    External view "legacy_report" is missing columns: total
```

- **[The command](./cli)** stops at this error and changes nothing, in no other table either. Create the view first, or take it out of the models.
- **`syncSchema()`** does everything else, and the result is `failed` once. The next call with the same models says `up-to-date`, and does not complain again. To check once more, use `force: true`, or [`planSchema()`](./programmatic), which shows the error each time.

## Next steps

- [Materialized and External Views](/views/view-types)
- [Schema Changes on PostgreSQL](/adapters/postgresql-schema)

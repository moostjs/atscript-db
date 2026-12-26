---
description: Why a view with many joins can still be fast - left joins that a read does not need are left out, which joins qualify, and when to switch it off.
---

# Joins That Are Skipped

A list view often joins five tables, and most reads need only some of them. Atscript DB leaves out each join that a read does not use. Here `OrderLine` is the view of [Join Tables](/views/joins), but with `'left'` for all three joins:

```ts
const lines = db.getView(OrderLine);

await lines.count({ filter: { quantity: { $gte: 2 } } });
// reads only the table of the items

await lines.findMany({ controls: { $select: ["quantity", "product"], $limit: 20 } });
// joins only the products
```

The result is always the same as with all joins. You get this without a setting on SQLite, MySQL and MongoDB. PostgreSQL does it by itself. On SQL Server, Atscript DB reads every view as it is stored.

## Which joins can be skipped

A join is left out only if both are true:

1. **The read does not use it.** No column of it is in `$select`, in the filter, in `$sort` or in a group, no computed column that is read needs it, and no other join that is read needs it. Without `$select` a read uses all columns.
2. **It can neither add nor remove rows.** It must be a `'left'` join that finds one row at most, such as `Customer.id = Order.customerId`. The [three ways to reach this](/views/writable-views#the-row-rule) are the same as for a writable view.

So these are always read: inner joins, joins that the filter of the view uses, and joins with `or` or `not`. A view with totals and a [materialized or external view](/views/view-types) are read as they are.

## What you can do

- **Pass `$select`** on lists that are read often.
- **Use `'left'`** where it gives the same rows, for example over a required foreign key. An inner join is never left out.
- **Declare the unique index** with [`@db.index.unique`](/api/indexes), if you join by something other than the primary key.

## Switch it off {#switch}

Such a read does not use the view in the database, but its definition from your model, directly on the tables. That matters in two cases:

- The database user may read the view, but not the tables.
- Somebody changed the view in the database by hand.

Then read the view as it is stored:

```ts
const db = createAdapter("./shop.db", { viewJoinPruning: false }); // all views

db.getAdapter(OrderLine).viewJoinPruning = false; // only this one
```

The option is the same for MySQL and MongoDB, also as an option of `new SqliteAdapter(driver, { … })`, `MysqlAdapter` and `MongoAdapter`.

## Next steps

- [Join Tables](/views/joins)
- [Indexes](/api/indexes)

---
description: "Queries that behave or perform differently on MongoDB: upper and lower case, related rows and their indexes, estimated counts, renamed fields, views."
---

# Queries and Views on MongoDB

Queries are the same on every database. This page has what is special on MongoDB: which indexes related rows need, how text without regard to case is compared, and how to count a large collection fast.

## Index the fields that connect rows {#indexes}

MongoDB creates no index for a relation. Without one, **each customer reads all orders** as soon as you load or filter by orders. Give the field an index:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.column.collate 'nocase'
    city: string

    tenant: string

    @db.rel.from
    orders: Order[]
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.column.collate 'nocase'
    status: string

    total: number

    @db.rel.FK
    @db.index.plain
    customerId: Customer.id

    @db.rel.to
    customer?: Customer
}
```

| Relation                | Needs an index on                                                   |
| ----------------------- | ------------------------------------------------------------------- |
| `@db.rel.from`          | the foreign key of the other table, `Order.customerId`              |
| `@db.rel.via`           | both foreign keys of the table between                              |
| `@db.rel.to`            | nothing: it reads by the key of the other table, which has an index |
| a key of several fields | one [index over all of them](/api/indexes#composite-indexes)        |

MongoDB uses these indexes from version 5.0 on.

## Filter by related rows {#relational-predicates}

[`$some` and `$none`](/api/related-filters) look up the related rows of **every row that passes your other conditions**, before the page is cut:

```ts
await customers.findMany({
  filter: { tenant: "acme", orders: { $some: { total: { $gte: 100 } } } },
  controls: { $sort: { id: 1 }, $limit: 20 },
});
```

If 5,000 customers have the tenant `acme`, MongoDB looks up the orders of all 5,000 for a page of 20. An index on the sort field does not help. So add conditions on the table itself, here `tenant`, and give these an index.

### Writes are two steps {#relational-writes}

`updateMany()`, `replaceMany()` and `deleteMany()` with such a filter first find the rows and then change them. In between, somebody can pay an order, and the wrong row is changed. Use a [transaction](./mongodb#transactions) when that matters:

```ts
await db
  .getAdapter(Order)
  .withTransaction(() =>
    orders.updateMany(
      { status: "new", customer: { $some: { tenant: "acme" } } },
      { status: "cancelled" },
    ),
  );
```

## Upper and lower case {#collation}

`@db.column.collate 'nocase'` makes `"berlin"` equal to `"Berlin"`, and `'unicode'` also `"José"` to `"Jose"` ([Compare Text](/api/collation)). A simple read does this with an index. But MongoDB can compare without regard to case only for a whole query, not for one field. That has consequences:

| Query                                                                 | A `'nocase'` field                                                                        | A `'unicode'` field                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------- |
| simple reads, also searches                                           | all comparisons ignore case                                                               | all comparisons ignore case, accents  |
| with `$some` or `$none`, [totals](/api/aggregation), [views](/views/) | `=`, `$ne`, `$in`, `$nin` ignore case, but use no index. `$gt`, `$lt` and so on are a 400 | every comparison with a text is a 400 |
| groups and `countDistinct` of a total or a view                       | ignore case. A group shows one of its spellings                                           | **exact**                             |
| `updateMany`, `replaceMany`, `deleteMany`                             | **exact**. With `$some` or `$none`: ignores case                                          | **exact**                             |

The error is `REL_FILTER_NOT_SUPPORTED` with related rows and `NOT_SUPPORTED` in totals and views. `$regex` and `$exists` always work.

::: danger Do not limit access by a range of texts
If a query compares a `'nocase'` field, **ranges on all other text fields ignore case too**. With the tenants `acme` and `ACME`:

```ts
const tenant = { $gte: "a", $lt: "b" };
await customers.count({ filter: { tenant } }); // 1: only "acme"
await customers.count({ filter: { tenant, city: "berlin" } }); // 2: "ACME" as well
```

Single values and `$in` stay exact: `{ tenant: "acme" }` never finds `ACME`.
:::

More details:

- `$sort` ignores case only if the filter uses a `'nocase'` field too. Otherwise capital letters come first.
- The conditions inside a view compare the exact text: `@db.view.filter`, joins, and the condition of an `@db.agg.*`. `@db.view.having` ignores case for `=`, `!=` and `in` on a `'nocase'` field that the view groups by.
- Groups of a `'nocase'` field take longer than exact ones, most of all with capital letters beyond A to Z, such as `Ö` or `Б`. In a test, 200,000 rows took 0.5 seconds instead of 0.02.
- When you load related rows with a `$skip` or `$limit` and a filter on a `'nocase'` field, the app reads all matching rows and cuts the page in memory.
- `é` can be stored as one character or as two. Only simple reads take them as equal. Store one form: `value.normalize("NFC")`.

The easiest way around all of this is [`@normalize.lowercase`](/api/normalization): the text is stored in one form, and every comparison is exact and fast.

## Count a large collection fast {#estimated-count}

`count()` without a filter counts every document. So do `findManyWithCount()` and, over HTTP, `GET /pages`. For a collection with millions of rows you can take the number from the metadata instead:

```ts
import { createAdapter } from "@atscript/db-mongo";

const db = createAdapter("mongodb://localhost:27017/shop", {
  estimatedCount: ["events", "audit_log"],
});
```

`true` does it for all collections. Counts with a filter, of a view, and in a transaction stay exact. The estimated number can be wrong after the server crashed, and on a sharded cluster it also counts copies that are left over from moving data.

## Searches have a limit {#search-limit}

`search()` and `geoSearch()` return **at most 1,000 rows** if you give no `$limit`. SQL databases return all. `searchWithCount()` has no such limit.

## Renamed fields {#renamed-fields}

`@db.column` gives a field another name in the database ([Custom Column Names](/api/tables#custom-column-names)). On MongoDB that works for fields at the top of the document, also for a whole object:

```atscript
@db.column 'addr'
address: {
    city: string

    @db.column 'zip_code'
    zip: string
}
```

This is stored as `addr.city` and `addr.zip`. The name `zip_code` is ignored here, while an SQL database uses it. Your code always writes `address.zip`.

## Views {#views}

[Views](/views/) are views of MongoDB. What to know:

- **For a fast join**, the condition should be a single `=`, and the field of the joined table must be required and have an index. Other conditions work, but before MongoDB 5.0 they read the whole joined table for each row.
- **`not (…)` is true for an empty value.** `` @db.view.filter `not (Order.customerId = 1)` `` keeps orders without a customer. SQL databases leave them out. Write the case down: `` `Order.customerId != 1 and Order.customerId exists` ``.
- `matches` works in `@db.view.filter`, but not in the condition of a join.
- `@db.view.materialized` makes a normal view, which is always up to date.

## Next steps

- [Collections and Indexes on MongoDB](./mongodb-schema)
- [Filter by Related Rows](/api/related-filters)
- [Compare Text](/api/collation)

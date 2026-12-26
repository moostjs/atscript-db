---
description: "Read rows of a table or view: findMany, findOne, findById, count and findManyWithCount, with a filter and controls."
---

# Read Rows

A table has methods that read rows: all that match a filter, the first one, or only their number. A [view](/views/) has the same methods.

```ts
// src/orders.ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

const open = await orders.findMany({
  filter: { status: "new", total: { $gte: 10 } },
  controls: { $sort: { createdAt: -1 }, $limit: 20 },
});
```

A query has two parts, and you can leave out each of them:

- **`filter`** says which rows you want: here the new orders of 10 or more.
- **`controls`** says how you want them: in which order, how many, which fields, with which related rows. Every control starts with `$`.

## The shop {#shop}

The pages about reading and about totals use the same four tables. A customer has orders, an order has items, and each item names a product. An order without a customer comes from a guest.

::: details src/shop.as
```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique
    email: string.email

    name: string

    address?: {
        city: string
        country: string
    }

    @db.rel.from
    orders: Order[]
}

@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    status: 'new' | 'paid' | 'shipped'

    total: number

    note?: string

    @db.default.now
    createdAt: number.timestamp

    shippedAt?: number.timestamp

    @db.rel.FK
    customerId?: Customer.id

    @db.rel.to
    customer?: Customer

    @db.rel.from
    items: OrderItem[]
}

@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.default.increment
    id: number

    quantity: number.int

    price: number

    @db.rel.FK
    orderId: Order.id

    @db.rel.to
    order: Order

    @db.rel.FK
    productId: Product.id

    @db.rel.to
    product: Product
}

@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string

    price: number

    tags: string[]
}
```
:::

## The methods

| Method                       | Answers                                                               |
| ---------------------------- | --------------------------------------------------------------------- |
| `findMany(query)`            | a list of rows, `[]` if none matches                                  |
| `findOne(query)`             | the first row that matches, or `null`                                 |
| `findById(id, { controls })` | the row with this primary key or unique value, or `null`              |
| `count(query)`               | the number of rows that match the filter                              |
| `findManyWithCount(query)`   | `{ data, count }`: one page of rows, and the number of all that match |

```ts
const customers = db.getTable(Customer);

await customers.findById(1); // { id: 1, email: "ada@example.com", name: "Ada", … }
await customers.findById("ada@example.com"); // the same row: email is unique
await orders.findOne({ filter: { customerId: 1 }, controls: { $sort: { createdAt: -1 } } });
await orders.count({ filter: { status: "new" } }); // 2

const page = await orders.findManyWithCount({
  filter: { status: "new" },
  controls: { $sort: { id: 1 }, $limit: 1 },
});
page.data.length; // 1
page.count; // 2: $limit and $skip do not change it
```

`findMany()` and `count()` without an argument read and count the whole table. More about ids, also of several fields: [Name a Row](/api/row-ids).

::: warning An empty field is `null` or missing
An optional field without a value reads as `null` on SQLite, PostgreSQL, MySQL and SQL Server, and is missing from the row on MongoDB and in memory. The TypeScript type only says `note?: string`. So test with `order.note == null`, which is right for both.
:::

On PostgreSQL, MySQL, SQL Server and MongoDB, `findManyWithCount()` reads the page and the number one after the other. When somebody writes in between, the two can differ by that row.

## Which control works where

| Control                                                                    | What it does                                          | Works in                                                                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `$sort`, `$nulls`                                                          | [order of the rows](/api/sort-and-page)               | all reads, `aggregate()`                                                                |
| `$limit`, `$skip`                                                          | [part of the rows](/api/sort-and-page#skip-and-limit) | `findMany`, `findManyWithCount`, searches, `aggregate()`; `$skip` also in `findOne`     |
| `$select`                                                                  | [which fields](/api/select)                           | all reads; in `aggregate()` with a [form of its own](/api/aggregate-reference#controls) |
| `$with`                                                                    | [related rows](/relations/loading)                    | all reads                                                                               |
| `$rank`, `$fuzzy`, `$snippet`                                              | [text search](/search/)                               | `search`, `searchWithCount`                                                             |
| `$threshold`                                                               | [lowest similarity](/search/vector-search)            | `vectorSearch`, `vectorSearchWithCount`                                                 |
| `$minDistance`, `$maxDistance`                                             | [distance in metres](/search/geo-search)              | `geoSearch`, `geoSearchWithCount`                                                       |
| `$groupBy`, `$having`, `$rowOrder`, `$count`, `$from`, `$search`, `$index` | [totals](/api/aggregation)                            | `aggregate()`                                                                           |

- `count()` uses the filter only.
- `geoSearch` refuses `$sort`, because its rows come by distance. `vectorSearch` uses it on MongoDB only.
- TypeScript refuses a misspelled control. Plain JavaScript gets no error: `$sortt`, or `$groupBy` in `findMany()`, is ignored.

## When a query is refused

A query that cannot work throws a `DbError` with the code `INVALID_QUERY` before it reaches the database: an unknown field, a text where a number belongs, a negative `$limit`. `errors[0].path` names the field or the control:

```ts
import { DbError } from "@atscript/db";

const query = JSON.parse('{ "filter": { "total": { "$gte": "many" } } }');
try {
  await orders.findMany(query);
} catch (error) {
  if (!(error instanceof DbError)) throw error;
  error.code; // "INVALID_QUERY"
  error.errors[0].path; // "total"
  error.message; // Invalid filter value for "total" ($gte): expected a number, got "many"
}
```

Over HTTP this is a `400`. More about errors: [Handle Errors](/api/db-errors).

## Pass a query through your own function

The type for a query of any table is `DbReadQuery<any, any>`:

```ts
import type { AtscriptDbTable, DbReadQuery } from "@atscript/db";

export function firstPage(table: AtscriptDbTable, query: DbReadQuery<any, any>) {
  return table.findMany({ ...query, controls: { ...query.controls, $limit: 20 } });
}
```

The rows of such a function are not typed. Where you know the table, write the query inline: then TypeScript checks the fields, and the row has exactly the fields and relations you asked for.

## Next steps

- [Filter Rows](/api/filters): ranges, patterns, empty fields, and / or / not
- [Filter by Related Rows](/api/related-filters): customers with an open order
- [Sort and Page](/api/sort-and-page) and [Choose Fields](/api/select)
- [Totals per Group](/api/aggregation): counts and sums
- [Lock Rows While You Read](/api/locking-reads): inside a transaction

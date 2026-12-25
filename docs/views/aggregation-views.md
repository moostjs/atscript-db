---
description: Count, sum and average per group in a view - with a filter before and after, conditions for single totals, totals of joined rows, and one row for everything.
---

# Totals per Group in a View

A view can count and sum rows per group. The totals are columns, so you can filter, sort and page by them. The examples use [the shop](/api/queries#shop).

```atscript
import { Order } from './shop'

@db.view 'status_totals'
@db.view.for Order
export interface StatusTotal {
    @meta.id
    status: Order.status

    @db.agg.count
    orders: number

    @db.agg.sum 'total'
    revenue: number
}
```

```ts
await db.getView(StatusTotal).findMany({ controls: { $sort: { revenue: -1 } } });
// [
//   { status: "shipped", orders: 2, revenue: 113 },
//   { status: "paid", orders: 2, revenue: 64 },
//   { status: "new", orders: 2, revenue: 34 },
// ]
```

**Every field without `@db.agg.*` is part of the group.** Here that is `status`, so there is one row per status. With a second one, such as `customerId?: Order.customerId`, there is one row per combination.

`@db.agg.count`, `.countDistinct`, `.sum`, `.avg`, `.min` and `.max` are explained in [Aggregate Annotations](/views/aggregations).

Is the filter chosen by the caller, for example "orders of last month"? Then a view is the wrong tool: its totals are calculated over all rows. Use [`aggregate()`](/api/aggregation).

## Totals of joined rows {#multi-table-aggregation-views}

Join the tables, and give the total the type of the field that it reads. This view has one row per customer:

```atscript
import { Customer, Order } from './shop'

@db.view 'customer_totals'
@db.view.for Customer
@db.view.joins Order, `Order.customerId = Customer.id`, 'left'
export interface CustomerTotal {
    @meta.id
    id: Customer.id

    name: Customer.name

    @db.agg.count 'id'
    orders: Order.id

    @db.agg.max 'createdAt'
    lastOrder?: Order.createdAt
}
```

- **The type names the table.** `lastOrder?: Order.createdAt` takes the largest `createdAt` of the orders. With `lastOrder?: number` it would be a field of `Customer`.
- `orders: Order.id` looks like an id, but it is a number: how many orders have an `id`. Do not write `@db.agg.count` without a field here. That counts rows, and a customer without orders still has one row, so the answer would be 1 and not 0.
- With a left join, `sum`, `avg`, `min` and `max` are `null` when there is no row, so the field must be optional. Counts are 0.

::: warning Two joined lists multiply each other
If you join the orders and also the reviews of a customer, each order meets each review, and the sums are too large. Calculate one of them in [a view of its own](/views/define#views-over-views), and join that.
:::

## Filter before and after {#filter-and-having}

`@db.view.filter` chooses the rows that are counted. `@db.view.having` chooses the groups by their totals:

```atscript
import { Order } from './shop'

@db.view 'strong_statuses'
@db.view.for Order
@db.view.filter `Order.total >= 10`
@db.view.having `revenue > 100`
export interface StrongStatus {
    status: Order.status

    @db.agg.sum 'total'
    revenue: number
}
```

`@db.view.having` uses the names of the view, without a table: `revenue`, not `Order.total`. Write it **above** the interface. At the end of a file the compiler ignores it without a message. In a view without totals it is a compile error: use `@db.view.filter` there.

## Count only some rows {#conditional}

Each total can have a condition of its own, as its second value. So one view answers several questions:

```atscript
import { Order } from './shop'

@db.view 'customer_orders'
@db.view.for Order
export interface CustomerOrders {
    customerId?: Order.customerId

    @db.agg.count
    orders: number

    @db.agg.count '*', `status = 'new'`
    open: number

    @db.agg.sum 'total', `status != 'new'`
    revenue: number

    @db.agg.avg 'total', `status = 'shipped'`
    averageShipped?: number
}
```

```ts
await db.getView(CustomerOrders).findOne({ filter: { customerId: 2 } });
// { customerId: 2, orders: 2, open: 1, revenue: 40, averageShipped: null }
```

When no row fits, a count and a sum are `0`. The others are `null`, so their fields must be optional.

## One row for everything {#one-row}

If every field is a total, there is no group, and the view has exactly one row:

```atscript
import { Order } from './shop'

@db.view 'shop_totals'
@db.view.for Order
export interface ShopTotal {
    @db.agg.count
    orders: number

    @db.agg.sum 'total'
    revenue?: number
}
```

On SQL databases it is there even when no row matches: then `orders` is `0` and `revenue` is `null`. On MongoDB the view is empty then. So read it with `findOne()`, and be ready for `null`.

## Next steps

- [Computed Columns](/views/computed-columns): divide one total by another
- [Materialized Views](/views/view-types#materialized-views): store the totals instead of calculating them at each read
- [Totals per Group](/api/aggregation) with `aggregate()`

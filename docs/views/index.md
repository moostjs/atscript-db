---
description: A view joins tables, filters rows and calculates totals under a name of its own. You declare it in the .as file, sync creates it, and you read it like a table.
---

# Views

A view is a query with a name. You declare it in the `.as` file next to your tables: which table it reads, what it joins, which rows it has. [Schema sync](/sync/) creates it in the database, and you read it like a table.

The examples use the tables of [the shop](/api/queries#shop). This view lists the orders that are not shipped yet, each with the name of its customer:

```atscript
// src/views.as
import { Customer, Order } from './shop'

@db.view 'open_orders'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
@db.view.filter `Order.status != 'shipped'`
export interface OpenOrder {
    @meta.id
    id: Order.id

    total: Order.total
    customerName?: Customer.name
}
```

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { OpenOrder } from "./views.as.js";

const db = createAdapter("./shop.db");
const openOrders = db.getView(OpenOrder);

await openOrders.findMany({
  filter: { total: { $gte: 20 } },
  controls: { $sort: { total: -1 } },
});
// [
//   { id: 4, total: 40, customerName: "Bob" },
//   { id: 5, total: 25, customerName: null },
//   { id: 1, total: 24, customerName: "Ada" },
// ]
```

| Annotation                                    | It says                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| `@db.view 'open_orders'`                      | This interface is a view. Without a name, the view is called `OpenOrder` |
| <a id="entry-table"></a>`@db.view.for`        | The table that the view starts from, or another view                     |
| [`@db.view.joins`](/views/joins)              | Which row of another table belongs to each row                           |
| <a id="view-filters"></a>`@db.view.filter`    | Which rows the view has, as a [condition](/api/query-expressions)        |
| [`@db.view.having`](/views/aggregation-views) | Which groups the view has, when it calculates totals                     |
| [`@db.view.materialized`](/views/view-types)  | Store the rows of the view, on PostgreSQL                                |
| [`@db.view.writable`](/views/writable-views)  | Writes through this view go to its table                                 |

## View, relation or query? {#view-or-query}

A joined column is an ordinary column: you can filter by `customerName`, sort by it and page through the result. That is the main reason for a view.

| You want                                                         | Use                                            |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| filter or sort orders by a column of the customer                | a view with a [join](/views/joins)             |
| the customer as an object inside each order                      | a [relation](/relations/loading) and `$with`   |
| totals under a fixed name, to filter, sort and page like a table | a view with [totals](/views/aggregation-views) |
| totals over rows that the caller chooses, such as "last month"   | [`aggregate()`](/api/aggregation) on the table |
| a list with columns of other tables that the user can edit       | a [writable view](/views/writable-views)       |

## Pages

- [Define a View](/views/define): the fields, the columns of the table, the filter, a view over a view
- [Join Tables](/views/joins): inner and left joins, the same table twice, only the first row
- [JSON, Write-Only and Encrypted Fields](/views/special-fields): what a view shows of them
- [Totals per Group](/views/aggregation-views) and all [aggregate annotations](/views/aggregations)
- [Computed Columns](/views/computed-columns): calculate with the fields of the view
- [Fields Your Server Fills](/views/host-computed): values that are not in the database
- [Writable Views](/views/writable-views): read through the view, write to the table
- [Read a View](/views/querying-views): the methods, and which row an id names
- [Materialized and External Views](/views/view-types): stored rows, views that exist already, and views in memory
- [Joins That Are Skipped](/views/performance): why a view with many joins can still be fast

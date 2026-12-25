---
description: Write a view in an .as file - its fields, all columns of a table with extends, renamed fields, a filter, and a view that reads another view.
---

# Define a View

Each field of a view says where its value comes from: `Order.total` is the column `total` of the orders. The examples use [the shop](/api/queries#shop).

```atscript
import { Order } from './shop'

@db.view 'open_orders'
@db.view.for Order
@db.view.filter `Order.status != 'shipped'`
export interface OpenOrder {
    @meta.id
    orderId: Order.id

    total: Order.total
    note?: Order.note
}
```

`@db.view.for` names the table that the view reads. [`asc db sync`](/sync/) creates the view, and creates it again when you change it.

An interface is either a table or a view, never both.

## Fields {#what-a-field-reads}

- **The name is up to you.** `orderId: Order.id` renames the field. Nested fields work too: `city?: Customer.address.city`.
- **Another table must be [joined](/views/joins) first**, otherwise the compiler refuses the field: `Field "n" reads "Customer", which the view does not join`.
- **A field without a table** reads the field of the same name: `total: number` is `Order.total`. If the table has no such field, it is an error. If the type is another one, it is a warning.
- **An optional field must be optional in the view as well**: `note?: Order.note`. The compiler does not notice a forgotten `?`, and TypeScript then promises a text where the row has `null`.
- **A field can also be calculated**: a [total](/views/aggregation-views), a [computed column](/views/computed-columns), or a value that [your server fills](/views/host-computed).
- `@db.ignore` keeps a field in the type, but not in the database.
- A column behaves as in its table when you filter, sort or group by it. Annotations for storage, such as `@db.mysql.type`, have no effect on a view field. Only `@db.column 'name'` does: it names the column in the database.

An object is read as a whole, or in part. This view has the city of the address and nothing else:

```atscript
import { Customer } from './shop'

@db.view 'customer_cities'
@db.view.for Customer
export interface CustomerCity {
    @meta.id
    id: Customer.id

    address?: {
        city: string
    }
}
```

`address?: Customer.address` takes the whole object. For JSON, write-only and encrypted fields there are [a few more rules](/views/special-fields).

## All columns of the table: `extends` {#thin-views}

A view can take over every field of its table, and add only what is new:

```atscript
import { Customer, Order } from './shop'

@db.view 'order_rows'
@db.view.for Order
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
export interface OrderRow extends Order {
    customerName?: Customer.name
}
```

- The fields come with all their annotations: the primary key, labels, rules. When you add a field to `Order`, the view has it too.
- **The relations come along.** `$with: ["customer", "items"]` works on the view, and so do [filters by related rows](/api/related-filters).
- An index stays an index of the table. The view does not get one.
- To change a label only for the view, write an [`annotate OrderRow { … }` block](https://atscript.dev/packages/typescript/ad-hoc-annotations).
- A view extends the table of its `@db.view.for`, or interfaces that are neither table nor view. Everything else is refused: `A view extends only its @db.view.for entry or plain interfaces`.

::: warning Annotations of the table itself do not come along
`extends` takes over fields, not what stands above the interface. If the table names a database with `@db.space`, write the same line above the view, otherwise the view belongs to the default database (see [Several databases](/sync/model-manifest#multi-database-apps-db-space)). The same goes for `@db.schema`.
:::

## The key of a view {#identity}

A view has a primary key only if you give it one: write `@meta.id` above the field, as in the first example, or take it over with `extends`.

Without a key, everything else works, but `findById()` returns `null` for every id, and `GET /open_orders/one/1` answers `404`. Nothing warns you.

## Only some rows {#filters}

`@db.view.filter` takes a [condition](/api/query-expressions) over the table and everything that is joined:

```atscript
@db.view.filter `Order.status != 'shipped' and Order.total >= 10`
```

The filter is fixed. For a filter that depends on the user or on the day, filter when you [read](/views/querying-views), or on the server with [`transformFilter()`](/http/row-access).

## A view that reads a view {#views-over-views}

`@db.view.for` and `@db.view.joins` also take a view. Its fields are ordinary columns then, totals too:

```atscript
import { Customer, Order } from './shop'

@db.view 'customer_spending'
@db.view.for Order
export interface CustomerSpending {
    customerId?: Order.customerId

    @db.agg.sum 'total'
    spent: number
}

@db.view 'best_customers'
@db.view.for CustomerSpending
@db.view.joins Customer, `Customer.id = CustomerSpending.customerId`
@db.view.filter `CustomerSpending.spent >= 50`
export interface BestCustomer {
    name: Customer.name
    spent: CustomerSpending.spent
}
```

```ts
await db.getView(BestCustomer).findMany(); // [{ name: "Ada", spent: 88 }]
```

- Sync creates the views in the right order. When a view or a table changes, it also creates the views that read it again.
- A filter on `BestCustomer` runs after the totals of all customers are calculated. The database cannot use it to calculate less.
- A view cannot read itself, not even through another view.
- An [external view](/views/view-types#external-views) can be read like this as well.

## Next steps

- [Join Tables](/views/joins)
- [Read a View](/views/querying-views)
- [What sync does with views](/sync/views)

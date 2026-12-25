---
description: Foreign keys, one-to-many and many-to-many relations in .as models - the example schema, one read and one write with related rows, and the page for each topic.
---

# Relations

A relation connects rows of two tables: an order belongs to a customer, has items, and carries labels. You declare it in the `.as` file. Then you load and save the related rows together with the order.

## The shop {#shop}

All pages of this part use these tables:

```atscript
// src/shop.as
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.from
    orders: Order[]
}

@db.table 'orders'
@db.depth.limit 1
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.default 'new'
    status: 'new' | 'paid' | 'shipped'

    @db.rel.FK
    @db.rel.onDelete 'setNull'
    customerId?: Customer.id

    @db.rel.to
    customer?: Customer

    @db.rel.from
    items: OrderItem[]

    @db.rel.via OrderLabel
    labels: Label[]
}

@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.default.increment
    id: number

    quantity: number.int

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    orderId: Order.id

    @db.rel.FK
    @db.rel.onDelete 'restrict'
    productId: Product.id

    @db.rel.to
    product: Product
}
```

::: details Products and labels
```atscript
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string
    price: number
}

@db.table 'labels'
export interface Label {
    @meta.id
    @db.default.increment
    id: number

    name: string
}

@db.table 'order_labels'
export interface OrderLabel {
    @meta.id
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    orderId: Order.id

    @meta.id
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    labelId: Label.id
}
```
:::

There are two kinds of fields here:

- **Foreign keys**, such as `customerId`, are columns. They hold the key of the other row.
- **Relation fields**, such as `customer`, `items` and `labels`, are not columns. They are names under which you load and save the related rows.

| Annotation above a relation field | It gives you                              | In the shop      |
| --------------------------------- | ----------------------------------------- | ---------------- |
| `@db.rel.to`                      | the one row that a foreign key names      | `Order.customer` |
| `@db.rel.from`                    | the rows whose foreign key names this row | `Order.items`    |
| `@db.rel.via`                     | many-to-many, through a table between     | `Order.labels`   |

## Read and write

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

// An order with a new customer and two items; products 1 and 2 exist
await orders.insertOne({
  customer: { name: "Ada" },
  items: [
    { quantity: 2, productId: 1 },
    { quantity: 1, productId: 2 },
  ],
});

// Paid orders, each with its customer and its items
const paid = await orders.findMany({
  filter: { status: "paid" },
  controls: { $with: ["customer", "items"] },
});
```

Without `$with`, no related rows are loaded.

## Pages

- [Foreign Keys](/relations/foreign-keys): the column that names a row of another table
- [Relation Fields](/relations/navigation): one row, a list, one-to-one, a tree, a list with a fixed filter
- [Many-to-Many](/relations/many-to-many): the table between
- [Delete and Update Rules](/relations/referential-actions): what happens to the items when an order is deleted
- [Load Related Rows](/relations/loading): `$with`, with filter, order and limit of its own
- [Write Related Rows](/relations/deep-operations): insert and replace a whole tree, and who may do it
- [Patch Related Rows](/relations/patches): add, change or remove single related rows
- [Nested Write Rules](/relations/nested-write-rules): levels, keys and errors, as a reference

To find orders by their customer or items, see [Filter by Related Rows](/api/related-filters). For joins and totals, use a [view](/views/).

## Declaring a foreign key {#declaring-a-foreign-key}

`@db.rel.FK` above a field whose type is a field of another table, such as `customerId: Customer.id`. See [Foreign Keys](/relations/foreign-keys).

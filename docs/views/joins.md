---
description: Bring columns of other tables into a view - inner and left joins, several tables in a row, the same table twice, and only the newest or the most expensive row.
---

# Join Tables

A join adds the columns of another table to each row of a view. It names the table, the condition, and what happens to rows without a partner. The examples use [the shop](/api/queries#shop).

```atscript
import { Customer, Order, OrderItem, Product } from './shop'

@db.view 'order_lines'
@db.view.for OrderItem
@db.view.joins Product, `Product.id = OrderItem.productId`
@db.view.joins Order, `Order.id = OrderItem.orderId`
@db.view.joins Customer, `Customer.id = Order.customerId`, 'left'
export interface OrderLine {
    @meta.id
    id: OrderItem.id

    product: Product.name
    quantity: OrderItem.quantity
    customerName?: Customer.name
}
```

```ts
await db.getView(OrderLine).findMany({
  filter: { customerName: "Ada" },
  controls: { $sort: { product: 1, id: 1 }, $select: ["product", "quantity"] },
});
// [
//   { product: "Green tea", quantity: 2 },
//   { product: "Green tea", quantity: 2 },
//   { product: "Teapot", quantity: 1 },
// ]
```

## Inner or left {#kinds}

| Third value        | A row without a partner                 | Example                              |
| ------------------ | --------------------------------------- | ------------------------------------ |
| none, or `'inner'` | is not in the view                      | every item has a product             |
| `'left'`           | stays, and the joined fields are `null` | the order of a guest has no customer |

**Fields of a left join must be optional**, `customerName?: Customer.name`. The compiler checks it. Counts and conditional sums are the exception: without a partner they are `0`.

- The joins are carried out in the order in which you write them. A condition can use the table of `@db.view.for` and every join above it, as `Order.customerId` does here.
- If the condition fits several rows, the view has several rows. An order with two items, joined with its items, is there twice. If you want totals of the items, [group the view](/views/aggregation-views). If you want one item, see [below](#first-row-joins).
- A join can also name a [view](/views/define#views-over-views).

::: warning A filter can undo a left join
`` @db.view.filter `Customer.name != 'Ada'` `` is not true for a guest, because there is no name to compare. So the orders of guests disappear. If the condition is only about which customer to join, write it into the join:

```atscript
@db.view.joins Customer, `Customer.id = Order.customerId and Customer.name != 'Ada'`, 'left'
```

Now all orders stay, and those of Ada have no name.
:::

## The same table twice {#join-aliases-and-self-joins}

Each table can be joined once under its own name. For a second join, give the table another name with `@db.alias`. An employee has a manager and a mentor, who are employees too:

```atscript
@db.table 'employees'
export interface Employee {
    @meta.id
    id: number

    name: string
    managerId?: Employee.id
    mentorId?: Employee.id
}

@db.alias Employee
export type Manager = Employee

@db.alias Employee
export type Mentor = Employee

@db.view 'staff'
@db.view.for Employee
@db.view.joins Manager, `Manager.id = Employee.managerId`, 'left'
@db.view.joins Mentor, `Mentor.id = Employee.mentorId`, 'left'
export interface StaffRow {
    @meta.id
    id: Employee.id

    name: Employee.name
    managerName?: Manager.name
    mentorName?: Mentor.name
}
```

- The alias must have this form: `export type Manager = Employee`, with the same table in `@db.alias`. The table can also be a view, but not another alias.
- It is only a name inside views. It cannot stand in `@db.view.for`, it is not created in the database, and `db.get(Manager)` is an error.
- An alias can be joined once per view. Declare another one for a third join.

## Only the first row {#first-row-joins}

An order has several items, but the list should show only the most expensive one. Add an order as the fourth value. Then only the first row in this order is joined:

```atscript
import { Order, OrderItem, Product } from './shop'

@db.alias OrderItem
export type MainItem = OrderItem

@db.view 'order_heads'
@db.view.for Order
@db.view.joins MainItem, `MainItem.orderId = Order.id`, 'left', `price desc`
@db.view.joins Product, `Product.id = MainItem.productId`, 'left'
export interface OrderHead {
    @meta.id
    id: Order.id

    total: Order.total
    mainPrice?: MainItem.price
    mainProduct?: Product.name
}
```

```ts
await db.getView(OrderHead).findById(2);
// { id: 2, total: 64, mainPrice: 40, mainProduct: "Teapot" }
```

- All fields of the join come from the same row. A later join can follow it, as `Product` does here.
- The order is a list of fields of the joined table, each with `asc` (the default) or `desc`: `` `price desc, quantity` ``. Rows that are still equal are ordered by the primary key, so the choice is always the same.
- You must write `'left'` or `'inner'` before it. `'inner'` leaves out orders without items.
- The table needs a primary key of exactly one field.
- You can order by simple fields only: no object, list, JSON, [write-only](/http/write-only) or [encrypted](/api/encryption) field.
- `null` counts as the smallest value: first with `asc`, last with `desc`.
- Text is ordered as the database [compares it](/api/collation). For the same choice on every database, order by a number or a time.
- With an alias you can join the same table a second time, for example to count all items in the same view.

## Next steps

- [Totals per Group](/views/aggregation-views): sum and count joined rows
- [Joins That Are Skipped](/views/performance): what a join costs
- [Conditions in the Model](/api/query-expressions): everything that a condition can have

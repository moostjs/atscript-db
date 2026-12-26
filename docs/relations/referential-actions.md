---
description: What happens to related rows when a row is deleted or its key changes - cascade, restrict, setNull, setDefault and noAction, and where the databases differ.
---

# Delete and Update Rules

When somebody deletes a customer, what happens to their orders? `@db.rel.onDelete` above a foreign key answers this question:

```atscript
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    // The customer is deleted: the order stays, without a customer
    @db.rel.FK
    @db.rel.onDelete 'setNull'
    customerId?: Customer.id
}

@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.default.increment
    id: number

    // The order is deleted: its items go too
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    orderId: Order.id

    // A product cannot be deleted while an item refers to it
    @db.rel.FK
    @db.rel.onDelete 'restrict'
    productId: Product.id
}
```

## The rules {#db-rel-ondelete}

| Rule                     | SQLite, PostgreSQL, MySQL, SQL Server                    | MongoDB, memory                                       |
| ------------------------ | -------------------------------------------------------- | ----------------------------------------------------- |
| `'cascade'`              | the rows that refer to it are deleted too                | the same                                              |
| `'restrict'`             | the delete is refused                                    | the same                                              |
| `'setNull'`              | the foreign key becomes `null`                           | the same                                              |
| `'setDefault'`           | the foreign key gets its `@db.default`. **Not on MySQL** | gets its `@db.default`                                |
| `'noAction'`, or no rule | the delete is refused                                    | **the row is deleted, and the keys point to nothing** |

On SQL Server, Atscript DB runs `cascade`, `setNull` and `setDefault` itself, so a `DELETE` in your own SQL is refused while other rows refer to the row, whatever the rule. See [SQL Server](/adapters/mssql#foreign-keys).

::: warning Always write a rule
Without one, the same code protects your rows on PostgreSQL and leaves broken references on MongoDB. Tests in memory do not show the difference either: there the delete works as on MongoDB. With `'restrict'` it is refused everywhere.
:::

## Delete the related rows: `cascade`

For rows that make no sense alone, such as the items of an order. It goes on from table to table: if items had notes with `'cascade'`, the notes would be deleted as well.

```ts
await orders.deleteOne(1); // the order, its items and its links to labels
```

A delete that goes more than 15 levels deep on MySQL, or more than 100 on SQL Server, MongoDB and in memory, is refused. This can only happen in a very deep [tree](/relations/navigation#a-tree-in-one-table).

## Refuse the delete: `restrict`

```ts
await products.deleteOne(1);
// DbError "CONFLICT":
// Cannot delete from "products": referenced by child records (RESTRICT)
```

`errors[0].code` is `FK_RESTRICT`. The REST API answers with 409. Delete the items first, or point them to another product.

## Clear the key: `setNull`

The foreign key must be optional (`?` or `| null`), otherwise the compiler reports an error.

```ts
await customers.deleteOne(1);
await orders.findById(1); // { id: 1, status: "paid", customerId: null }
```

## Use a default: `setDefault`

The rows get a fixed replacement, for example the category "Other":

```atscript
@db.rel.FK
@db.rel.onDelete 'setDefault'
@db.default 1
categoryId: Category.id
```

- The row with the default key must exist, or the delete is refused with `CONFLICT`.
- Without a `@db.default` the compiler warns. An optional key then becomes `null`. With a required one, the delete fails.
- MySQL does not have this rule. There [schema sync](/sync/) refuses the model: use `'setNull'`, `'cascade'` or `'restrict'`.

## When a key changes: `@db.rel.onUpdate` {#db-rel-onupdate}

You need it only when a foreign key refers to a value that can change, such as a unique code. It takes the same rules:

```atscript
@db.rel.FK
@db.rel.onDelete 'restrict'
@db.rel.onUpdate 'cascade'
countryCode: Country.code
```

With `'cascade'`, a new code in `countries` is written to all rows that refer to it. Without a rule, SQLite, PostgreSQL, MySQL and SQL Server refuse to change a code that is in use (`FK_VIOLATION`).

::: warning Not on SQL Server, MongoDB and in memory
On SQL Server, a code that is in use cannot change with any rule: `FK_VIOLATION`, and the other rows keep the old code. Insert the row with the new code, point the other rows to it, and delete the old row, in one [transaction](/api/transactions).

On MongoDB and in memory, `@db.rel.onUpdate` does nothing, and the old code stays in the other rows. Change them yourself, in the same transaction.
:::

## Keys of several fields {#composite-foreign-keys}

Write the rule above exactly one of the fields. It applies to the whole key:

```atscript
@db.rel.FK 'line'
@db.rel.onDelete 'cascade'
orderId: OrderLine.orderId

@db.rel.FK 'line'
lineNo: OrderLine.lineNo
```

With `'setNull'`, all fields of the key must be optional.

## Next steps

- [Foreign Keys](/relations/foreign-keys)
- [Handle Errors](/api/db-errors): catch a refused delete
- [Foreign Keys in Schema Sync](/sync/keys-and-indexes#foreign-keys): how a changed rule reaches the database

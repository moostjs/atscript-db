---
description: Declare a foreign key in an .as model - required and optional keys, two keys to one table, keys of several fields, keys in nested objects, and the errors of the compiler.
---

# Foreign Keys

A foreign key is a field that holds the key of a row in another table. The database then refuses an order for a customer that does not exist.

## Declare a foreign key

Give the field the type of the key it refers to, and add `@db.rel.FK`:

```atscript
@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.default.increment
    id: number

    quantity: number.int

    @db.rel.FK
    orderId: Order.id

    @db.rel.FK
    productId: Product.id
}
```

`Order.id` means ["the field `id` of `Order`"](https://atscript.dev/packages/typescript/type-paths). For TypeScript it is the type of that field, here `number`. The field you refer to must be the primary key (`@meta.id`) or unique (`@db.index.unique`), and belong to a `@db.table`.

A write with a key that does not exist is refused:

```ts
await items.insertOne({ quantity: 1, orderId: 99, productId: 1 });
// DbError "FK_VIOLATION":
// References a non-existent record in "orders"
```

SQLite, PostgreSQL, MySQL and SQL Server check this themselves. On MongoDB and in memory, Atscript DB checks it before the write, so there a [field operation](/api/update-patch) (`$inc`, `$dec`, `$mul`) on a key is refused with `NOT_SUPPORTED`: its result is not known before the write.

What happens to the items when you delete the order is up to you: see [Delete and Update Rules](/relations/referential-actions). To load the order of an item, add a [relation field](/relations/navigation).

::: tip The annotation makes the difference
Without `@db.rel.FK`, `orderId: Order.id` is an ordinary number column. Nothing checks it.
:::

## Optional keys

With `?`, a row can do without the other row:

```atscript
@db.rel.FK
customerId?: Customer.id
```

Then `customerId` may be left out or `null`: an order of a guest. `customerId: Customer.id | null` makes the same column. The only difference is the TypeScript type, in which the field is always there. If you use [Atscript UI](https://ui.atscript.dev/forms/references#clearing-a-reference), write `?`: its picker for related rows needs that form.

## Two keys to the same table {#aliases}

When a table refers to another one twice, give each key a name of your choice, an **alias**:

```atscript
@db.table 'gift_cards'
export interface GiftCard {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK 'buyer'
    buyerId: Customer.id

    @db.rel.FK 'recipient'
    recipientId?: Customer.id
}
```

[Relation fields](/relations/navigation#aliases) use the alias to say which key they follow.

## Keys of several fields {#composite-foreign-keys}

If the primary key of the other table consists of several fields, refer to all of them, with one alias. Together they are one foreign key:

```atscript
@db.table 'order_lines'
export interface OrderLine {
    @meta.id
    orderId: number

    @meta.id
    lineNo: number

    product: string
}

@db.table 'shipments'
export interface Shipment {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK 'line'
    orderId: OrderLine.orderId

    @db.rel.FK 'line'
    lineNo: OrderLine.lineNo
}
```

## Keys in a nested object

A foreign key can stand in a nested object, at any depth. It is checked like the others:

```atscript
delivery?: {
    street: string

    @db.rel.FK
    pickupPointId: PickupPoint.id
}
```

It cannot stand in a list or in a [`@db.json`](/api/storage) field, because such a value is stored as a whole. Make a table for the items of the list instead.

::: warning With a named interface there is no error
With `lines: Line[]`, or `@db.json` above `line: Line`, where `Line` is an interface of its own with a `@db.rel.FK` inside, the compiler says nothing. The key is not checked by anybody. It is only a hint for a picker in a form.
:::

## Errors of the compiler

| Message                                                     | What to do                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- |
| `… requires a chain reference type (e.g. User.id …)`        | write the type as `Customer.id`, not `number`. Only `\| null` may be added |
| `… is not a primary key (@meta.id) or unique … field`       | refer to the primary key, or make the other field unique                   |
| `… is one column of a composite primary key`                | refer to [all fields of the key](#composite-foreign-keys)                  |
| `… is not a field of a @db.table`                           | refer to the table, not to a view or a plain interface                     |
| `Multiple @db.rel.FK fields resolve to type 'Customer'`     | add [aliases](#aliases)                                                    |
| `… cannot sit inside an array`, `… inside a @db.json field` | make a table of its own                                                    |

If you only want a picker for the values in a form, and no check in the database, use [`@ui.valueHelp`](/adapters/value-help#ui-value-help) instead of a foreign key.

## Next steps

- [Relation Fields](/relations/navigation): load the other row by a name
- [Delete and Update Rules](/relations/referential-actions)
- [Write Related Rows](/relations/deep-operations): save both rows in one call

---
description: Relation fields in .as models - the row behind a foreign key, the list of rows that refer to a row, one-to-one, trees, aliases, filtered relations, and relations that API clients may filter by.
---

# Relation Fields

A relation field is a name for the related rows: `customer` in an order, `items` in an order, `orders` in a customer. It is not a column. You load it with [`$with`](/relations/loading), and you can [write through it](/relations/deep-operations).

Each relation field needs a [foreign key](/relations/foreign-keys) in one of the two tables. The examples belong to [the shop](/relations/#shop).

## The one related row: `@db.rel.to` {#db-rel-to}

The foreign key is in this table. The field has the type of the other table:

```atscript
@db.rel.FK
customerId?: Customer.id

@db.rel.to
customer?: Customer
```

If the key is optional, make the relation field optional too. Then TypeScript reminds you that there may be no customer.

## The list of related rows: `@db.rel.from` {#db-rel-from}

The foreign key is in the other table. The field is a list:

```atscript
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.from
    items: OrderItem[]
}

@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.FK
    orderId: Order.id
}
```

You can declare one direction or both. Declare only what you want to load.

## One-to-one

If a customer has at most one profile, make the foreign key unique, and leave out the `[]`:

```atscript
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.from
    profile?: Profile
}

@db.table 'profiles'
export interface Profile {
    @meta.id
    @db.default.increment
    id: number

    birthday?: string

    @db.rel.FK
    @db.index.unique
    customerId: Customer.id
}
```

Without `@db.index.unique` the compiler warns you, because a second profile would be possible.

## Many-to-many: `@db.rel.via` {#db-rel-via-many-to-many}

An order has many labels, and a label is on many orders. This needs a table between the two: see [Many-to-Many](/relations/many-to-many).

## A tree in one table

A table can refer to itself, for example for categories in categories:

```atscript
@db.table 'categories'
export interface Category {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.FK
    @db.rel.onDelete 'cascade'
    parentId?: Category.id

    @db.rel.to
    parent?: Category

    @db.rel.from
    children: Category[]
}
```

Each `children` in `$with` loads one level of the tree.

## Several relations to the same table {#aliases}

With two foreign keys to the same table, an alias says which key a relation field follows. Use the same name on both sides:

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

    @db.rel.to 'buyer'
    buyer: Customer

    @db.rel.to 'recipient'
    recipient?: Customer
}

@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.from 'buyer'
    bought: GiftCard[]

    @db.rel.from 'recipient'
    received: GiftCard[]
}
```

## Only some of the rows: `@db.rel.filter` {#db-rel-filter}

A relation can have a fixed condition. It may stand next to the full list, over the same foreign key:

```atscript
@db.table 'customers'
export interface Customer {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.from
    orders: Order[]

    @db.rel.from
    @db.rel.filter `Order.status = 'new'`
    openOrders: Order[]
}
```

The condition always applies: when you load `openOrders`, together with a filter of your own, and when you [filter customers by it](/api/related-filters). It works above all kinds of relations.

It compares fields with values. Two fields cannot be compared. For many-to-many, a condition may also use the table between, joined with `and`:

```atscript
@db.rel.via OrderLabel
@db.rel.filter `OrderLabel.pinned = true and Label.name != 'internal'`
pinnedLabels: Label[]
```

A single condition with `or` cannot mix the two tables. The syntax is in [Conditions in the Model](/api/query-expressions).

## Let API clients filter by a relation: `@db.rel.filterable` {#db-rel-filterable}

Clients of the [REST API](/http/) may filter orders by their customer only if you allow it:

```atscript
@db.rel.to
@db.rel.filterable
customer?: Customer
```

Then `GET /orders/query?customer=$some(name=Ada)` works. Without the annotation it is refused with a 400.

- Loading the relation with `$with` needs no permission of this kind, and neither does your own code on the server.
- Fields that the client may not see in the related table [cannot be used in the filter](/http/permissions#relational-predicates) either.
- Such a filter makes the database look into the other table for each row. For a list such as `items`, have an [index](/api/indexes) on its foreign key.

## Relations without a foreign key: `@db.rel.store` {#db-rel-store}

Some adapters read related rows by themselves, for example from a remote service that sends an order with its items. For them, `@db.rel.store` declares a relation without a foreign key. You can load it, but not write it: `NAV_STORE_WRITE`.

None of the databases on this site works that way: there, each call to a table with such a field throws an error. [Atscript OData](https://odata.atscript.dev/guide/relations#two-kinds-of-relation) does, and an [adapter of your own](/adapters/creating/relations#with-in-read) can.

## Find a relation in code {#foreign-key-of}

Two methods of a table help code that works with any model:

```ts
orders.relatedTable("customer")?.primaryKeys; // ["id"]
orders.foreignKeyOf("customer")?.fields; // ["customerId"]
```

- `relatedTable(name)` returns the table behind a relation field, or `undefined` if there is no such relation.
- `foreignKeyOf(name)` returns the foreign key behind a `@db.rel.to` field: its `fields`, `targetTable` and `targetFields`. For the other kinds it returns `undefined`, because their key is in another table.

## Good to know

- **An inherited list does not work.** When a table `extends` another table, the lists of the base (`@db.rel.from` and `@db.rel.via`) still belong to the base: they load nothing, and writing through them is refused. The compiler warns. Put the common fields into an interface without `@db.table`, extend that one, and declare the lists in each table. `@db.rel.to` can be inherited.
- **A related field is not a field of the row.** You cannot filter or sort orders by `customer.name`. Use a [filter by related rows](/api/related-filters), or a [view](/views/) that joins the tables.

## Next steps

- [Load Related Rows](/relations/loading)
- [Write Related Rows](/relations/deep-operations)
- [Delete and Update Rules](/relations/referential-actions)

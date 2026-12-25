---
description: Many-to-many relations with @db.rel.via - the table between, links with fields of their own, links inside one table, and what the compiler refuses.
---

# Many-to-Many

An order can have many labels, and a label can be on many orders. Such a relation needs a table between the two, with one row per link:

```atscript
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.via OrderLabel
    labels: Label[]
}

@db.table 'labels'
export interface Label {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.via OrderLabel
    orders: Order[]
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

- `@db.rel.via OrderLabel` names the table between. The field is always a list. Declare it on both sides, or only where you need it.
- `@meta.id` on both keys makes each pair unique. Linking the same label twice is then refused with `CONFLICT`. With an `id` of its own and no unique index, the table would take the second link, and you would load the label twice.
- `@db.rel.onDelete 'cascade'` removes the links when an order or a label is deleted.

## Load, link and unlink

You load the labels like any other relation. `OrderLabel` does not appear in the result:

```ts
const order = await orders.findById(1, { controls: { $with: ["labels"] } });
// { id: 1, …, labels: [{ id: 1, name: "gift" }, { id: 2, name: "urgent" }] }
```

An entry with only the key makes a link, and `$remove` takes a link away. The label itself stays:

```ts
await orders.updateOne({
  id: 2,
  labels: { $insert: [{ id: 1 }] },
});
await orders.updateOne({
  id: 1,
  labels: { $remove: [{ id: 2 }] },
});
```

All operators, and how to create labels on the way, are in [Patch Related Rows](/relations/patches#many-to-many). Without `$sort`, the labels come in the order of the table between.

## Links with fields of their own {#extra-fields}

The table between can have more fields, such as a note or a position. `labels` neither loads nor writes them. For them, relate the order to the links as well:

```atscript
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    @db.rel.via OrderLabel
    labels: Label[]

    @db.rel.from
    labelLinks: OrderLabel[]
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

    @db.rel.to
    label: Label

    note?: string
}
```

`$with: ["labelLinks.label"]` loads the notes together with the labels. Write the extra fields through the table between: `orderLabels.insertOne({ orderId: 1, labelId: 1, note: "blue paper" })`. An extra field must be optional or have a default, or a link made through `labels` is refused.

## Links inside one table

The table between may have only one foreign key to each side, of one field. So `@db.rel.via` cannot link products to other products: `Junction 'ProductLink' has multiple @db.rel.FK pointing to 'Product' — not supported`. Use two lists of links instead. They also work for a table whose key has several fields.

```atscript
@db.table 'products'
export interface Product {
    @meta.id
    @db.default.increment
    id: number

    name: string

    @db.rel.from 'product'
    accessoryLinks: ProductLink[]

    @db.rel.from 'accessory'
    accessoryOfLinks: ProductLink[]
}

@db.table 'product_links'
export interface ProductLink {
    @meta.id
    @db.rel.FK 'product'
    @db.rel.onDelete 'cascade'
    productId: Product.id

    @meta.id
    @db.rel.FK 'accessory'
    @db.rel.onDelete 'cascade'
    accessoryId: Product.id

    @db.rel.to 'accessory'
    accessory: Product
}
```

`$with: ["accessoryLinks.accessory"]` loads a product with its accessories.

## Next steps

- [Load Related Rows](/relations/loading)
- [Patch Related Rows](/relations/patches#many-to-many): create, change, link and unlink labels
- [Relation Fields](/relations/navigation#db-rel-filter): show only some of the labels

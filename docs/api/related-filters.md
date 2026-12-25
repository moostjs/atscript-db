---
description: "Find rows by their related rows with $some and $none: customers with an open order, orders that contain a product."
---

# Filter by Related Rows

You want customers who have an open order, or orders that contain a teapot. The filter then looks at rows of another table. It names the [relation field](/relations/navigation) of the model, and `$some` or `$none`:

```ts
// customers with at least one new order
await customers.findMany({ filter: { orders: { $some: { status: "new" } } } }); // Bob

// customers without a paid order
await customers.findMany({ filter: { orders: { $none: { status: "paid" } } } }); // Cleo

// orders of customers in Paris
await orders.findMany({
  filter: { customer: { $some: { "address.city": "Paris" } } },
}); // orders 3 and 4
```

| Operator        | Finds a row when              | With `{}`              |
| --------------- | ----------------------------- | ---------------------- |
| `$some: filter` | at least one related row fits | it has any related row |
| `$none: filter` | no related row fits           | it has no related row  |

You write both the same way for one related row (`customer`) and for many (`orders`), also for [many-to-many](/relations/many-to-many). Inside stands a normal [filter](/api/filters) with the field names of the other table. The tables are those of [the shop](/api/queries#shop).

The filter only chooses rows. To get the related rows with the answer, [load them](/relations/loading) with `$with`.

## Combine

Both operators may stand on one relation, next to other fields, and inside `$and`, `$or` and `$not`:

```ts
await customers.findMany({
  filter: { orders: { $some: { status: "new" }, $none: { total: { $gte: 50 } } } },
}); // Bob
```

One `$some` with two conditions asks for **one** row that fits both. Two conditions that different rows may fit need two filters:

```ts
await customers.findMany({
  filter: {
    $and: [{ orders: { $some: { status: "new" } } }, { orders: { $some: { status: "paid" } } }],
  },
}); // Bob: one new order, and another one that is paid
```

## Go further than one table

Put the next relation inside, one per level:

```ts
// orders that contain a teapot
await orders.findMany({
  filter: { items: { $some: { product: { $some: { name: "Teapot" } } } } },
}); // orders 2, 4 and 6
```

A path with dots, such as `"customer.name"`, is refused. The message shows the form to use.

## Rows without a relation

An order of a guest has no `customerId`, so it has no related customer. `$some` never finds it, and `$none` always does:

```ts
await orders.findMany({ filter: { customer: { $none: { name: "Ada" } } } });
// orders 3, 4, 5 and 6: order 5 is from a guest

await orders.findMany({
  filter: { customer: { $none: { name: "Ada" } }, customerId: { $ne: null } },
}); // orders 3, 4 and 6
```

This is the same on every database.

## Every related row

There is no `$every`. "All orders are shipped" is the same as "no order is not shipped":

```ts
await customers.findMany({
  filter: { orders: { $some: {}, $none: { status: { $ne: "shipped" } } } },
}); // Cleo
```

Without `$some: {}` it also finds customers who have no order at all.

::: warning Name the empty value of an optional field
When the condition reads an optional field, databases disagree about rows [without a value](/api/filters#not-equal). Say what an empty field means, and all give the same answer. Here an order without a note counts as "not a gift":

```ts
// customers who only ordered gifts
await customers.findMany({
  filter: {
    orders: { $some: {}, $none: { $or: [{ note: { $ne: "Gift" } }, { note: null }] } },
  },
}); // nobody: Bob has a gift, but the other order has no note
```
:::

## Where it works

- In every read, in searches, and in the row filter of [totals](/api/aggregation), but not in `$having` or in a [condition](/api/conditional-aggregates) of a single total.
- In the filter of `updateMany()`, `replaceMany()` and `deleteMany()`.
- In the filter of a [`$with`](/relations/loading#filtering-parents-by-related-rows) entry.
- Over HTTP only for relations that the server [opens for it](/http/permissions#relational-predicates).

The related rows are exactly those that `$with` loads: a [`@db.rel.filter`](/relations/navigation#db-rel-filter) on the relation counts here too.

## Keep it fast

For each row the database looks into the other table. Give it an [index](/api/indexes) on the foreign key there: `orders.customerId` for `customers.orders`, `order_items.orderId` for `orders.items`. A many-to-many table needs one for each of its two keys. The way from an order to its customer uses the primary key, which has an index already.

## Limits and errors {#limits-and-errors}

| Situation                                                                                                                | Error                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| more than 4 levels inside each other                                                                                     | `INVALID_QUERY`, `Relational predicates nest at most 4 levels deep`                                |
| more than 16 `$some` and `$none` in one filter                                                                           | `INVALID_QUERY`, `At most 16 relational predicates per query`                                      |
| `$some` on a field that is no relation                                                                                   | `INVALID_QUERY`, `"$some" / "$none" are only valid on a navigation relation — "status" is not one` |
| `$some` next to a comparison: `{ customer: { $some: {}, $ne: null } }`                                                   | `INVALID_QUERY`                                                                                    |
| a many-to-many relation of a table to itself                                                                             | `INVALID_QUERY`                                                                                    |
| the other table is in another database                                                                                   | `REL_FILTER_NOT_SUPPORTED`                                                                         |
| the table was not made by a [`DbSpace`](/guide/connect), or a [custom adapter](/adapters/creating-adapters) cannot do it | `REL_FILTER_NOT_SUPPORTED`                                                                         |

- An error inside a relation has the whole path: `customer.address.zip`.
- The two limits count filters added by the server too. A request over HTTP has [lower limits](/http/permissions#relational-predicates) of its own: 3 levels and 8 filters.
- In code the limits are `REL_FILTER_MAX_DEPTH` and `REL_FILTER_MAX_NODES` of `@atscript/db`.

## Next steps

- [Load Related Rows](/relations/loading)
- [Related rows in a URL](/http/query-syntax#relational-predicates)

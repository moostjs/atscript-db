---
description: "Read only some fields of a row, leave fields out, and combine $select with related rows."
---

# Choose Fields

Without `$select` you get all fields of a row. With a list, only those in the list:

```ts
const rows = await orders.findMany({ controls: { $select: ["id", "total"] } });

rows[0]; // { id: 1, total: 24 }
rows[0].total; // number
```

The type of a row has exactly these fields: `rows[0].status` does not compile. Write the list into the call: a variable of type `string[]` is not accepted, because TypeScript could not know the fields.

The primary key is not added for you. If you need it, name it.

## Leave fields out

An object with `0` gives everything but these fields:

```ts
const [first] = await orders.findMany({ controls: { $select: { note: 0, shippedAt: 0 } } });

first; // { id: 1, status: "paid", total: 24, createdAt: 1772442000000, customerId: 1 }
```

Here the type still has all fields. Leaving out every field is refused. An empty list, `$select: []`, reads all of them.

To keep a field out of every answer, such as a password hash, do not rely on `$select`: mark it with [`@db.writeOnly`](/http/write-only).

## Nested objects

The name of an object takes all of it, a path with dots only a part:

```ts
const all = await customers.findMany({ controls: { $select: ["id", "address"] } });
all[0]; // { id: 1, address: { city: "Berlin", country: "DE" } }

const cities = await customers.findMany({ controls: { $select: ["id", "address.city"] } });
cities[0]; // { id: 1, address: { city: "Berlin" } }
```

- With a path, the type still has the whole object.
- A list or an object with [`@db.json`](/api/storage) is one value on SQL databases. There you can only take all of it. On MongoDB and in memory, `["lines.sku"]` takes one field of each object in a list.
- When such a value contains a `@db.writeOnly` or an encrypted field, and you leave out a field inside it, the whole value is left out.

## With related rows

`$select` and [`$with`](/relations/loading) work together. You do not have to select the foreign key:

```ts
const [order] = await orders.findMany({
  controls: {
    $select: ["id", "total"],
    $with: [{ name: "customer", controls: { $select: ["name"] } }],
  },
});

order; // { id: 1, total: 24, customer: { id: 1, name: "Ada" } }
order.customer?.name; // string | undefined
```

`customerId` is read for you, and is not in the answer. The related row brings its own side of the relation along: here the `id` of the customer.

## Only for totals

A sum or a [calendar period](/api/calendar-buckets) in `$select` belongs to [`aggregate()`](/api/aggregation). In `findMany()` a sum has no effect, and a period or a calculation is refused.

A value that is calculated for each row belongs into a [view with a computed column](/views/computed-columns).

## Next steps

- [Load Related Rows](/relations/loading)
- [Fields in the URL](/http/query-syntax#projection-select)

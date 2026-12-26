---
description: Load related rows with $with - several and nested relations, filter, sort and limit per relation, choice of fields, and what null, [] and a missing field mean.
---

# Load Related Rows

A read returns only the fields of its own table. Name the relations that you want in `$with`, and each row comes with its related rows:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

const paid = await orders.findMany({
  filter: { status: "paid" },
  controls: { $with: ["customer", "items"] },
});

paid[0].customer?.name; // "Ada"
paid[0].items.length; // 2
```

The names are the [relation fields](/relations/navigation) of the model, here of [the shop](/relations/#shop). TypeScript knows them, and gives the row the loaded fields.

`$with` works in all methods that read rows, also in `findOne` and `findById`:

```ts
const order = await orders.findById(1, { controls: { $with: ["customer"] } });
```

Each relation costs one extra query for all rows together, or two for many-to-many. It does not matter how many rows there are, up to 32,766 on SQLite and 65,535 on PostgreSQL. On SQL Server a key of one field has no such limit. A [key of several fields](/adapters/mssql#limitations) takes at most 2,100 values there: about 1,000 rows with two fields. Beyond that the read fails: read in [pages](/api/sort-and-page).

## What you get

| The result has      | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| no field `customer` | you did not ask for it with `$with`                                 |
| `customer: null`    | there is no related row, for example because `customerId` is `null` |
| `items: []`         | a list relation without rows. It is never `null`                    |

An unknown name throws a `DbError` with the code `INVALID_QUERY`: `Unknown relation "nope" in $with`.

## Relations of related rows {#nested-deep-loading}

Load the product of each item with a dot:

```ts
const order = await orders.findById(1, {
  controls: { $with: ["customer", "items.product"] },
});

order?.items[0].product.name; // "Green tea"
```

Or write it as objects. You need this form when a level has a filter or controls of its own:

```ts
const order = await orders.findById(1, {
  controls: {
    $with: [{ name: "items", controls: { $with: ["product"] } }],
  },
});
```

Your code may go as deep as it likes. A request to the REST API may nest [4 levels](/http/advanced#nested-relations).

## Filter, sort and limit the related rows {#per-relation-controls}

An entry of `$with` takes a `filter` and `controls`, like a query of its own:

```ts
const found = await customers.findMany({
  controls: {
    $with: [
      {
        name: "orders",
        filter: { status: "new" },
        controls: { $sort: { id: -1 }, $limit: 5 },
      },
    ],
  },
});
```

- **`$sort`, `$skip` and `$limit` count for each row on its own.** Here every customer gets up to 5 orders.
- **The filter only chooses the related rows.** A customer without new orders is still in the result, with `orders: []`. If the related row is a single one and does not match, the field is `null`.
- **A [fixed filter](/relations/navigation#db-rel-filter) in the model stays active.** Both must match.

::: warning `filter` stands next to `name`
Not in `controls`: a `$filter` there is ignored, and you get all rows. TypeScript reports it, plain JavaScript does not.
:::

On SQLite, `$skip` and `$limit` in `$with` need version 3.25, on MySQL 8.0, on MariaDB 10.2.

## Choose rows by their related rows {#filtering-parents-by-related-rows}

This is a different question, and it belongs into the filter of the query itself, with `$some` or `$none`:

```ts
const waiting = await customers.findMany({
  filter: { orders: { $some: { status: "new" } } },
});
```

| You want                                            | Write                              |
| --------------------------------------------------- | ---------------------------------- |
| all customers, each with only its new orders        | `filter` in the entry of `$with`   |
| only the customers that have a new order            | `$some` in the filter of the query |
| only these customers, each with only its new orders | both                               |

See [Filter by Related Rows](/api/related-filters).

## Choose fields {#field-selection}

`$select` works on both levels:

```ts
const rows = await orders.findMany({
  controls: {
    $select: ["status"],
    $with: [{ name: "items", controls: { $select: ["quantity"] } }],
  },
});
// [{ status: "paid", items: [{ quantity: 2, orderId: 1 }, …] }, …]
```

The related rows also have the field that connects them, here `orderId`. To get rid of it, exclude it by name: `$select: { orderId: 0 }`. In the main rows you get only what you selected.

## Good to know

- **Many-to-many without `$sort`** comes in the order of the [table between](/relations/many-to-many).
- **The same relation twice** in one `$with` is loaded once. The filter and the controls of the first entry win.
- **A single related row** with `$limit: 0` or `$skip: 1` is `null`.

## Adapters that load relations themselves {#in-read}

Some adapters get the related rows in the same answer as the rows, such as the one of [Atscript OData](https://odata.atscript.dev/guide/relations#rules-of-with). They refuse `$skip` and `$limit` inside `$with` (`NOT_SUPPORTED`), many-to-many relations, and related tables in another database. The databases on this site have none of these limits. See [Write an Adapter](/adapters/creating/relations#with-in-read).

## Next steps

- [Filter by Related Rows](/api/related-filters)
- [Relations in the REST API](/http/advanced)
- [Views](/views/): columns of several tables in one flat row

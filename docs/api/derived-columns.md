---
description: "Copy one field of a JSON value into a column of its own, so that you can filter, sort and index by it."
---

# Index a Field Inside JSON

On SQL databases you cannot filter by a field inside a [`@db.json`](/api/storage) value. A **derived column** makes one of these fields a column of its own. The database fills it from the JSON value, so the two never differ:

```atscript
// src/order.as
@db.table 'orders'
export interface Order {
    @meta.id
    id: number

    @db.json
    source: {
        campaign: string
        customer: { id: number, vip?: boolean }
    }

    @db.column.derived
    @db.index.plain
    campaign: Order.source.campaign

    @db.column.derived
    vip?: Order.source.customer.vip
}
```

The [type of the field](https://atscript.dev/packages/typescript/type-paths) says where the value comes from: `Order.source.customer.vip` is the field `vip` in `source.customer` of the same row.

```ts
import { Order } from "./order.as.js";

const orders = db.getTable(Order);

await orders.insertOne({ id: 1, source: { campaign: "spring", customer: { id: 7, vip: true } } });
await orders.insertOne({ id: 2, source: { campaign: "summer", customer: { id: 8 } } });

await orders.findMany({ filter: { campaign: "spring" }, controls: { $select: ["id", "vip"] } });
// [{ id: 1, vip: true }]
```

You filter, sort, group and index by it like by any other field.

## Empty values

The column is `null` when the value is missing in the JSON, is `null`, or has another type than the model says. Nothing is converted: the text `"14"` is no number, and `1` is not `true`. On SQL Server 2022, and below the compatibility level 170, the text `"14"` reads as `14`: see [Values inside JSON](/adapters/mssql-views#json-values).

If a part of the path is optional, as `vip?` here, make the derived field optional too. The compiler warns you if you forget it.

## Writes

You never write a derived column. Change the JSON value, and the column follows:

- A value that you send for it is ignored, in an insert, an update and a replace. An update with nothing else changes nothing.
- `$inc` and the other operators on it are refused with a validation error.

## What is possible

The compiler refuses everything else:

- The field stands at the top of an interface with `@db.table`.
- It points into a `@db.json` field **of the same table**. A normal nested object needs no derived column, its fields are columns already.
- It points to a text, a number or a boolean, not to a `decimal`, a `long`, an object or a list.
- There is no list on the way, and the JSON field is not [encrypted](/api/encryption).

| Together with a derived column | Annotations                                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| allowed                        | `@db.index.plain`, `@db.index.unique`, `@db.column`, `@db.column.renamed`, `@db.column.collate`, `@db.column.filterable`, `.sortable`, `.searchable`, `.dimension`, `.measure`, `@expect.*`                                                                   |
| refused                        | `@meta.id`, `@db.rel.FK`, `@db.default*`, `@db.column.version`, `@db.encrypted`, `@db.json`, `@db.ignore`, `@db.writeOnly`, `@db.writable.*`, `@db.onUpdate.*`, `@db.index.fulltext`, `@db.index.geo`, `@db.search.vector`, the search annotations of MongoDB |

## On each database

| Database        | How the column works                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | calculated when you write, and stored                                                                            |
| SQLite, MySQL   | calculated when you read, unless it has an index. On MySQL a text is a `VARCHAR(255)`                            |
| SQL Server      | calculated when you write, and stored. A text holds up to [4,000 characters](/adapters/mssql-views#derived-text) |
| MongoDB, memory | no column: the name points to the field in the document, which you could also filter by directly                 |

On SQL Server a unique derived field that may be empty allows only [one row without a value](/adapters/mssql-schema#unique-optional).

You can add a derived column to a table that has rows. [Sync](/sync/what-gets-synced#derived-columns) creates it, and it has its values at once.

## Next steps

- [Indexes](/api/indexes)
- [Computed columns of a view](/views/computed-columns): calculate a value from several fields

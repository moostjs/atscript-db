---
description: "Run your own aggregation or command on the collection of a table with the MongoDB driver, and find the real name of a search index."
---

# Use the MongoDB Driver Directly

For something that Atscript DB does not offer, such as an aggregation of your own, take the collection of the driver from the adapter:

```ts
import { MongoAdapter } from "@atscript/db-mongo";
import { db } from "./db.js";
import { Order } from "./shop.as.js";

const adapter = db.getAdapter(Order) as MongoAdapter;

const perHour = await adapter.collection
  .aggregate([
    { $match: { status: "paid" } },
    { $group: { _id: { $hour: { $toDate: "$createdAt" } }, orders: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ])
  .toArray();
// [{ _id: 9, orders: 2 }, { _id: 17, orders: 1 }]
```

`getAdapter()` is typed for all databases, so tell TypeScript with `as MongoAdapter` which one it is.

::: warning The driver knows nothing of your model
- **Reads** give you the stored values: an `ObjectId`, a `Decimal128` for a `decimal`, encrypted text, [write-only](/http/write-only) fields, and the [names in the database](./mongodb-queries#renamed-fields).
- **Writes** skip all checks, defaults, versions and foreign keys.
- **They are not part of a transaction** that you opened with `withTransaction()`. A write stays when the transaction is undone.
:::

## Use a filter of Atscript DB {#filter}

`buildMongoFilter()` turns a [filter](/api/filters) into one of MongoDB:

```ts
import { buildMongoFilter } from "@atscript/db-mongo";

const filter = buildMongoFilter({ status: "paid", customerId: { $exists: true } });
await adapter.collection.distinct("customerId", filter); // [1, 2]
```

It does not know the model either. Give it names and values as they are stored, for example a `Decimal128` and not `"9.50"`. `$some` and `$none` are refused with `REL_FILTER_NOT_SUPPORTED`.

## The real name of an index {#physical-index-names}

Sync gives every index a name that begins with `atscript__`. For a `$search` of your own on Atlas you need this name. **With the name from the model, Atlas returns no rows, and no error.** `mongoIndexKey()` gives you the real one:

```ts
import { mongoIndexKey } from "@atscript/db-mongo";

const index = mongoIndexKey("search_text", "catalog"); // "atscript__search_text__catalog"

await adapter.collection
  .aggregate([{ $search: { index, text: { query: "green tea", path: "name" } } }])
  .toArray();
```

The first argument is the kind of index:

| Kind                                | Annotation                                             |
| ----------------------------------- | ------------------------------------------------------ |
| `"search_text"`                     | `@db.mongo.search.static`, `@db.mongo.search.text`     |
| `"dynamic_text"`                    | `@db.mongo.search.dynamic`                             |
| `"vector"`                          | `@db.search.vector`                                    |
| `"text"`                            | `@db.index.fulltext`                                   |
| `"plain"`, `"unique"`, `"2dsphere"` | `@db.index.plain`, `@db.index.unique`, `@db.index.geo` |

If the annotation has no name, use `"DEFAULT"` for `"search_text"`, `"_"` for `"dynamic_text"`, and the name of the field for the others.

## Next steps

- [Atlas Search](./mongodb-atlas-search)
- [Totals per Group](/api/aggregation): most sums and counts need no aggregation of your own

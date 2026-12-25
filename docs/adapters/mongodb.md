---
description: "Use Atscript DB with MongoDB: connect, choose the _id, store ObjectIds, run transactions, and what differs from an SQL database."
---

# MongoDB

`@atscript/db-mongo` stores your models in MongoDB. A row is a document, and a nested object stays one:

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-mongo";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("mongodb://localhost:27017/shop");
export const customers = db.getTable(Customer);
export const orders = db.getTable(Order);
```

[Installation](/guide/setup) has the packages and the configuration file. Your models need no annotation for MongoDB. For those that begin with `@db.mongo` and for the type `mongo.objectId`, add `MongoPlugin()` from `@atscript/db-mongo/plugin` to the plugins there.

- **The name of the database** stands in the address, `shop` above. Without it MongoDB uses `test`.
- You need MongoDB 4.4 or newer, and the driver `mongodb` 7.9 or newer, also 8. Some ways to log in need [another package](https://www.mongodb.com/docs/drivers/node/current/get-started/), for example AWS and Kerberos. pnpm does not install it for you.
- The connection opens with the first query, so a wrong address shows only then.

## Options {#options}

The second argument of `createAdapter()` takes these options:

| Option            | Default | Meaning                                                                                                      |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `estimatedCount`  | `false` | `true`, or a list of collection names: [count all rows from the metadata](./mongodb-queries#estimated-count) |
| `viewJoinPruning` | `true`  | `false` reads a view with all its joins, also with [those that a query does not need](/views/performance)    |

Settings of the driver, such as the size of the pool, go into the address (`?maxPoolSize=20`), or into a `MongoClient` of your own. `MongoAdapter` takes the same options as its third argument:

```ts
import { DbSpace } from "@atscript/db";
import { MongoAdapter } from "@atscript/db-mongo";
import { MongoClient } from "mongodb";

const client = new MongoClient("mongodb://localhost:27017", { maxPoolSize: 20 });

export const db = new DbSpace(
  () => new MongoAdapter(client.db("shop"), client, { estimatedCount: ["events"] }),
  { onClose: () => client.close() },
);
```

Always pass the client as the second argument. Without it there are [no transactions](#transactions).

## Use a replica set {#replica-set}

MongoDB has transactions only in a replica set or a sharded cluster. MongoDB Atlas always is one. **On a single server nothing is undone when a write fails half-way**, and nobody warns you.

For development, one server can be a replica set. Start it with `mongod --replSet rs0`, run `rs.initiate()` once in `mongosh`, and add the name to the address:

```ts
const db = createAdapter("mongodb://localhost:27017/shop?replicaSet=rs0");
```

If the server is in a container and gives a host name that your computer does not know, use `?directConnection=true` instead. Transactions work with it too.

For tests, [`mongodb-memory-server`](https://github.com/typegoose/mongodb-memory-server) downloads MongoDB and starts it:

```ts
import { MongoMemoryReplSet } from "mongodb-memory-server";

const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const db = createAdapter(mongo.getUri("shop"));

// after the tests
await db.close();
await mongo.stop();
```

`MongoMemoryServer` of the same package is a single server, without transactions.

## The `_id` {#id}

Every document has an `_id`. There are two ways to deal with it.

**Keep your own key.** A model with `@meta.id` works like on every other database. MongoDB adds an `_id` of its own, and your key gets a unique index. The rows you read contain the `_id`, although the model does not declare it:

```ts
await customers.insertOne({ email: "ada@example.com", name: "Ada" }); // { insertedId: 1 }
await customers.findById(1);
// { _id: "6b2dc8e1e50252b3a21dd159", id: 1, email: "ada@example.com", name: "Ada" }
```

You can give such a row back to `updateOne()` and `replaceOne()` as it is. `insertOne()` refuses the `_id`.

**Make the `_id` the key.** With `@db.mongo.collection` the model has a field `_id: mongo.objectId`, which MongoDB fills. You need not write it down:

```atscript
// src/product.as
@db.table 'products'
@db.mongo.collection
export interface Product {
    name: string

    @db.index.unique
    slug: string

    supplierId?: mongo.objectId
}
```

```ts
const { insertedId } = await products.insertOne({ name: "Green tea", slug: "green-tea" });
// "6b2dc8e1e50252b3a21dd15a"
await products.findById("6b2dc8e1e50252b3a21dd15a");
await products.findById("green-tea"); // a unique field works too
```

To fill it yourself, declare `_id: string` or `_id: number`. The rules:

- `_id` is a `string`, a `number` or a `mongo.objectId`, and not optional. For a key of type `long` or `decimal`, use another field with `@meta.id`.
- Declare it in the interface that has `@db.mongo.collection`, not in one that it extends.

## ObjectIds {#objectid}

A `mongo.objectId` is a text of 24 hexadecimal digits in your code, in filters and over HTTP. The database stores a real `ObjectId`, also in a list `mongo.objectId[]`. You never convert it.

- Another text is refused when you write it: `supplierId: Value is expected to match pattern "^[a-fA-F0-9]{24}$"`. In a filter it finds nothing.
- `findById()` and `deleteOne()` also take an `ObjectId` of the driver. In a filter, write its text: `id.toHexString()`.
- **In a nested object it stays a text.** That matters only when another program reads the collection.

## Counted ids {#increment}

`@db.default.increment` works for `number` and `long`. MongoDB has no counter of its own, so the last number stands in the collection `__atscript_counters`.

- The counter is outside of transactions, like in SQL databases: after an undone insert, a number is missing.
- **An id that you set yourself does not move the counter.** When it gets there, the insert fails with `CONFLICT`, and the next one works again. After an import, delete the document `customers.id` (the collection and the field) from `__atscript_counters`. The next insert then goes on from the highest id.

## How values are stored {#field-types}

| Type                      | In MongoDB                                      | You read                         |
| ------------------------- | ----------------------------------------------- | -------------------------------- |
| `string`, `boolean`       | the same                                        | the same                         |
| `number`, also timestamps | integer or double                               | `number`                         |
| `decimal`                 | `Decimal128`, up to 34 digits. More are refused | text, as you wrote it: `"12.50"` |
| `long`                    | 64-bit integer                                  | text                             |
| `mongo.objectId`          | `ObjectId`, in a nested object text             | text                             |
| `db.geoPoint`             | GeoJSON `Point`                                 | `[lng, lat]`                     |
| a list, a nested object   | the same                                        | the same                         |

- A `decimal` or `long` inside a list or a `@db.json` field is stored as text, as on [every database](/api/exact-numbers).
- `@db.json` changes nothing else: you can filter and sort by the fields inside it, `{ "settings.theme": "dark" }`, and by the elements of a [list](/api/list-filters). SQL databases refuse that.
- An optional field without a value is missing from the row. SQL databases give `null`.

## Transactions {#transactions}

[Transactions](/api/transactions) need a [replica set](#replica-set) and the client. Three things differ from other databases:

- **Your function can run more than once.** The driver repeats it when somebody else changed the same documents. After two minutes it gives up with `SERIALIZATION_FAILURE`.
- **Run one operation after another.** `Promise.all` in a transaction fails with a `MongoServerError`: `Only servers in a sharded cluster can start a new transaction at the active transaction number`.
- **There are no locks.** `{ lock: "update" }` throws `LOCK_NOT_SUPPORTED`. You seldom need it: if a document that you read and write has changed meanwhile, the transaction runs again. Otherwise use [row versions](/api/versioning).

`isolation` can be `"read committed"` or `"repeatable read"`. `"serializable"` throws `ISOLATION_NOT_SUPPORTED`, and on a single server every level does.

## Relations {#relations}

MongoDB has no foreign keys. Atscript DB checks them instead when you write, and applies [the delete rules](/relations/referential-actions). Two consequences:

- With `@db.rel.onDelete 'noAction'` a customer can be deleted while orders still point to it. SQL databases refuse that.
- Programs that write past Atscript DB are not checked.

## Search {#atlas-search}

| For                                               | You need                                                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [words in a text](/search/)                       | nothing: `@db.index.fulltext` works on every server, with [one index per collection](./mongodb-schema#text-index) |
| words as you type, typing errors, snippets        | [Atlas Search](./mongodb-atlas-search)                                                                            |
| [similar meaning](/search/vector-search), vectors | MongoDB Atlas                                                                                                     |
| [places nearby](/search/geo-search)               | nothing                                                                                                           |

## Next steps

- [Queries and Views on MongoDB](./mongodb-queries): text comparison, speed of related rows
- [Collections and Indexes on MongoDB](./mongodb-schema): what sync does, capped collections
- [MongoDB Time Series](./mongodb-time-series): many rows over time, written once
- [Use the MongoDB Driver Directly](./mongodb-driver)

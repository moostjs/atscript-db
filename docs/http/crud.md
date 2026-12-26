---
outline: deep
description: Every request of a table controller, with its answer - read rows, insert, change, replace and delete them.
---

# Endpoints

All paths are below the [path of the controller](./routes), here `/orders`. The examples use the models of the [Quick Start](/guide/quick-start). `Customer.email` is unique here (`@db.index.unique`), and there is one more table, whose key has two fields:

```atscript
@db.table 'order_items'
export interface OrderItem {
    @meta.id
    @db.rel.FK
    orderId: Order.id

    @meta.id
    productId: number.int

    quantity: number.int
}
```

A request that fails answers with a status and a JSON body: see [Errors](./errors).

## Read rows

### `GET /query` {#get-query}

```bash
curl "http://localhost:3000/orders/query?status=new&\$sort=-quantity&\$limit=10"
```

```json
[
  { "id": 3, "product": "Cup", "quantity": 4, "status": "new", "note": null, "customerId": 1 },
  { "id": 1, "product": "Green tea", "quantity": 2, "status": "new", "note": null, "customerId": 1 }
]
```

How to filter, sort and choose fields is in [Filter, Sort and Page](./query-syntax). Related rows come with [`$with`](./advanced), totals with [`$groupBy`](./aggregates). All parameters are in [Query Parameters](./query-parameters).

- Without `$limit` you get at most 1,000 rows. There is no upper limit: `$limit=50000` is served. To set one, override [`validateControls`](./permissions#limit-the-size).
- Without `$sort` the order of the rows is not defined.
- With `$count` the answer is the number of matching rows, for example `5`. A search term counts too.

### `GET /pages` {#get-pages}

One page of rows, and how many there are in all:

```bash
curl "http://localhost:3000/orders/pages?\$page=2&\$size=2&\$select=product"
```

```json
{
  "data": [
    { "product": "Cup", "id": 3 },
    { "product": "Teapot", "id": 4 }
  ],
  "page": 2,
  "itemsPerPage": 2,
  "pages": 2,
  "count": 4
}
```

`$page` starts at 1, and `$size` is 10 when you leave it out. `count` is the number of all matching rows. Without `$sort` the rows come in the order of their primary key. A page after the last one has an empty `data`. Filters and most parameters of `/query` work here, but not `$limit`, `$skip`, `$count` and totals.

### `GET /one/:id` {#get-one}

```bash
curl http://localhost:3000/orders/one/1
curl http://localhost:3000/customers/one/ada@example.com   # by a unique field
```

```json
{ "id": 1, "product": "Green tea", "quantity": 2, "status": "new", "note": null, "customerId": 1 }
```

The value is compared with the primary key first, then with each unique field. To name the field, or for a key of several fields, write them as parameters:

```bash
curl "http://localhost:3000/customers/one?email=ada@example.com"
curl "http://localhost:3000/order_items/one?orderId=1&productId=7"
```

- No such row: `404`. So is a value that the key cannot hold, such as `abc` or `1.5` for a whole number.
- `/one?name=Ada` is a `400` when `name` is not a unique field, and so is `/one/1?status=new`: use `/query` to filter.
- `$select` and `$with` work, other parameters do not.
- A table with `@db.table.preferredId.uniqueIndex` compares the value of `/one/:id` only with [that key](/api/row-ids). The form with parameters still takes every key.

### Fields that always come along {#read-response-baseline}

`$select=product` answers `{ "product": "Green tea", "id": 1 }`. Every row has the fields that identify it, whatever you select, so that a client can open or save it. On a table with a [version](./concurrency) the version comes along too, unless you exclude it by name (`$select=-version`).

This is not so for totals, and not for related rows: a `$with` entry has the fields that you select there, and the key that joins it.

## Insert rows

### `POST /` {#post-insert}

An object inserts one row. A list inserts several, all of them or none:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"product": "Green tea", "quantity": 2, "customerId": 1}'
# {"insertedId":1}

curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '[{"product": "Teapot", "quantity": 1, "customerId": 1}, {"product": "Cup", "quantity": 4, "customerId": 1}]'
# {"insertedCount":2,"insertedIds":[2,3]}
```

- The status is `201`.
- The path is `/orders`, without a slash at the end.
- A list with one row is still a list and answers with `insertedIds`. An empty list inserts nothing.
- [Defaults](/api/defaults) of the model are filled in. Related rows in the body are inserted too, when the model [allows it](/relations/deep-operations).
- For a key of several fields, the id is an object: `{ "insertedId": { "orderId": 1, "productId": 7 } }`.
- When the database cannot tell the generated key, `insertedId` is missing, or `null` in `insertedIds`.

### Skip rows that exist {#post-insert-ignore}

With `$onConflict=ignore`, a row whose primary key or unique field is already taken is skipped. Without it, the whole request is a `409`:

```bash
curl -X POST 'http://localhost:3000/customers?$onConflict=ignore' \
  -H "Content-Type: application/json" \
  -d '[{"name": "Ada", "email": "ada@example.com"}, {"name": "Bob", "email": "bob@example.com"}]'
```

```json
{ "insertedCount": 1, "insertedIds": [2], "inserted": [1], "conflicts": [0] }
```

`inserted` and `conflicts` are positions in your list. For a single object the answer is `{ "insertedId": 2, "conflict": false }` or `{ "conflict": true }`. The status is `201` in both cases.

- Other errors still refuse the whole request: a broken rule, an unknown customer.
- Together with a new related row in the body, for example a new customer inside an order, it is a `400`.
- `/meta` lists `"insert": ["onConflict"]` when the database supports it.
- The answer never contains the row that exists.

### Get the stored row back {#post-insert-representation}

A client often needs the row with its defaults right after the insert. Switch it on in the controller:

```ts
@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  protected override returnRepresentation() {
    return true;
  }
}
```

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -H "Prefer: return=representation" \
  -d '{"product": "Green tea", "quantity": 2, "customerId": 1}'
```

```json
{
  "insertedId": 1,
  "row": {
    "id": 1,
    "product": "Green tea",
    "quantity": 2,
    "status": "new",
    "note": null,
    "customerId": 1
  }
}
```

The answer has the header `Preference-Applied: return=representation`. It works for a single object, not for a list and not for a skipped row.

`row` is what `GET /one/1` answers to the same caller. When that read is refused, the insert stays, and the answer is only `{ "insertedId": 1 }`.

::: warning Check your permissions first
The controller runs [`prepareRequest`](./request-policy) a second time for the read, with `endpoint: "one"`. If your permission check looks at the route and not at `ctx.endpoint`, somebody who may insert but not read gets the row. Fix the check before you switch this on.
:::

## Change rows

### `PATCH /` {#patch-update}

Send the key and the fields to change. The others keep their values:

```bash
curl -X PATCH http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"id": 1, "status": "shipped"}'
# {"matchedCount":1,"modifiedCount":1}
```

- `null` clears an optional field. With `@meta.required` such a field refuses `null`.
- A unique field can name the row too: `{"email": "ada@example.com", "name": "Ada L."}`.
- A list changes several rows, all in one transaction where the database has them.
- `{"id": 1, "quantity": {"$inc": 1}}` counts up in the database. A result outside of the [limits of the field](/api/patch-rules#limits) is a `400`, and so is an operator on a field with a limit that the caller [cannot read](./field-access#operators). `$dec` and `$mul` work too, and lists have [their own operators](/api/array-patches).
- Without a key the request is a `400`.

::: warning A missing row is not an error
`PATCH` and `PUT` answer `200` with `"matchedCount": 0` when no row has this key. Check the number. Only on a table with a [version](./concurrency), with the version in the body, the answer is a `404`.
:::

### `PUT /` {#put-replace}

Replaces the row by what you send. The key and all required fields must be there:

```bash
curl -X PUT http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{"id": 1, "product": "Oat tea", "quantity": 1, "customerId": 1}'
# {"matchedCount":1,"modifiedCount":1}
```

A field that you leave out gets its default again (`status` is `new` now), or becomes `null`. Some fields the server fills or keeps by itself: see [Replace a Row](/api/replace). A list replaces several rows.

## Delete rows

### `DELETE /:id` {#delete}

```bash
curl -X DELETE http://localhost:3000/orders/2
curl -X DELETE "http://localhost:3000/order_items?orderId=1&productId=7"
# {"deletedCount":1}
```

The row is named as in [`/one`](#get-one). No such row: `404`. So is a row that your [row rules](./row-access) hide from the caller. When the database refuses because other rows refer to this one, it is a `409`: see [Delete and Update Rules](/relations/referential-actions).

One request deletes one row. To delete many, write an [action](./query-targets) or an endpoint of your own.

## Describe the table

### `GET /meta` {#get-meta}

What a user interface needs to know about the table: fields, types, labels, what can be sorted and filtered, which requests are there. See [Read `/meta`](./meta), or the exact [contract](./meta-contract).

### Read-only fields {#meta-read-only}

`/meta` marks the fields that a write cannot set: see [Read-only fields](./meta#read-only-fields).

### Caching {#meta-caching}

A browser may keep `/meta`, but asks each time whether it changed: see [Caching](./meta#caching).

### Write-only fields {#write-only}

A field that clients may set but never read, such as a password: see [Write-Only Fields](./write-only).

## Leave requests out {#serving-some-operations}

A table controller has every request of this page. To remove some, override their methods with [`@Inherit(false)`](https://moost.org/moost/subclassing#overriding-decorated-methods) and without a route decorator. `buildCrud()` removes them from `/meta`:

```ts
import { AsDbController, TableController } from "@atscript/moost-db";
import { Inherit } from "moost";

@TableController(Order)
export class OrdersController extends AsDbController<typeof Order> {
  // no DELETE /:id
  @Inherit(false)
  override async remove(): Promise<never> {
    throw new Error("not served");
  }

  // no DELETE /?id=…
  @Inherit(false)
  override async removeComposite(): Promise<never> {
    throw new Error("not served");
  }

  protected override buildCrud() {
    const { remove: _, ...crud } = super.buildCrud();
    return crud;
  }
}
```

`DELETE /orders/1` is now a `404`. The other methods are `insert`, `update` (`PATCH`) and `replace` (`PUT`), and for reading `query`, `pages`, `getOne` with `getOneComposite`, and `geo`.

A controller without any writes is shorter: use a [read-only controller](./setup#read-only).

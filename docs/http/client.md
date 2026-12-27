---
outline: deep
description: Read and write rows of a REST API from the browser or from Node.js with typed methods - install the client, filter, page, insert, change, delete, cancel requests and handle errors.
---

# HTTP Client

`@atscript/db-client` calls the [endpoints](./crud) of a table for you. It knows the model, so TypeScript checks your filters and rows, and it checks a row before it sends it. It runs wherever there is a `fetch`: in the browser and in Node.js.

```bash
npm install @atscript/db-client
```

```ts
import { Client } from "@atscript/db-client";
import type { Order } from "./shop.as";

const orders = new Client<typeof Order>("/orders");

const open = await orders.query({
  filter: { status: "new", quantity: { $gte: 2 } },
  controls: { $sort: { product: 1 }, $with: ["customer"], $limit: 20 },
});
open[0]?.customer.name;
```

The path is that of the controller, `/orders`. The model is only imported as a type, so it adds nothing to your bundle. Without `<typeof Order>` the client works too, with untyped rows. What the types can do is on [Types of the Client](./client-types).

The examples use the tables of the [Quick Start](/guide/quick-start).

## Options {#options}

| Option                 | Default                    | Meaning                                                                                                  |
| ---------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `baseUrl`              | none                       | the server, if it is not the one of the page: `"https://api.example.com"`                                |
| `headers`              | none                       | an object, or a function that returns one, also `async`                                                  |
| `fetch`                | the global `fetch`         | your own function with the same parameters                                                               |
| `locale`               | none                       | the language of [texts and errors](./i18n#client-locale), a text or a function                           |
| `navigate`             | `window.location.assign()` | open the page of an [action](./client-actions#navigate)                                                  |
| `metaStore`, `metaKey` | one store for all clients  | how [`/meta` is kept](./client-meta)                                                                     |
| `lenientWrites`        | `false`                    | accept fields that `/meta` does not know, see [Check Before Sending](./client-validation#lenient-writes) |
| `offline`              | none                       | a store that answers reads [without a network](./offline)                                                |

::: warning In Node.js, set `baseUrl`
Write `new Client("/orders", { baseUrl: "http://localhost:3000" })`, not the whole address as the path. The addresses of [actions](./client-actions) come from the server and begin with `/`, so without `baseUrl` they fail with `Failed to parse URL`.
:::

### Sign-in {#ssr-auth}

A function in `headers` is called before each request, and its result is never kept. So a new token is used at once:

```ts
const orders = new Client<typeof Order>("/orders", {
  headers: async () => ({ Authorization: `Bearer ${await getAccessToken()}` }),
});
```

- `getAccessToken()` is your own function. It runs for every request, so let it keep the token.
- The client does not repeat a request by itself, also not after a `401`.
- `/meta` depends on the user. Forget it [when the user changes](./client-meta#identity).

On a server that renders pages, a client can call the controllers of the same app without a network request, with the cookies of the visitor. That is a feature of Moost: see [Load Data on the Server](https://moost.org/webapp/ssr-data).

## Read

### `query()` {#query}

Returns the rows that match. `filter` and `controls` are written as [on the server](/api/queries), and every [parameter of `/query`](./query-parameters) works as a control, for example `$search`:

```ts
const rows = await orders.query({
  filter: { product: { $regex: "tea" }, customer: { $some: { name: "Ada" } } },
  controls: { $select: ["id", "product"], $sort: { id: -1 } },
});
```

A filter by a related row, `$some` or `$none`, works only if the model [allows it](/relations/navigation#db-rel-filterable).

A filter may be long, for example a list of thousands of ids. When the URL would have more than 7,000 characters, the client sends the query [in the body of a `POST`](./query-syntax#long). So do `count()`, `pages()`, `aggregate()` and the geo methods.

### `one()`, `count()`, `pages()` {#one}

```ts
await orders.one(1); // the row, or null
await customers.one({ email: "ada@example.com" }); // by a unique field
await orders.count({ filter: { status: "new" } }); // 2

const page = await orders.pages({ filter: { status: "new" } }, 1, 25);
page.data; // the rows of page 1, with at most 25 rows
page.count; // the number of all rows that match
```

- `one()` takes the primary key, or an object with a [unique key](./crud#get-one). For a key of several fields, always an object. The `insertedId` of an insert has that form too. The second parameter takes `{ controls }` with `$select` and `$with`.
- `pages()` begins with page 1, and a page has 10 rows if you say nothing else. The answer also has `page`, `itemsPerPage` and `pages`.
- For places there are `geoSearch([lng, lat], query)` and `geoPages()`: see [Geo Search](/search/geo-search#http-access-get-geo).

### `aggregate()` {#aggregate}

Counts and sums per group, as [on the server](/api/aggregation):

```ts
const totals = await orders.aggregate({
  controls: {
    $groupBy: ["status"],
    $select: [
      "status",
      { $fn: "count", $field: "*", $as: "orders" },
      { $fn: "sum", $field: "quantity", $as: "pieces" },
    ],
  },
});
// [{ status: "new", orders: 2, pieces: 3 }, { status: "shipped", orders: 1, pieces: 4 }]
```

Calendar periods, conditions and totals of totals work too.

## Write {#writes}

### `insert()` {#insert}

```ts
const { insertedId } = await orders.insert({ product: "Cup", quantity: 1, customerId: 1 });
const { insertedIds } = await orders.insert([
  { product: "Mug", quantity: 2, customerId: 1 },
  { product: "Spoon", quantity: 6, customerId: 1 },
]);
```

The second parameter takes options:

```ts
// Leave out rows whose key or unique field is taken
await customers.insert({ name: "Ada", email: "ada@example.com" }, { onConflict: "ignore" });
// { conflict: true }

// Get the stored row back, with its defaults
const { row } = await orders.insert(
  { product: "Tray", quantity: 1, customerId: 1 },
  { returning: true },
);
row?.status; // "new"
```

`row` is missing if the controller does not [allow it](./crud#post-insert-representation), or if the user may not read the row.

### `update()`, `replace()`, `remove()` {#update}

```ts
await orders.update({ id: 1, status: "shipped" }); // { matchedCount: 1, modifiedCount: 1 }
await orders.update({ id: 1, quantity: { $inc: 1 } });
await orders.replace({ id: 1, product: "Oat tea", quantity: 1, status: "new", customerId: 1 });
await orders.remove(1); // { deletedCount: 1 }
```

- `update()` and `replace()` also take a list. All [patch operators](/api/update-patch) work.
- **`update()` and `replace()` of a missing row are no error.** Look at `matchedCount`. `remove()` of a missing row throws a `404`.
- `remove()` names the row like `one()`.

If the table has a [version](./concurrency), send it back with the changes. When somebody else was faster, you get a `VersionMismatchError`:

```ts
import { VersionMismatchError } from "@atscript/db-client";

const product = await products.one(1);
if (!product) throw new Error("Not there any more");
try {
  await products.update({ id: 1, stock: 9, version: product.version });
} catch (error) {
  if (!(error instanceof VersionMismatchError)) throw error;
  error.currentVersion; // read the row again, and ask the user
}
```

`$cas: { version: 4 }` as [on the server](/api/versioning) works as well. If the row is gone, the error is a `404`.

## Cancel a request {#signal}

Every method that reads or writes rows takes `{ signal }` as its last parameter:

```ts
const search = new AbortController();
const found = orders.query({ filter: { product: { $regex: "te" } } }, { signal: search.signal });
search.abort(); // found fails with a TransportError, and error.aborted is true
```

`AbortSignal.timeout(5000)` works too. `aborted` is then also `true`. With a [store for the time without a network](./offline), a read that took too long is answered from the device if it can be.

## Handle errors {#errors}

```ts
import { ClientError, TransportError } from "@atscript/db-client";

try {
  await customers.insert({ name: "Ada", email: "ada@example.com" });
} catch (error) {
  if (error instanceof ClientError) {
    error.status; // 409
    error.body.code; // "CONFLICT"
    error.errors; // [{ path: "email", code: "UNIQUE", message: "Value must be unique", … }]
  } else if (error instanceof TransportError) {
    error.cause; // the error of fetch
  }
}
```

- **`ClientError`**: the server said no. `body` is the [answer of the server](./errors), and `errors` its list. Decide by `code`, not by `message`. If the answer is no JSON, for example the page of a proxy, `body` has only `message` and `statusCode`.
- **`ClientValidationError`** is a `ClientError` too: the row was wrong and [was not sent](./client-validation). It has the status 400 and `preflight: true`.
- <a id="transport-error"></a>**`TransportError`**: there is no answer, or none that can be read. The network failed, or you cancelled. **A write may have worked nevertheless.** Read the row before you send it again.

When the server says how long to wait, with the header `Retry-After` of a 429 or 503, the seconds are in `error.errors[0]?.params?.retryAfter`. A browser hides this header of another domain, unless that server sends `Access-Control-Expose-Headers: Retry-After`.

All error classes are in the [Client Reference](./client-api#errors).

## More

| Page                                                                                                                                    |                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| <a id="write-model"></a>[Types of the Client](./client-types)                                                                           | rows, views that are written as a table, own functions |
| <a id="validation"></a><a id="preflight"></a>[Check Before Sending](./client-validation)                                                | what is checked, `preflight()`, forms                  |
| <a id="meta"></a>[Keep `/meta` in the Client](./client-meta)                                                                            | when it is loaded, and what to do at sign-out          |
| [Work Offline](./offline)                                                                                                               | rows on the device for the time without a network      |
| <a id="actions"></a><a id="get-action-form"></a><a id="available-actions"></a><a id="query-targets"></a>[Run Actions](./client-actions) | buttons, forms, all matching rows                      |
| <a id="client-like"></a>[Write Your Own Client](./client-like)                                                                          | another server behind the same methods                 |
| [Client Reference](./client-api)                                                                                                        | all methods, errors, helpers and types                 |

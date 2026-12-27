---
description: How the HTTP client answers reads without a network - what a model allows to keep on the device, when it is deleted, and how to show that data is old.
---

# Work Offline

Without a network, the [client](./client) can answer reads from the device: with the rows that the user has seen, or with a whole small table. The model says which tables may be kept. Writes always need the network.

This is about data. How your app itself opens without a network is another topic: an [installable app](https://moost.org/webapp/).

## Set it up

Mark the tables whose rows may lie on the device:

```atscript
@db.table 'orders'
@db.http.offline
export interface Order {
    @meta.id
    id: number
    status: string
}

@db.table 'countries'
@db.http.offline 'all'
export interface Country {
    @meta.id
    code: string
    name: string
}
```

Make one store for your app, give it to the clients, and tell it who is signed in:

```ts
import { Client, offlineInfo } from "@atscript/db-client";
import { createOfflineStore } from "@atscript/db-client/offline";
import type { Order } from "./order.as";

export const offline = createOfflineStore();
const orders = new Client<typeof Order>("/orders", { offline });

await offline.setUser("ada"); // the id of the user who is signed in

const page = await orders.pages();
const info = offlineInfo(page);
if (info) {
  console.log(`Offline, data from ${new Date(info.fetchedAt).toLocaleTimeString()}`);
}
```

The client always asks the server first. The device answers only when no answer comes: the network failed, or a proxy says 502, 503 or 504. Then `offlineInfo()` tells when the server gave the data. For an answer of the server it is `undefined`.

If the device has no answer either, you get the [`TransportError`](./client#transport-error) as without a store.

## What is kept {#kept}

| Annotation               | Kept on the device                                                                                          | Works offline                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| none                     | only [`/meta`](./meta), so that tables and forms can open                                                   | nothing                                                  |
| `@db.http.offline`       | each answer with rows that the user has seen                                                                | exactly the same request again: the same filter and page |
| `@db.http.offline 'all'` | the whole table, at most 5,000 rows. It is loaded when the table is used, and again when older than an hour | [other queries](#all) too: search, filter, sort, pages   |

- Data older than 7 days is never shown. Over 20 MB, the oldest goes first.
- `'all'` contains the rows and fields that **this user** may read. A table with more rows than that is kept like `@db.http.offline`, and the console says so once.
- Rows with `$with` are kept only if every table in them has the annotation, also the junction table of a many-to-many relation.
- `count()`, actions and writes are never kept. `count()` works offline only with `'all'`.
- A table with [`@db.encrypted`](/api/encryption) fields cannot have the annotation: this is an error of the compiler.

::: warning The data is not encrypted
Everybody who can use the browser profile can read it. Leave the annotation out for tables that must not lie on a shared computer. Tokens and passwords are never stored.
:::

## Tell who is signed in {#user}

The data belongs to one user. Without a user nothing is kept and nothing is answered.

```ts
await offline.setUser(user.id); // after sign-in, and at the start of the app if somebody is signed in
await offline.setUser(null); // at sign-out: deletes everything
```

- Call `setUser()` before the first read. What is read earlier is not kept.
- `setUser(null)` works without a network and for all open tabs. An answer that arrives later is not kept.
- Another user starts with an empty store.
- If a user can switch between customers or tenants, put both into the id: `` `${tenant}:${user.id}` ``.
- An app that starts without a network shows the data of the last user who did not sign out.
- When the user changes, also [forget the loaded `/meta`](./client-meta#identity).

The server deletes too. After a `401` the session is over, and everything is deleted. A `403` deletes the rows of that table, and a `404` the answer. If your access tokens are renewed after a `401`, do that inside the `fetch` of the client, so that the store does not see it.

### Let the server name the user {#owner}

`setUser()` depends on your app calling it. As a second lock, the server can say for whom each answer is. Override `offlineOwner()`, in a base class for all your controllers:

```ts
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { AsDbController } from "@atscript/moost-db";
import { Inherit } from "moost";
import { currentUser } from "./auth";

@Inherit()
export class AppController<T extends TAtscriptAnnotatedType> extends AsDbController<T> {
  protected override offlineOwner() {
    return currentUser()?.id;
  }
}
```

`currentUser()` is your own function. The browser gets only a hash of the value. When an answer is for somebody else than the ones before, the store empties itself and stays off until the next `setUser()`. Include the tenant here too.

Do it for all controllers or for none: once the server names the user, answers without a name are not kept.

## Whole tables {#all}

With `'all'` these work offline on the copy, for questions that were never asked before: `query()`, `pages()`, `one()`, `count()` and `aggregate()`, with filters, `$sort`, `$select`, `$search` and pages. `$with` works for a relation to one row (`customer`, not `orders`), if the other table has `'all'` too.

What only the server can do fails with a `TransportError`: filters by [related rows](/api/related-filters), [vector](/search/vector-search) and [geo search](/search/geo-search), [snippets](/search/snippets), [totals of totals](/api/two-level-aggregates). `one()` of a row that is not in the copy fails too, because the row may exist on the server.

Filters, order and totals follow your database, also for [empty values](/adapters/differences#order). Text is the exception:

- **Text is compared exactly**, letter case included, and sorted by character code. MySQL and SQL Server ignore the case, and PostgreSQL sorts as in a dictionary: see [What Differs Between Databases](/adapters/differences#text).
- **`$search`** on a table with a text index finds the rows that have each word in one of the searched fields, also inside a longer word. There is no ranking, and other forms of a word are not found. Without a text index it finds [the same rows](/search/fallback) as the server.

## Always from the server {#per-call}

A form that saves what it has read should not begin with old data:

```ts
const order = await orders.one(1, undefined, { offline: false });
```

Without a network this fails, whatever is on the device.

## Options {#options}

`createOfflineStore({ … })` takes:

| Option         | Default              | Meaning                                                          |
| -------------- | -------------------- | ---------------------------------------------------------------- |
| `maxAge`       | 7 days               | older data is not shown and is deleted, in milliseconds          |
| `maxSize`      | `20_000_000`         | how much is kept, in bytes                                       |
| `refreshAfter` | one hour             | when a whole table is loaded again, in milliseconds              |
| `name`         | `"atscript-offline"` | name of the IndexedDB database, for two apps on the same address |

Where there is no IndexedDB, for example on a server that renders pages, the store does nothing, and reads work as without it.

## An API on another domain {#cors}

A browser hides headers of another domain. Then the client does not learn that rows may be kept, and keeps none. Let your server send:

```http
Access-Control-Expose-Headers: ETag, Atscript-Offline, Atscript-Offline-Owner
```

## Next steps

- [HTTP Client](./client)
- [Keep `/meta` in the Client](./client-meta): what to do at sign-out
- [Tables of Atscript UI](https://ui.atscript.dev/tables/hello-world)

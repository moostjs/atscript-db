---
description: How the HTTP client answers reads without a network - what a model allows to keep on the device, when it is deleted, and how to show that data is old.
---

# Work Offline

Without a network, the [client](./client) can answer reads from the device: with the rows that the user has seen, or with a whole small table. The model says which tables may be kept. Writes always need the network.

This is about data. How your app itself opens without a network is another topic: an [installable app](https://moost.org/webapp/pwa).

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

The client asks the server first, unless [a call says otherwise](#per-call). The device answers only when no answer comes: the network failed, a proxy says 502, 503 or 504, or an `AbortSignal.timeout()` that you gave the call has ended. A read that you cancel yourself gets no answer.

Does your own `fetch` give up after some time? Then let it reject with a `TimeoutError`, as `AbortSignal.timeout()` does, or with a `TypeError`. An `AbortError` means that the user has cancelled, and the device does not answer.

`offlineInfo()` tells when the server gave the data. For an answer of the server it is `undefined`. It takes the rows of `query()`, the page of `pages()` and its `data`, and the row of `one()`. Ask right after the call, because a copy like `[...rows]` does not tell it any more, and some libraries for queries make copies. A `count()` is a number and cannot be marked: when it comes from the device, it looks like a new one.

If the device has no answer either, you get the error as without a store: the [`TransportError`](./client#transport-error), or the `ClientError` with the status 502, 503 or 504. So such a `ClientError` does not mean that the server is back. If your app loads everything again after a failure, wait for an answer for which `offlineInfo()` is `undefined`.

## What is kept {#kept}

| Annotation               | Kept on the device                                                                                          | Works offline                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| none                     | only [`/meta`](./meta), so that tables and forms can open                                                   | nothing                                                  |
| `@db.http.offline`       | each answer with rows that the user has seen                                                                | exactly the same request again: the same filter and page |
| `@db.http.offline 'all'` | the whole table, at most 5,000 rows. It is loaded when the table is used, and again when older than an hour | [other queries](#all) too: search, filter, sort, pages   |

- Data older than 7 days is never shown. It is deleted when the app starts the next time, so it stays on a device where nobody opens the app again. Over 20 MB, the oldest goes first.
- One answer or whole table can take a quarter of the size, 5 MB. A larger answer is not kept.
- `'all'` contains the rows and fields that **this user** may read. A table with more than 5,000 rows or 5 MB is kept like `@db.http.offline`, and the console says so.
- The annotation of a [view](/views/) covers all its fields, also those that it takes from tables without the annotation. The same is true for fields that your controller adds to the rows.
- Rows with `$with` are kept only if every table in them has the annotation, also the junction table of a many-to-many relation.
- `count()`, actions and writes are never kept. `count()` works offline only with `'all'`.
- Answers are kept for each [language](./i18n#client-locale) of the client. If there is none in the current language, you get the newest one in another language. Labels, and texts that your server translates, are then in that other language until the network is back.
- A table with [`@db.encrypted`](/api/encryption) fields cannot have the annotation: this is an error of the compiler.

::: warning The data is not encrypted
Everybody who can use the browser profile can read it. Leave the annotation out for tables that must not lie on a shared computer. Tokens and passwords are never stored.
:::

## Tell who is signed in {#user}

The data belongs to one user. Without a user nothing is kept and nothing is answered.

```ts
await offline.setUser(user.id); // after sign-in
await offline.setUser(null); // at sign-out: deletes everything
await offline.setUser(user?.id ?? null); // at the start of the app, when the server has said who is signed in
```

- **At the start, call it with `null` too** when the server says that nobody is signed in. Without it the rows of the last user stay on the device.
- Call `setUser()` before the first read. What is read earlier is not kept.
- `setUser(null)` works without a network and for all open tabs. An answer that arrives later is not kept.
- **Wait for `setUser(null)` before you leave the page.** Without `await` the rows are not shown any more (that is remembered in `localStorage`), but they can lie on the device until the app starts again.
- Another user starts with an empty store.
- If a user can switch between customers or tenants, put both into the id: `` `${tenant}:${user.id}` ``.
- An app that starts without a network shows the data of the last user who did not sign out.
- When the user changes, also [forget the loaded `/meta`](./client-meta#identity).

The browser remembers in `localStorage` who is signed in. If your app empties it, the rows are gone too, and when it is full, nothing is kept.

### What the server can delete {#server}

| Answer                                       | What happens on the device                                                                                                                   |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `401` to any request, also a write or action | The session is over: everything is deleted, and nothing is kept until the next `setUser()`                                                   |
| `403` to a read or to `/meta`                | All rows of this table are deleted. A write or action that is not allowed deletes nothing                                                    |
| `404` to a read                              | This answer is deleted in every language, and each copy of a whole table that still has the row. A copy is loaded again when it is used next |

After a `401`, call `setUser()` when the user has signed in again. If your access tokens are renewed after a `401`, do that inside the `fetch` of the client, so that the store does not see it.

::: tip When a user loses a right
Often the server then answers `200` with fewer rows. The same request is right at once. But answers to other filters can show the old rows until they are 7 days old, and a whole table until it is loaded again. The same is true when you take the annotation away from a table. If that is too long for you, put a version of the rights into [`offlineOwner()`](#owner): when it changes, the store empties itself and stays off until the next `setUser()`.
:::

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

Filters, order and totals follow your database, also for [empty values](/adapters/differences#order). The exceptions:

- **Text is compared exactly**, letter case included, and sorted by character code. MySQL and SQL Server ignore the case, and PostgreSQL sorts as in a dictionary: see [What Differs Between Databases](/adapters/differences#text).
- **`$search`** on a table with a text index finds the rows that have each word in one of the searched fields, also inside a longer word. There is no ranking, and other forms of a word are not found. Without a text index it finds [the same rows](/search/fallback) as the server.
- **MongoDB** adds [its own `_id`](/adapters/mongodb#id) to every row. When a query selects fields with `$select`, the rows from the device come without it.

## Decide for one call {#per-call}

**Only from the server.** A form that saves what it has read should not begin with old data. Without a network this fails, whatever is on the device:

```ts
const order = await orders.one(1, undefined, { offline: false });
```

**Only from the device.** When your app already knows that the server does not answer, the next screen need not wait for it again:

```ts
const known = await orders.query({ filter: { status: "open" } }, { offline: "only" });
```

The server is not asked, also when it is there. If the device has no answer, you get a `TransportError`. This is for rows: `meta()` always asks the server first.

## A new version of your app {#new-model}

Rows on the device are not compared with your models. When a new version starts without a network, it can find rows that an older version has kept. If your new code cannot work with them, for example because a field is new and required, empty the store once, at the start of the app and before you tell it who is signed in:

```ts
const MODEL = "2"; // raise it when old rows do not fit any more

if (localStorage.getItem("model") !== MODEL) {
  localStorage.setItem("model", MODEL);
  await offline.setUser(null);
}

// later, when the server has said who is signed in
await offline.setUser(user?.id ?? null);
```

If this first start has no network, the app shows no rows until the server answers again.

## Options {#options}

`createOfflineStore({ … })` takes:

| Option         | Default              | Meaning                                                          |
| -------------- | -------------------- | ---------------------------------------------------------------- |
| `maxAge`       | 7 days               | older data is not shown and is deleted, in milliseconds          |
| `maxSize`      | `20_000_000`         | how much is kept, in bytes; one answer can take a quarter of it  |
| `refreshAfter` | one hour             | when a whole table is loaded again, in milliseconds              |
| `name`         | `"atscript-offline"` | name of the IndexedDB database, for two apps on the same address |

Where there is no IndexedDB, for example on a server that renders pages, the store does nothing, and reads work as without it. It also does nothing when the database of the browser does not open within 3 seconds.

## An API on another domain {#cors}

A browser hides headers of another domain. Then the client does not learn that rows may be kept, and keeps none. Let your server send:

```http
Access-Control-Expose-Headers: ETag, Atscript-Offline, Atscript-Offline-Owner
```

## Next steps

- [HTTP Client](./client)
- [Keep `/meta` in the Client](./client-meta): what to do at sign-out
- [Tables of Atscript UI](https://ui.atscript.dev/tables/hello-world)

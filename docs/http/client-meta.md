---
outline: deep
description: How the HTTP client keeps /meta - loaded once, asked again without a download, forgotten at sign-out - and one entry for many addresses of the same controller.
---

# Keep `/meta` in the Client

[`/meta`](./meta) describes the table: fields, rules, actions. The client loads it when it needs it, for the first write, for an action or when you call `meta()`, and keeps it:

```ts
const meta = await orders.meta();
"update" in meta.crud; // may this user change rows?
```

What a user interface finds in it is explained in [Read `/meta`](./meta).

## When the user changes {#identity}

`/meta` depends on the user: a role may see fewer fields and buttons. After sign-in, sign-out or a change of the role, forget what the clients have:

```ts
import { clearMetaStore } from "@atscript/db-client";

clearMetaStore(); // the store that all clients share
orders.invalidateMeta(); // each client that you keep using
```

With a [store for the time without a network](./offline#user), tell it too: `offline.setUser(null)`.

`invalidateMeta()` drops the `/meta` of this client, its rules for checking rows, and the forms of its actions. The next call loads them again. If you show columns or buttons built from the old `/meta`, build them again too.

## Ask instead of download {#meta-store}

A new client for the same address does not download `/meta` again. It asks the server whether it has changed, and the answer is usually a short `304`. For this, all clients of a page share one store, which keeps the last 50 answers with their `ETag`.

The store never decides by itself. The server says in every case whether a stored answer is still right for this user, so nobody gets the `/meta` of another user.

You can change this per client:

```ts
import { Client, MetaStore } from "@atscript/db-client";

const metaStore = new MetaStore({ maxEntries: 20 }); // a store of its own
const customers = new Client<typeof Customer>("/customers", { metaStore });
metaStore.clear();

const products = new Client<typeof Product>("/products", { metaStore: false }); // always download
```

On a server that renders pages, use a store per request, or `false`. `client.metaStore` is the store of a client that you got from elsewhere.

### One controller under many addresses {#meta-store-parametric}

If the address has a parameter, such as `/shops/7/orders`, each shop would be loaded once in full, although `/meta` is the same. Give these clients a common key:

```ts
const ordersOf = (shop: number) =>
  new Client<typeof Order>(`/shops/${shop}/orders`, { metaKey: "/shops/:shop/orders" });

await ordersOf(7).meta(); // 200
await ordersOf(8).meta(); // 304: the same as for shop 7
```

This is safe even if `/meta` does differ between shops. Then the server simply answers with the other one.

## Keep what you build from it {#meta-etag}

`metaEtag()` returns the `ETag` of the loaded `/meta`. The same `ETag` means exactly the same content, so it is a good key for things that you calculate from it, such as the columns of a table:

```ts
import type { Client } from "@atscript/db-client";

const columns = new Map<string, string[]>();

export async function columnsOf(client: Client): Promise<string[]> {
  const { fields } = await client.meta();
  const key = client.metaEtag();
  const known = key && columns.get(key);
  if (known) return known;
  const names = Object.keys(fields);
  if (key) columns.set(key, names);
  return names;
}
```

It is `undefined` before `/meta` is loaded, after `invalidateMeta()`, and when the server sends no `ETag`.

## An API on another domain {#meta-store-cors}

A browser hides the `ETag` of another domain. For the short answers, the server must send these headers:

```http
Access-Control-Expose-Headers: ETag
Access-Control-Allow-Headers: If-None-Match, Content-Type, Authorization
```

Without the first one, each client downloads `/meta` once. Without `If-None-Match` in the second one, the browser refuses the question. The client then downloads `/meta` without asking, and tries again after 5 minutes. In both cases everything else works.

## Next steps

- [Read `/meta`](./meta): what is in it, and how the server caches it
- [Change What `/meta` Serves](./meta-hooks)
- [Client Reference](./client-api#meta-store)

---
outline: deep
description: Put another data source behind the methods of the HTTP client - which members it needs, what to answer for unsupported ones, how to build /meta, and options of your own.
---

# Write Your Own Client

A user interface that works with the [`Client`](./client) needs only its methods. If the data come from elsewhere, for example from a service that is not written with Atscript DB, write an object with the same methods. `ClientLike` is its type:

```ts
import type { AtscriptClientShape, ClientLike } from "@atscript/db-client";

export async function showCount<T extends AtscriptClientShape>(client: ClientLike<T>) {
  return `${await client.count()} rows`;
}
```

In your own functions, ask for a `ClientLike` and not for a `Client`. Then both fit. [Atscript OData](https://odata.atscript.dev/api/odata-client) has such a client for SAP services.

## What you must write {#members}

All members of `Client` are required. For a source that is only read:

| Members                                                                                                                                    | Do                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `query`, `pages`, `one`, `count`                                                                                                           | read the rows                                     |
| `meta`                                                                                                                                     | describe the table, see [below](#meta)            |
| `getValidator`                                                                                                                             | return `createClientValidator(await this.meta())` |
| `invalidateMeta`                                                                                                                           | forget what you keep                              |
| `metaEtag()`, `metaStore`                                                                                                                  | may give `undefined`                              |
| `availableActions`, `getActionForm`, `getActionFormTexts`                                                                                  | answer `{ actions: [] }`, `null` and `undefined`  |
| `insert`, `update`, `replace`, `remove`, `preflight`, `aggregate`, `geoSearch`, `geoPages`, `action`, `actionOnQuery`, `countActionTarget` | refuse                                            |

Refuse like the server does, and leave the operation out of `/meta`, so that no interface offers it:

```ts
import { ClientError } from "@atscript/db-client";

export function notSupported(what: string): never {
  throw new ClientError(400, {
    message: `${what} is not supported`,
    statusCode: 400,
    code: "NOT_SUPPORTED",
  });
}
```

A missing row is `null` in `one()`, and a `ClientError` with the status 404 in `remove()`. If the source does not answer, throw a `TransportError`.

## Describe the table {#meta}

`meta()` returns what [`/meta`](./meta) would. `serializeMetaType()` writes the model in the right form, also in the browser:

```ts
import type { MetaResponse } from "@atscript/db-client";
import { serializeMetaType } from "@atscript/db/meta";
import { Order } from "./shop.as";

export const meta: MetaResponse = {
  type: serializeMetaType(Order),
  fields: {
    id: { sortable: true, filterable: true },
    product: { sortable: true, filterable: true },
  },
  primaryKeys: ["id"],
  preferredId: ["id"],
  relations: [],
  actions: [],
  searchable: false,
  vectorSearchable: false,
  searchIndexes: [],
  crud: { query: ["filter", "sort", "limit"], pages: ["filter", "sort", "page", "size"], one: [] },
};
```

- `crud` lists the operations that you support, and for reads the controls. A key that you leave out means "not supported", also `aggregateFns` and `geoSearchable`.
- Mark fields that cannot be written with `readOnly: true`. For a [writable view](/views/writable-views), `writableViewReadOnlyFields(type)` from `@atscript/db/meta` lists them.
- If the view has [fields that your server fills](/views/host-computed), your client must fill them: see [Fill Them in a Client](/views/host-computed-clients).

The exact rules are in [The `/meta` Contract](./meta-contract).

## Options of your own {#call-options}

The methods take `{ signal }` as the last parameter. If yours take more, extend `TClientCallOptions`, and give it as the third type:

```ts
import type { ClientLike, TClientCallOptions, WriteOf } from "@atscript/db-client";
import type { Order } from "./shop.as";

export interface BatchOptions extends TClientCallOptions {
  batch?: string; // send several calls together
}

export type BatchClient = ClientLike<typeof Order, WriteOf<typeof Order>, BatchOptions>;

export function ship(client: BatchClient, id: number) {
  return client.update({ id, status: "shipped" }, { batch: "tonight" });
}
```

Code that asks for `ClientLike<typeof Order>` still accepts it. Do not add the option to `TClientCallOptions` itself with `declare module`: then the normal client would accept it too, and ignore it.

## Next steps

- [Client Reference](./client-api): each method with its result
- [Host-computed fields in a client](/views/host-computed-clients)

# db-client (`@atscript/db-client`: typed HTTP client, browser and Node.js)

```ts
import { Client } from "@atscript/db-client";
import type { Order } from "./shop.as"; // a type import is enough

const orders = new Client<typeof Order>("/orders", {
  baseUrl: "https://api.example.com", // required in Node.js; do not put the whole address into the path
  headers: async () => ({ Authorization: `Bearer ${await getToken()}` }), // called for each request
});

await orders.query({
  filter: { status: "new", customer: { $some: { vip: true } } }, // $some needs @db.rel.filterable
  controls: { $sort: { product: 1 }, $select: ["id", "product"], $with: ["customer"], $limit: 20 },
});
await orders.pages({ filter: { status: "new" } }, 1, 25); // { data, count, page, pages, itemsPerPage }
await orders.one(1); // row or null; also { email: "a@b.c" }, { orderId: 1, productId: 7 }
await orders.count({ filter: { status: "new" } });
await orders.aggregate({
  controls: { $groupBy: ["status"], $select: ["status", { $fn: "count", $field: "*", $as: "n" }] },
});
await places.geoSearch([13.4, 52.5], { controls: { $maxDistance: 5_000 } }); // rows + $distance; geoPages()

await orders.insert({ product: "Cup", quantity: 1, customerId: 1 }); // { insertedId }; a list: { insertedIds }
await orders.insert(row, { returning: true }); // + row, if the controller allows it
await orders.insert(rows, { onConflict: "ignore" }); // { inserted, conflicts, … }
await orders.update({ id: 1, quantity: { $inc: 1 }, version: row.version });
await orders.replace(fullRow);
await orders.remove(1);
```

Queries are those of the server: [queries.md](queries.md), [aggregation.md](aggregation.md), [search.md](search.md). Every method takes `{ signal }` last.

Options: `baseUrl`, `headers`, `fetch` (cookies of another origin: `credentials: "include"`), `locale` ([i18n.md](i18n.md)), `navigate` (links of actions in an SPA), `metaStore`, `metaKey`, `lenientWrites`.

## Rules

| #   | Rule                                                                                                                                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **`update()` / `replace()` of a missing row are no error**: look at `matchedCount`. `remove()` throws a 404, `one()` gives `null`.                                                                                                                               |
| 2   | `one()` / `remove()` take the primary key or an object of a unique key. Another object of fields compiles, but is a 400.                                                                                                                                         |
| 3   | Default 1,000 rows; related rows have no default limit.                                                                                                                                                                                                          |
| 4   | An optional field is typed `string \| undefined`, the JSON has `null`: test `row.note == null`.                                                                                                                                                                  |
| 5   | Relations are in the row type only when `$with` names them, `"customer.orders"` too. `$select` as a list narrows the row; write it in the call (a `string[]` variable is refused).                                                                               |
| 6   | `decimal` / `long` arrive as text.                                                                                                                                                                                                                               |
| 7   | `$size` has no URL form: the client throws.                                                                                                                                                                                                                      |
| 8   | The first write loads `/meta`: who may write must be allowed to read it.                                                                                                                                                                                         |
| 9   | Never retry a write after a `TransportError` without reading first: it may have worked.                                                                                                                                                                          |
| 10  | Version ([versioning.md](versioning.md)): send `version` back → `VersionMismatchError` with `currentVersion`. In a list compare `matchedCount`.                                                                                                                  |
| 11  | On a server that renders pages: one client per request, `metaStore: false` or a store per request. Calls to the same app without a network request: `enableLocalFetch(http)` of `@moostjs/event-http` before the client is created, or the Vite plugin of Moost. |

## Errors

| Class                                           | Meaning                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ClientError`                                   | the server refused: `status`, `body.code`, `errors` (`path`, `code`, `params`, `message`) |
| `ClientValidationError` (a `ClientError`)       | refused before sending (`preflight: true`), or an unknown key in a query target           |
| `VersionMismatchError` (a `ClientError`)        | 409, `currentVersion`                                                                     |
| `ActionDisabledError` (a `ClientError`)         | 409, `action`, `id` / `ids`, `reason`, `reasons`                                          |
| `ActionTargetError` (a `ClientError`)           | `code` `TARGET_…`, `matched`, `cap`                                                       |
| `ActionNotFoundError`, `ActionUnsupportedError` | not in `/meta` / a UI-only action, a link without `navigate`, no `queryTarget`            |
| `TransportError` (NOT a `ClientError`)          | no readable answer: network, abort (`aborted: true`), `cause`                             |

`Retry-After` of a 429 / 503 → seconds in `error.errors[0]?.params?.retryAfter` (another domain must expose the header).

## Check before sending

Writes apply `@normalize.*` and check the row with the rules of `/meta`; your object is not changed. Fields the server fills may be missing.

- `await orders.preflight(row, "insert" | "patch" | "replace")` checks without sending and returns what would be sent. Not needed before the same write.
- `await orders.getValidator()` → `normalize(row, mode)`, `validate(row, mode)`, `flatMap`, `navFields`, `versionColumn`. For your own `/meta`: `createClientValidator(meta)` from `@atscript/db-client/validator`.
- Forms: `isDefaultedOnInsert(metadata)`, `isServerStampedOnUpdate(metadata)`, `writableIn(metadata, mode)`, `mergeStrategyPaths(type)` from `@atscript/db/validator`.
- `lenientWrites: true` when a permission layer removes fields from `/meta` that the user may still write. Not needed for `@db.writeOnly`.

## Actions

```ts
await orders.action("ship", { id: 1 }, { tracking: "DE77" }); // row, form as third argument
await orders.action<{ message: string }>("cancel", [{ id: 1 }, { id: 2 }]); // rows: always a list
await orders.action("refreshPrices"); // table

const target = { filter: { customerId: 1 } };
const { matched } = await orders.countActionTarget("cancel", target); // ask the user with this number
const report = await orders.actionOnQuery("cancel", { ...target, expectCount: matched });
```

- An id is an object with exactly the fields of a key, never a bare value or a whole row: `actionIdentifier(action, row, meta.preferredId)` takes the key out of a row. (A view's delegated action accepts a whole row and maps the names.)
- `actionOnQuery` keys: `filter`, `search`, `index`, `exclude`, `expectCount`, `maxRows`; any other key → `ClientValidationError`. **Without `filter` and `search` it runs on every row.**
- **Read the report**: `failed` and `aborted` come with a normal answer. `TARGET_CHANGED` → ask again with `error.matched`.
- `controls: { $actions: true }` → `$actions`, `$disabledReasons` per row; one row: `availableActions(id)`.
- `getActionForm(name)` → compiled type or `null`; `getActionFormTexts(name)`. The form is checked by the server only.
- `processor: "navigate"` opens the page (`$1` = key, in the order of `preferredId`); `"custom"` throws `ActionUnsupportedError`: the UI does it.
- Texts for ids: `formatIdentifier(row, preferredId)`, `encodeNavigateId(row, preferredId)`.

## `/meta`

- `await orders.meta()` is loaded once and kept; what is in it: [moost-db.md](moost-db.md#meta-endpoint-shape). `"update" in meta.crud` = may change rows.
- **After sign-in, sign-out or a change of role: `clearMetaStore()` and `client.invalidateMeta()` on every client you keep.**
- New clients revalidate with an `ETag` through a shared store. Path with a parameter: give the clients one `metaKey: "/shops/:shop/orders"`. Key for derived data: `client.metaEtag()`.
- Another domain: the server must send `Access-Control-Expose-Headers: ETag` and allow `If-None-Match`.

## Types

- `Client<typeof OrderRow>` over a [writable view](writable-views.md) reads the view and writes the table. Other pairs: `Client<typeof OrderList, typeof Order>`.
- `InsertOf<T>` (all optional: checked at run time), `PatchOf<T>`, `RowOf<T>`, `IdOf<T>`, `ReadQuery<T>`, `ReadControls<T>`, `ReadRow<T, Q>`.
- A query built at run time: `orders.aggregate(query as never)`.
- In your own functions take `ClientLike<T>`, not `Client`: also accepts other sources. To write one, implement every member; refuse with `new ClientError(400, { message, statusCode: 400, code: "NOT_SUPPORTED" })` and leave the operation out of `/meta`; `serializeMetaType(type)` from `@atscript/db/meta` makes its `type`. Own call options: third type parameter, never `declare module`.

Docs: https://db.atscript.dev/http/client , https://db.atscript.dev/http/client-api , https://db.atscript.dev/http/client-actions

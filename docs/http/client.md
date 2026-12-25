---
outline: deep
---

# HTTP Client

`@atscript/db-client` is an HTTP client that maps 1:1 to moost-db controller endpoints. Each method corresponds to a specific HTTP request — `query()` is `GET /query`, `insert()` is `POST /`, and so on. Works in browsers, Node.js, and any runtime with `fetch`.

In SSR environments, Moost's `fetch` automatically routes local requests to handlers in-process, so the same `Client` instance works on both server and browser with zero configuration.

## Installation

```bash
pnpm add @atscript/db-client
```

## Creating a Client

```typescript
import { Client } from "@atscript/db-client";

// Untyped — Record<string, unknown> generics
const users = new Client("/api/users");

// Type-safe — pass the Atscript model as generic
import type { User } from "./models/user.as";
const users = new Client<typeof User>("/api/users");
```

When you provide `<typeof User>`, all methods become fully typed:

- **Filters** check field names against the model's own properties
- **`$sort`** keys are constrained to valid field names, and so are [`$nulls`](/api/queries#nulls) keys (sent as the URL suffix, `$sort=-closedAt:last`)
- **`$with`** entries are constrained to declared navigation properties
- **Controls** are closed to the read keywords (`ReadControls<T>`): a misspelled one (`$sortt`) is a compile error, alone or beside valid ones, and inside a `$with` entry's `controls` too; an untyped `Client` passes any `$`-keyword through
- **Primary key** type flows through `one()` and `remove()`
- **Insert/update data** is checked against the model's field types

### Options

```typescript
const users = new Client<typeof User>("/api/users", {
  // Base URL for all requests
  baseUrl: "https://api.example.com",

  // Static headers
  headers: { Authorization: "Bearer token123" },

  // Async header factory (e.g. token refresh)
  headers: async () => ({
    Authorization: `Bearer ${await getToken()}`,
  }),

  // Custom fetch (e.g. for testing or interceptors)
  fetch: myCustomFetch,
});
```

| Option      | Type                                                                | Description                                                                                                                         |
| ----------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`   | `string`                                                            | Prepended to the path for every request                                                                                             |
| `headers`   | `Record<string, string>` or `() => Promise<Record<string, string>>` | Default headers for every request — factory is called **before each request**                                                       |
| `fetch`     | `typeof fetch`                                                      | Custom fetch implementation                                                                                                         |
| `navigate`  | `(url: string) => void \| Promise<void>`                            | SPA-router hook for `processor: 'navigate'` actions (see [Navigate dispatch](#actions))                                             |
| `metaStore` | `MetaStore \| false`                                                | Where `/meta` bodies are kept for revalidation — default: one store shared by all clients (see [Revalidating `/meta`](#meta-store)) |
| `metaKey`   | `string`                                                            | Store key for this client's `/meta` — default: the `/meta` URL (see [Parametric mounts](#meta-store-parametric))                    |
| `locale`    | `string` or `() => string \| undefined`                             | Sent as `Accept-Language`; `/meta`, the validator and forms are cached per locale (see [Translations](./i18n#client-locale))        |

### SSR and auth — async headers factory {#ssr-auth}

The `headers` option accepts an **async factory** that the client awaits on every request — ideal for token refresh, SSR cookie forwarding, and Authorization rotation.

**Per-request token refresh:**

```typescript
import { Client } from "@atscript/db-client";

const users = new Client<typeof User>("/api/users", {
  headers: async () => {
    const token = await getAccessToken(); // your refresh logic
    return { Authorization: `Bearer ${token}` };
  },
});
```

`getAccessToken()` runs on every method call (`query`, `insert`, `action`, ...) — keep it cheap or memoize internally. The client never caches the resolved headers.

**SSR cookie forwarding** — on the server, forward the incoming request's cookies to the moost-db endpoint so authenticated session reuse works in-process:

```typescript
import { Client } from "@atscript/db-client";

function makeServerClient(req: { headers: { cookie?: string } }) {
  return new Client<typeof User>("/api/users", {
    headers: async () => ({
      cookie: req.headers.cookie ?? "",
    }),
  });
}
```

Moost's `fetch` automatically routes local requests to handlers in-process — the same `Client` instance works on both server and browser; only the `headers` factory needs to change.

**Refreshing on 401** — the client does not implement automatic retry; wrap with a thin helper:

```typescript
async function withRefresh<R>(call: () => Promise<R>): Promise<R> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ClientError && e.status === 401) {
      await refreshAccessToken(); // your refresh implementation
      return call(); // headers factory re-runs and picks up the new token
    }
    throw e;
  }
}

const rows = await withRefresh(() => users.query({ filter: { active: true } }));
```

Because `headers` is awaited on every call, the retried request automatically picks up the new token — no need to recreate the `Client`.

### A client without the class — `ClientLike` {#client-like}

`ClientLike<T, W>` is the public surface of `Client<T, W>` — `Pick<Client<T, W>, keyof Client<T, W>>`, so it keeps every method's overloads and documentation. Any object with these members stands in for a `Client`; it need not extend the class. Type a parameter or a factory result as `ClientLike<T>` when the code only calls the client, so another implementation can be passed — for example a client for a remote service that is no moost-db endpoint.

```typescript
import type { AtscriptClientShape, ClientLike } from "@atscript/db-client";

function renderTable<T extends AtscriptClientShape>(client: ClientLike<T>) {
  /* calls client.meta(), client.query(), … */
}
```

Every member is required: a member added to `Client` is at once required of every implementation. An implementation that cannot perform an operation rejects with a `ClientError` of status 400 and `body.code: "NOT_SUPPORTED"`, as moost-db answers, and leaves the operation out of its `/meta` (`crud`, `actions`, `aggregateFns`, `geoSearchable`). A read-only implementation needs working `meta`, `query`, `pages`, `one`, `count`, `getValidator` (`createClientValidator(await this.meta())`), `invalidateMeta`, `metaEtag` (may return `undefined`) and `metaStore` (may be `undefined`); it answers "none" from `availableActions` (`{ actions: [] }`), `getActionForm` (`null`) and `getActionFormTexts` (`undefined`), and rejects the rest.

An implementation that builds its own `/meta` serves the `type` moost-db would with `serializeMetaType(type)` from `@atscript/db/meta`: the same annotations and reference shape (chains re-pointed to their terminal field), browser-safe. Its options default to `metaSerializeOptions()`, the same entry's starting point for a custom list. Such an implementation also emits [`fields[path].readOnly`](./crud#meta-read-only) for the fields it never writes — for a writable view, `writableViewReadOnlyFields(type)` from the same entry lists its own fields; the served type carries no read-only marker.

The types the methods' signatures name are exported for such implementations: `ReadRow<T, Q>` (a `query()` / `pages()` row), `InsertedRow<T>` (the row `insert(row, { returning: true })` answers), `ReadControls<T>` / `ReadQuery<T>` (the controls and query of the read methods), `ValidControls<C, Q>` (the keyword check the read methods intersect), `SingleInsertOf<T>`, `WriteOf<T>` (the default write model), and for `aggregate()` `DbAggregateControls`, `AggregateControls`, `NestedAggregateControls`, `UniqueryInsights`, `AggregateControlsCheck<T, C>`, `AggregateCheck<T, Q>` and `AggregateRows<T, Q>` (the last three from `@atscript/db`).

`aggregate()` is generic over its controls, `aggregate<const C extends DbAggregateControls<OwnOf<T>>>(query: { filter?: FilterExpr<OwnOf<T>, NavOf<T>>; controls: C & AggregateControlsCheck<OwnOf<T>, C>; insights?: UniqueryInsights }, opts?: O): Promise<AggregateRows<OwnOf<T>, { controls: C }>>` — an implementation declares the same signature.

An implementation whose methods take per-call options of their own declares them as the third type parameter: an interface extending `TClientCallOptions`. `ClientLike<T, W, O>` types the last argument of `query`, `count`, `aggregate`, `pages`, `geoSearch`, `geoPages`, `one`, `insert` (with `onConflict` / `returning` added), `update`, `replace` and `remove` as `O`. Do not augment `TClientCallOptions` for this: the augmentation is global, so a plain `Client` would accept the option too and ignore it. Code typed `ClientLike<T>` still accepts such an implementation.

```typescript
import { Client } from "@atscript/db-client";
import type {
  AtscriptClientShape,
  ClientLike,
  TClientCallOptions,
  WriteOf,
} from "@atscript/db-client";

interface BatchCallOptions extends TClientCallOptions {
  /** Sends the call as part of a server-side batch. */
  batch?: string;
}

// `WriteOf<T>` keeps the default write model (a writable view writes its table)
function createBatchClient<T extends AtscriptClientShape>(
  path: string,
): ClientLike<T, WriteOf<T>, BatchCallOptions> {
  /* … */
}

const orders = createBatchClient<typeof Order>("/orders");
await orders.update({ id: 1, status: "shipped" }, { batch: "nightly" });

// A plain `Client` takes only its own options
const plain = new Client<typeof Order>("/api/orders");
await plain.update({ id: 1, status: "shipped" }, { batch: "nightly" }); // ✗ type error
```

## Querying

All query methods accept a [Uniquery](./query-syntax) object with `filter` and `controls`.

### query {#query}

`GET /query` — returns all matching records. See [CRUD — GET /query](./crud#get-query).

```typescript
const active = await users.query({
  filter: { status: "active" },
  controls: { $sort: { createdAt: -1 }, $limit: 50 },
});
```

The `$search`, `$vector`, `$index`, `$threshold`, `$rank` and `$snippet` controls are also passed through `query()`:

```typescript
// Text search
const results = await users.query({
  controls: { $search: "alice" },
});

// Text search without relevance ranking: `$sort`, else primary-key order
const unranked = await users.query({
  controls: { $search: "alice", $rank: false },
});

// Vector search — each row is typed with `$score`
const similar = await posts.query({
  controls: { $vector: "embedding", $search: "machine learning" },
});
similar[0].$score; // number, higher = closer

// Text search with an excerpt of `body` around the match on each row
const hits = await posts.query({
  controls: { $search: "cough", $snippet: "body:24", $select: ["id", "title"] },
});
hits[0].$snippet; // TDbSnippetPart[] — { text, hit? }
```

A query whose controls hold both `$search` and `$vector` types `$score` on its rows, in `query()` and `pages()`. See [Result fields](/search/vector-search#result-fields). A query with `$snippet` types `$snippet: TDbSnippetPart[]` on its rows (`TDbSnippetPart` is exported by the client); `$snippet` takes a field of `T`, or `` `${field}:${number}` `` with a size — a misspelled field fails to compile. See [Search Snippets](/search/snippets).

Filters may select rows by their related rows with [`$some` / `$none`](/api/queries#relational-filters). The client sends them as [URL predicates](./query-syntax#relational-predicates); the relation must be [`@db.rel.filterable`](/relations/navigation#db-rel-filterable) on the server:

```typescript
const open = await issues.query({
  filter: { ticket: { $some: { status: "open" } } },
});
const orphans = await issues.count({ filter: { ticket: { $none: {} } } });
```

The filter type accepts a predicate on navigation keys only — `{ title: { $some: {} } }` and unknown keys are compile errors. The operand is typed by the related model's fields, and so are the `controls` of a `$with` entry. `query`, `count`, `aggregate`, `pages` and the geo methods all take it. `meta().relations[i].filterable` is `true` on the relations that accept one.

A literal `$select` array narrows the row type to the listed fields and the `$with` relations, in `query()`, `pages()` and `one()`; the exclusion form and a `string[]` value keep the full row. See [Field Selection](/api/queries#field-selection).

```typescript
const rows = await users.query({ controls: { $select: ["id", "name"] } });
rows[0].email; // ✗ type error — not selected
```

### Read and write models — `Client<T, W>` {#write-model}

The second type parameter is the **write model**: `insert`, `update`, `replace` and `remove` are typed by `W`, every read — rows, `$select`, filters, `$sort`, `$groupBy`, `one()`, action ids, the row `insert(…, { returning: true })` answers — by `T`.

`W` defaults to `WriteOf<T>`: the table a [writable view](./writable-views) names in its compiled class ([Typing](/views/writable-views#typing)), else `T`. So `Client<typeof TicketRow>` reads by the view and writes by the table with no second argument: reads carry the view's join columns and computed fields, writes take the table's columns.

```typescript
import type { TicketRow } from "./ticket.as";

const tickets = new Client<typeof TicketRow>("/api/tickets");

const rows = await tickets.query({ controls: { $select: ["title", "ownerName", "remaining"] } });
rows[0].ownerName; // string | undefined — a join column of the view

await tickets.update({ id: 1, title: "Renamed" }); // typed by Ticket
await tickets.update({ id: 1, ownerName: "Ann" }); // ✗ type error — not a column of the table
```

An explicit `W` wins — `Client<typeof TicketRow, typeof Ticket>` types the same. `ClientLike<T>` defaults `W` the same way, and `WriteOf` is exported for your own factories.

A view's [host-computed fields](/views/host-computed) are fields of `T` like any other: `$select` accepts them and rows carry them; a filter or sort on one is typed but answered `400 FIELD_HOST_COMPUTED`. `meta().fields[key].hostComputed` is `true` for each.

### count {#count}

`GET /query` with `$count: true` — returns the number of matching records.

```typescript
const total = await users.count({ filter: { role: "admin" } });
```

### aggregate {#aggregate}

`GET /query` with `$groupBy` — typed aggregation. See [Relations & Search — Aggregation](./advanced#groupby).

```typescript
const stats = await orders.aggregate({
  controls: {
    $groupBy: ["status"],
    $select: [
      "status",
      { $fn: "count", $field: "*", $as: "total" },
      { $fn: "sum", $field: "amount", $as: "revenue" },
    ],
  },
});
```

When `$groupBy` fields and `$select` are typed, the result type is inferred — `stats[0].total` is `number`, `stats[0].status` preserves the original field type, and a `sum` / `avg` of a `decimal` field is typed `decimal` (a string at run time: the [decimal string](/api/aggregation#decimal-aggregates) the server answers). A `$groupBy` entry that is neither a field nor a bucket alias from `$select` is a type error (`ValidGroupBy`), and so is a `$sort` key that is neither a `$groupBy` key nor a `$select` field or alias (`ValidAggSort`).

The `filter` is typed by the model too — a misspelled field is a compile error — and accepts [relational predicates](/api/queries#relational-filters), which the server runs on grouped queries as on reads. The check and the row types are the server's, and a query built at run time is passed with a cast (`query as never`) — see [Grouped Queries — Types](/api/aggregation#types).

[Arithmetic and `first` / `last`](/api/aggregation#arithmetic-expressions) go in `$select` in object form too; the client serializes them to `expr(…)`, `sum(<arith>)`, `first(…)` and `$rowOrder`, and types an expression alias as `number | null` and a `first` / `last` alias as its field's type:

```typescript
const queue = await issues.aggregate({
  filter: { status: "open" },
  controls: {
    $groupBy: ["ticketId"],
    $select: [
      "ticketId",
      { $fn: "count", $field: "*", $as: "open" },
      { $fn: "sum", $expr: { $op: "*", $args: ["price", "qty"] }, $as: "revenue" },
      { $expr: { $op: "/", $args: ["revenue", "open"] }, $as: "avg" },
      { $fn: "first", $field: "title", $as: "oldestTitle" },
    ],
    $rowOrder: { raisedAt: 1 },
  },
});
// queue[0].avg is number | null, queue[0].oldestTitle is string
```

Offer expression operands from `meta.fields[path].numeric` (and check `meta.aggregateExpressions`).

[Field lists, conditions and two-level aggregates](/api/aggregation#conditional-aggregates) are typed too. A `$where` is a filter on the model's fields — or, at the outer level of a two-level query, on the inner columns; a query with `controls.$from` is checked with `ValidNested` — an outer name that is not an inner column is a type error — and its rows are typed from the inner columns (`NestedAggregateResult`):

```typescript
const spend = await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $from: {
      $groupBy: ["region", "customerId"],
      $select: [
        { $fn: "sum", $field: "amount", $as: "spent" },
        { $fn: "countDistinct", $field: ["productId", "variant"], $as: "items" },
      ],
    },
    $groupBy: ["region"],
    $select: [
      "region",
      { $fn: "avg", $field: "spent", $as: "avgSpent" },
      { $fn: "count", $field: "*", $where: { items: { $gt: 1 } }, $as: "multiItem" },
    ],
  },
});
// spend[0].region is string, spend[0].avgSpent is number
```

Check `meta.distinctFieldLists`, `meta.conditionalAggregates` and `meta.nestedAggregates` before offering them. `NestedAggregateQuery`, `NestedAggregateResult`, `StageRow`, `AggregateStage` and `ValidNested` are re-exported from `@atscript/db-client`.

`$groupBy: []` is the ungrouped aggregate: one row over the whole filtered set (the request carries the aggregate `$select` and no `$groupBy`). Plain fields cannot be selected then:

```typescript
const [totals] = await orders.aggregate({
  filter: { status: "paid" },
  controls: {
    $groupBy: [],
    $select: [
      { $fn: "sum", $field: "amount", $as: "revenue" },
      { $fn: "count", $field: "*", $as: "orders" },
    ],
  },
});
// totals.revenue is number | null, totals.orders is number; over no matching row: { revenue: null, orders: 0 }
```

[Calendar buckets](/api/calendar-buckets) go in `$select` in object form; the client serializes them to `bucket(…)`:

```typescript
const weekly = await tickets.aggregate({
  filter: { openedAt: { $gte: from } },
  controls: {
    $select: [
      { $bucket: "week", $field: "openedAt", $tz: "Europe/Berlin", $as: "week" },
      { $fn: "count", $field: "*", $as: "n" },
    ],
    $groupBy: ["week"],
    $sort: { week: 1 },
  },
});
weekly[0].week; // string — "YYYY-MM-DD", or "YYYY-MM-DDTHH:00" for an hour bucket (string | null when openedAt is optional)
```

`bucketSeries`, `nextBucketLabel` and `bucketStartInstant` are re-exported for filling empty buckets and placing labels on a time axis — see [Filling gaps](/api/calendar-buckets#filling-gaps). Check `meta.bucketUnits` and `meta.fields[path].bucketable` before offering time grouping in a UI.

### pages {#pages}

`GET /pages` — page-based pagination. See [CRUD — GET /pages](./crud#get-pages).

```typescript
const page = await users.pages(
  { filter: { active: true } },
  2, // page (default: 1)
  25, // size (default: 10)
);
// → { data: [...], page: 2, itemsPerPage: 25, pages: 10, count: 243 }
```

### one {#one}

`GET /one/:id` (scalar) or `GET /one?key=val` (object) — fetch by any registered identification: primary key, single-field unique index, or compound unique index. Returns `null` on 404. See [CRUD — GET /one](./crud#get-one).

```typescript
// Scalar — resolves through every identification (PK + every unique index).
// When the table declares an explicit `@db.table.preferredId.uniqueIndex`,
// the scalar lookup is restricted to that field for determinism.
const user = await users.one("abc-123");

// Object — recommended for non-PK lookups; deterministic (avoids any ambiguity
// when the same scalar could match multiple unique fields). The client routes
// any object id to the named-form `/one?key=val` endpoint.
const userByName = await users.one({ username: "admin" });
const row = await users.one({ tenantId: "t1", userId: "u1" });
```

Supports `controls` for projection and relation loading:

```typescript
const user = await users.one("abc", {
  controls: { $select: ["id", "name"], $with: ["posts"] },
});
```

## Relation Loading

Load relations using `$with` in controls. See [Relations & Search](./advanced#with) for full syntax.

```typescript
const orders = await client.query({
  controls: { $with: ["customer", "items"] },
});
```

The row type narrows by the `$with` you pass — no `as const` needed: `orders[0].customer` is typed, relations you did not list are absent from the type, and the row's own fields keep their declared types.

## Cancelling a request {#signal}

Every read and write method takes a last, optional `{ signal }` — `query`, `count`, `aggregate`, `pages`, `geoSearch`, `geoPages`, `one`, `insert`, `update`, `replace`, `remove`:

```typescript
const ctrl = new AbortController();
const rows = users.query({ filter: { status: "active" } }, { signal: ctrl.signal });
ctrl.abort(); // rows rejects with a TransportError whose `aborted` is true
```

An aborted request rejects with a [`TransportError`](#transport-error) whose `aborted` is `true` (also for `AbortSignal.timeout()`); a network failure has `aborted: false`. `meta()` is shared by every call of the client and takes no signal.

## Write Operations {#writes}

Write methods are available when the server uses `AsDbController` (not `AsDbReadableController`).

### insert {#insert}

`POST /` — insert one or many records. See [CRUD — POST /](./crud#post-insert).

```typescript
// Single insert → { insertedId }
const { insertedId } = await users.insert({
  name: "Alice",
  email: "alice@example.com",
});

// Batch insert → { insertedCount, insertedIds }
const { insertedCount } = await users.insert([{ name: "Alice" }, { name: "Bob" }]);
```

On a composite primary key `insertedId` is the key object — pass it to [`one()`](#one) as is: `await orderLines.one(insertedId)` reads `GET /one?orderId=1&productId=2`. See [Composite primary keys](/api/crud#insert-composite-id).

Pass `{ onConflict: "ignore" }` to skip rows that collide on the primary key or a unique index — it sends `POST /?$onConflict=ignore` ([details](./crud#post-insert-ignore)):

```typescript
const one = await users.insert({ id: 1, name: "Alice" }, { onConflict: "ignore" });
// { insertedId: 1, conflict: false }  or  { conflict: true }

const many = await users.insert(
  [
    { id: 1, name: "Alice" },
    { id: 2, name: "Bob" },
  ],
  {
    onConflict: "ignore",
  },
);
// { insertedCount, insertedIds, inserted, conflicts } — one slot per input row, by index
```

Pass `{ returning: true }` to get the stored row back — server defaults and stamps included, shaped as [`one()`](#one) answers it — in the same request. It sends `Prefer: return=representation` ([details](./crud#post-insert-representation)); `row` is absent when the server did not apply it (the controller has not opted in, the caller may not read the row, a skipped conflict):

```typescript
const { insertedId, row } = await users.insert({ name: "Alice" }, { returning: true });
row?.createdAt; // typed like a one() row
```

Payloads are typed as `InsertOf<T>` — every key optional, optional columns also accept `null` (explicit NULL). Rows given through a [navigation property](/relations/deep-operations) take the insert payload of their own table: `orders.insert({ title: "A", items: [{ sku: "x" }] })`. A value of an interface type fits, the generated model type or your own (`users.insert(user)` with `user: User`); on an untyped `Client` any object does. On a versioned table the `version` column is server-managed: leave it out (preflight accepts its absence) — a value passes through and is stored as sent. `$cas` is rejected on insert with a `ClientValidationError` at path `$cas`.

### update {#update}

`PATCH /` — partial update. Include the primary key and changed fields only. See [CRUD — PATCH /](./crud#patch-update).

```typescript
// Single or bulk → { matchedCount, modifiedCount }
await users.update({ id: "abc", name: "Updated" });

// Bulk
await users.update([
  { id: "a", status: "active" },
  { id: "b", status: "active" },
]);
```

Supports [field operations](/api/update-patch#field-ops) like `$inc`, `$dec`, `$mul`. Payloads are typed as `PatchOf<T>`: every key optional, the [operators are typed](/api/update-patch#typed-operators) (`{ id, attempts: { $inc: 1 } }`, `{ id, tags: { $insert: ["x"] } }`, `$cas`), rows inserted through a relation (`{ id, posts: { $insert: [...] } }`) take the insert payload of their own table, and an interface-typed value fits.

For tables with `@db.column.version`, round-trip the `version` field — the server auto-lifts it to `$cas` and returns `409` on conflict. See [OCC over HTTP](./crud#occ-over-http) and the [versioning guide](/api/versioning).

```typescript
import { VersionMismatchError, ClientError } from "@atscript/db-client";

const row = await users.one("abc");

try {
  await users.update({ id: "abc", name: "Updated", version: row.version });
} catch (err) {
  if (err instanceof VersionMismatchError) {
    // Row moved on; re-read and retry. err.currentVersion is the new version.
  } else if (err instanceof ClientError && err.status === 404) {
    // Row was deleted.
  } else {
    throw err;
  }
}
```

The client throws `VersionMismatchError` (a `ClientError` subclass) automatically whenever the server response carries `kind: "version_mismatch"` — `instanceof` is the recommended discriminator.

The SDK shape works too: `users.update({ id, $cas: { version: row.version } })` is lifted to the wire `version` field before preflight and sending, so code shared with the server SDK needs no rewrite. The lift is validated with the same rules as the server (`ClientValidationError` before any request is sent):

| Payload                                                 | Result                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------- |
| `{ id, $cas: { version: 4 } }`                          | sent as `{ id, version: 4 }`                                           |
| `{ id, version: 4, $cas: { version: 3 } }`              | `ClientValidationError` at `$cas` (`Ambiguous version: … differ`)      |
| `{ id, $cas: { version: 4 } }` on a non-versioned table | `ClientValidationError` at `$cas` (no `@db.column.version`)            |
| `{ id, $cas: { v: 4 } }` / non-integer value            | `ClientValidationError` at `$cas.v` / `$cas.version` (shared messages) |
| array bodies                                            | per item; paths are prefixed `[i].`                                    |

A PK-only `update({ id, version })` (or `$cas`) is a real write — the server bumps the version on a hit. See [OCC over HTTP](./crud#occ-over-http).

### replace {#replace}

`PUT /` — full document replace. All required fields must be present. See [CRUD — PUT /](./crud#put-replace).

```typescript
await users.replace({
  id: "abc",
  name: "Alice",
  email: "new@example.com",
  role: "admin",
});

// Bulk
await users.replace([...]);
```

`replace` accepts the same `version` round-trip as `update` — same 409 behavior, same `$cas` semantics (and the same `$cas` lift). Catch conflicts with `instanceof VersionMismatchError` exactly as shown above. Payloads are typed as `RowOf<T>`: required columns stay required, optional ones also accept `null`; the version column itself may be left out.

### remove {#remove}

`DELETE /:id` — remove by primary key. See [CRUD — DELETE](./crud#delete).

```typescript
// Scalar PK
const { deletedCount } = await users.remove("abc");

// Composite PK
await users.remove({ tenantId: "t1", userId: "u1" });
```

## Metadata {#meta}

`GET /meta` — fetch table/view metadata. The result is cached after the first call; `action()`, `getActionForm()` and write validation reuse it.

```typescript
const meta = await users.meta();
```

`/meta` is projected for the requesting user. When the identity changes (login, logout, a role change) and you keep the same `Client` instance, call `invalidateMeta()`: it drops the cached `/meta`, the validator built from it and the loaded action forms, and the next call fetches them again.

```typescript
await signIn(otherUser);
users.invalidateMeta();
```

The payload is documented field by field in [CRUD Endpoints — GET /meta](./crud#get-meta). To tell whether the table is read-only, derive it from `meta.crud` — see [Permissions — Read-only check](./permissions#read-only-check).

### Revalidating `/meta` — the meta store {#meta-store}

The client keeps every `/meta` response that carries an `ETag` in a **meta store**, keyed by that ETag. When a client loads `/meta` and the store already holds bodies for that URL, it sends their ETags as `If-None-Match`; the server answers `304 Not Modified` when one of them is still current, and the client reuses the stored body instead of downloading it again. A changed or differently projected `/meta` simply comes back as a `200` with a new ETag. moost-db sends the ETags by default — see [Caching and revalidation](./crud#meta-caching).

It is on by default, with one store shared by every `Client` in the page, so you get:

- **A new `Client` for an already-loaded controller** revalidates instead of downloading.
- **`invalidateMeta()`** drops the client's own copy, and the next `meta()` revalidates. An unchanged `/meta` then costs a `304`, not the full body.

The store is a cache only. The server decides on every request whether a stored body is still valid, so a stale or foreign body is never used without its confirmation. Error responses and network failures are never stored. The store keeps at most 50 bodies (least recently used are dropped first).

#### Parametric mounts — `metaKey` {#meta-store-parametric}

By default the store remembers ETags per `/meta` URL, so `/api/tenant/acme/todos/meta` and `/api/tenant/globex/todos/meta` are separate entries, and the first visit to each one downloads the full body. When one controller is mounted under a route param (see [Multi-Tenant Route Recipe](./customization#multi-tenant)), its `/meta` is usually the same for every param value. Give those clients one `metaKey`, such as the route template, and every new param value revalidates against the body already loaded for another:

```typescript
const todosFor = (tenantId: string) =>
  new Client<typeof Todo>(`/api/tenant/${tenantId}/todos`, {
    metaKey: "/api/tenant/:tenantId/todos",
  });

await todosFor("acme").meta(); // 200, stored
await todosFor("globex").meta(); // If-None-Match → 304, body reused
```

A shared key is safe even when the server's `/meta` does depend on the param. The server answers `304` only when the bytes it would send match a stored ETag, and a different `/meta` comes back as a `200` and is stored next to the first one.

#### Keying derived data by ETag — `metaEtag()` {#meta-etag}

`client.metaEtag()` returns the `ETag` of the `/meta` body `meta()` resolved to. Equal ETags mean byte-identical bodies, so it is a safe cache key for anything you derive from `/meta` once — deserialized types, validators, column definitions — and share across clients and route params:

```typescript
const meta = await todos.meta();
const key = todos.metaEtag(); // e.g. 'W/"5f2c…"', or undefined
const type = (key && typeCache.get(key)) ?? deserializeAnnotatedType(meta.type);
if (key) typeCache.set(key, type);
```

It is `undefined` before `meta()` resolves, after `invalidateMeta()`, and when the response has no readable `ETag` (cross-origin without `Access-Control-Expose-Headers: ETag`); fall back to per-client caching then. It works with `metaStore: false` too.

#### Identity changes — clearing the store {#meta-store-clear}

On sign-out, or any change of the signed-in user, clear the store along with the clients' own copies:

```typescript
import { clearMetaStore } from "@atscript/db-client";

await signIn(otherUser);
clearMetaStore(); // the shared default store
users.invalidateMeta(); // each client you keep
```

Reusing a body across users is not a correctness risk with moost-db: its ETag is computed from the response bytes, so a `304` for the new user means their `/meta` is byte-for-byte the stored one. Clearing frees the memory and avoids sending the previous user's ETags. Do it anyway if the server computes ETags some other way.

#### The client's store — `metaStore` {#meta-store-getter}

`client.metaStore` is the store the client revalidates through: the shared default store (exported as `defaultMetaStore`), the one you passed as `metaStore`, or `undefined` for `metaStore: false`. It is read-only. Use it when a client was handed to you (for example by a factory) and its store must be cleared on an identity change:

```typescript
client.invalidateMeta();
client.metaStore?.clear();
```

#### Own store or no store {#meta-store-options}

```typescript
import { Client, MetaStore } from "@atscript/db-client";

// A separate store for a group of clients (e.g. per tenant workspace, or in SSR per request)
const metaStore = new MetaStore({ maxEntries: 20 });
const users = new Client<typeof User>("/api/users", { metaStore });

metaStore.clear(); // forget everything in this store

// Always download /meta, no If-None-Match
const audit = new Client<typeof Audit>("/api/audit", { metaStore: false });
```

| Export                                             | Description                                                                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `new MetaStore({ maxEntries?, unconditionalMs? })` | A store; `maxEntries` bounds the kept bodies (default `50`); `unconditionalMs` is how long a store key skips `If-None-Match` after a refused conditional request (default 5 minutes) |
| `metaStore.clear()`                                | Drops every stored body and remembered ETag                                                                                                                                          |
| `metaStore.candidates(key)`                        | The ETags that would be sent as `If-None-Match` for a store key (most recent first)                                                                                                  |
| `metaStore.size`                                   | Number of stored bodies                                                                                                                                                              |
| `client.metaStore`                                 | The store a client revalidates through (`undefined` with `metaStore: false`); read-only                                                                                              |
| `clearMetaStore()`                                 | Clears the shared default store                                                                                                                                                      |
| `defaultMetaStore`                                 | The shared default store — `client.metaStore === defaultMetaStore` tells a client on the shared store from one with its own                                                          |

#### Cross-origin servers {#meta-store-cors}

When the API is on another origin, the browser hides the `ETag` header unless the server sends `Access-Control-Expose-Headers: ETag`, and `If-None-Match` needs the preflight to allow it (`Access-Control-Allow-Headers: If-None-Match`, plus any auth headers you already send). Without the exposed ETag the client stores nothing: one full `/meta` per client. If the preflight rejects `If-None-Match`, the client retries that request without it and stops sending it for that store key for 5 minutes (`unconditionalMs`), then tries a conditional request again. `meta()` does not fail because of the store.

## Actions {#actions}

`action<R>()` invokes any [declared action](./actions) on the controller by name. The client reads `/meta` (cached), looks up the action descriptor, then dispatches based on `processor`.

```typescript
client.action<R>(name: string, id?: ..., input?: unknown): Promise<R>
```

The identifier is **object-only** — single object for `'row'` actions, array of objects for `'rows'` actions, omitted for `'table'` actions. Even single-field PK tables send `{ id: "abc" }`, never bare `"abc"`. The third `input` argument carries the action's `@InputForm` payload — see [Form input](./actions#input-form). The wire body is the envelope `{ ids?, input? }`; the client wraps your call's args into it.

```typescript
// processor: 'backend', level: 'row' — POST { "ids": { "id": "abc123" } }
const result = await users.action("block", { id: "abc123" });
// → { message: "User abc123 blocked" }

// level: 'rows' — pass an array of identifier objects
await users.action("lock", [{ id: "a" }, { id: "b" }]);

// composite PK
await members.action("promote", { tenantId: "acme", userId: "u1" });

// unique-index addressing (same controller, different identification)
await users.action("promote", { email: "jane@example.com" });

// level: 'table' — no identifier, no input → no body sent
await users.action("refresh-cache");

// processor: 'navigate' — substitutes $1 with preferredId and navigates
await users.action("edit", { slug: "alpha" }); // → /users/alpha/edit

// @InputForm payload (third arg) — POST { "ids": ..., "input": ... }
await users.action("approve", { id: "o1" }, { note: "looks good" });

// Table-level + @InputForm (no id) — POST { "input": ... }
await users.action("broadcast", undefined, { message: "hi" });

// Typed return shape
const r = await users.action<{ message: string }>("block", { id: "abc" });
r.message; // typed
```

The `<R>` return-type generic asserts the server handler's response shape (commonly `{ message?: string, ... }` per convention). Default `R = unknown`.

`action()` is always POST for `processor: 'backend'`. The path comes from the meta builder — method-decorator actions resolve to the bound HTTP path; class-level backend actions use the dev-supplied path verbatim.

### Form-schema discovery — `getActionForm()` {#get-action-form}

When an action declares [`@InputForm()`](./actions#input-form), `/meta` carries an `inputForm` field with the form's name. `getActionForm(name)` lazily fetches the schema from `GET <controller>/meta/form/<inputForm>`, deserializes it via `deserializeAnnotatedType`, and returns the `TAtscriptAnnotatedType` ready to hand to a form renderer.

```typescript
const meta = await users.meta();
const action = meta.actions.find((a) => a.name === "approve");

if (action?.inputForm) {
  const form = await users.getActionForm("approve");
  // → TAtscriptAnnotatedType, ready for @atscript/ui form components
  // Render the form, collect input, then:
  await users.action("approve", { id: "o1" }, collectedInput);
}
```

When the action also carries `formUrl` (a [class-level form served by another controller](./actions#class-level-input-form)), the schema is fetched from `baseUrl + formUrl` instead.

Returns `null` when the action has no `inputForm`, or the action name isn't on `/meta`. Cached per resolved URL on the client instance — repeated calls for the same form make only one HTTP request. Failed fetches are evicted from the cache so retries can re-fetch.

`getActionFormTexts(name)` returns the texts the form was served with in the client's [locale](./i18n#client-locale) — its `$i18n`: the registered message templates and the translated literals of its expressions — or `undefined` when there are none. It reads the same cached response, so it costs no extra request. Merge them into your UI texts to show the form's expression results in the user's language (`@atscript/ui` action forms do this for you).

### Available actions for one row — `availableActions()` {#available-actions}

`availableActions(id)` asks the server which row-level actions the caller may run on one row right now, including rows the caller cannot read. It calls [`GET /meta/actions/:id`](./actions#available-actions); an object id uses the composite form `?k1=v1&k2=v2`. Id forms are the same as [`one()`](#one):

```typescript
const { actions, disabledReasons } = await orders.availableActions("o2");
// actions: ["edit"]; disabledReasons: { ship: "Order already shipped" }
```

An unknown id and an id the caller may not act on both resolve to `{ actions: [] }`. Use it for a detail view opened from a link or a notification. On lists, [`$actions`](./actions#actions-augmentation) gives the same answer per row, as part of the read.

### Delegated actions — `idMap` {#delegated-actions}

An action listed by a view with [`@DbActionsFrom`](./view-actions) carries `owner` (the controller that runs it) and, when the ids are renamed, `idMap`. Pass the view's rows as usual — `action()` maps each one to the owner's identification (`{ [ownerField]: row[path] }`) before POSTing to `value`, and navigate `$1` uses the mapped id in `idMap` key order. A dot path reads a nested value (`{ org: { id } }`) or a flat key spelled like the path (`{ "org.id": … }`, checked first). A row missing a mapped path throws `TypeError` naming the action and the path.

```typescript
const board = new Client<typeof IssueBoard>("/api/issue-board");
const rows = await board.query({ controls: { $actions: true } as const });
await board.action("close", [rows[0], rows[1]]); // POST /api/issues/actions/close { ids: [{ id: … }, …] }
```

`actionIdentifier(action, rowOrId, preferredId)` is the same mapping as a standalone export (with no `idMap` it picks the `preferredId` fields) — use it when a UI builds `ids` itself. [`availableActions(id)`](#available-actions) on the view answers delegated actions only when the source id is the view id renamed; otherwise ask the `owner`.

### Query targets — `actionOnQuery()` / `countActionTarget()` {#query-targets}

Run a `'rows'` action whose `/meta` entry carries `queryTarget` on every row matching a query (see [Query targets](./query-targets)):

```typescript
const target = { filter: { teamId: "a" }, search: "login", exclude: [{ id: 7 }] };
const { matched } = await issues.countActionTarget("close", target); // dry run
const summary = await issues.actionOnQuery("close", { ...target, expectCount: matched });
// → { matched, processed, skipped: [{ id, reason? }], failed: [{ id, reason? } | { id, reason, status, code? }], aborted?, messages?, message? }
```

- The target is `{ filter?, search?, index?, exclude?, expectCount?, maxRows? }` (`TDbQueryTarget<T>`); the client sends `{ query: { q, … }, input? }` with `q` built from `filter` / `search` / `index`.
- The request goes to `queryTarget.url` when present (a delegated action: the view's route), else to `value`.
- An action without `queryTarget` throws `ActionUnsupportedError` before any request.
- Any other key in the target throws `ClientValidationError` before the action is called: an ignored filter would run it on every row.
- Server refusals throw `ActionTargetError` with `code` (`TARGET_INVALID`, `TARGET_TOO_LARGE`, `TARGET_CHANGED`), `cap` and `matched`. On `TARGET_CHANGED`, re-confirm with the new `matched` and retry.
- The return type defaults to `TDbActionTargetSummary`; pass a type argument when the handler returns something else.
- A run that stopped part-way answers normally (no throw) with `aborted: { status, message }`; the batches before it stayed applied and `failed` lists the rest. Show it as a partial result, not a success.
- A `failed` entry an error caused carries that error's `status` and `code` (e.g. `429` / `STORE_THROTTLED` for a row worth retrying later); a text reason and `"not run"` have neither, and `if (entry.status !== undefined)` narrows the entry to an error failure, whose `reason` is always a `string`. See [Failing a row with an error](./query-targets#fail).
- A delegated run passes on the source handler's `message`: `messages` per batch, `message` the distinct ones joined by newlines.

### Client-side validation

The client refuses obviously-wrong shapes BEFORE the network round-trip:

- `'row'` level + non-object (scalar, `null`, array) for `id` → `TypeError`.
- `'rows'` level + non-array (single object included — no auto-wrap) for `id` → `TypeError`.
- `input` is `unknown` at the type level — the client does **not** validate it. The caller's responsibility is to match the action's `inputForm` schema; server-side validation depends on a Moost atscript validator pipe being installed (see [Actions — Validation](./actions#input-form)).

The TypeScript signature catches the `id`-shape cases at compile time when `Client<typeof T>` is used; untyped `Client<>` clients fall back to `Partial<Record<string, unknown>>` and get only the runtime guard.

When the server's [disabled gate](./actions#server-side-gate) rejects, `action()` throws `ActionDisabledError` (HTTP 409) — see [Error cases](#error-cases) below.

### Navigate dispatch

By default, navigate actions call `window.location.assign(url)`. Inject a SPA router via the `navigate` option:

```typescript
import { useRouter } from "vue-router";
const router = useRouter();

const users = new Client<typeof User>("/api/users", {
  navigate: (url) => router.push(url),
});

await users.action("edit", { slug: "alpha" }); // → router.push('/users/alpha/edit')
```

For `'row'`-level navigate, the client substitutes `$1` by walking `meta.preferredId` declaration order — NOT object-key insertion order. Each value is `encodeURIComponent`'d, compound preferred-ids are joined with `/`. Missing fields render as empty segments (e.g. `acme//jane`), not the literal `"undefined"`.

```typescript
// preferredId = ['tenantId', 'userId']
await users.action("edit", { userId: "jane", tenantId: "acme/co" });
// → navigate('/members/acme%2Fco/jane/edit') — order from preferredId, not object keys
```

For `level: 'rows'` and `level: 'table'` navigate actions, `value` is used verbatim — no `$1` substitution.

### Identifier rendering helpers {#identifier-helpers}

The same identifier-to-string logic the client uses internally for `$1` substitution is exported as standalone helpers. Reach for these when you need to render a row identifier outside `Client.action()` — prompt text in a confirm dialog, log lines, deep-link copy, audit messages.

```typescript
import { formatIdentifier, encodeNavigateId, formatIdentifierField } from "@atscript/db-client";

// Raw form (no URL encoding) — for prompt text, error messages, logs.
formatIdentifier({ tenantId: "acme/co", userId: "jane" }, ["tenantId", "userId"]);
// → "acme/co/jane"

// URL-encoded form — same logic Client.action() applies for navigate $1.
encodeNavigateId({ tenantId: "acme/co", userId: "jane" }, ["tenantId", "userId"]);
// → "acme%2Fco/jane"

// Single-value coercion (null / undefined → "", primitives via String,
// objects/arrays via JSON.stringify).
formatIdentifierField(undefined); // ""
formatIdentifierField(123n); // "123"
formatIdentifierField({ a: 1 }); // '{"a":1}'
```

| Helper                  | Encoding   | Use for                                                                |
| ----------------------- | ---------- | ---------------------------------------------------------------------- |
| `formatIdentifier`      | none       | Prompt text, error messages, log lines, dialog titles                  |
| `encodeNavigateId`      | URL-encode | Navigate-URL templates (only when building deep links outside actions) |
| `formatIdentifierField` | none       | Single-value coercion with `null`/`undefined` → `""` semantics         |

### Error cases {#error-cases}

```typescript
import {
  ActionNotFoundError,
  ActionUnsupportedError,
  ActionDisabledError,
  ClientError,
} from "@atscript/db-client";

try {
  await users.action("ship", { id: "abc" });
} catch (e) {
  if (e instanceof ActionNotFoundError) {
    /* action name not in /meta */
  }
  if (e instanceof ActionUnsupportedError) {
    /* processor: 'custom' (handle the event yourself), or
       processor: 'navigate' with no browser env and no navigate option */
  }
  if (e instanceof ActionDisabledError) {
    /* HTTP 409 — server-side disabled gate rejected the row(s).
       Typed accessors layered on top of ClientError: */
    e.action; // "ship"
    e.id; // { id: "abc" }  (row-level rejection — submitted identifier object)
    e.ids; // [...]          (rows-level rejection — full list of failing identifier objects)
    e.reason; // "Order already shipped" — shared reason, when the predicate returned one
    e.reasons; // ["Locked", null]      — rows-level, aligned with e.ids (null = no reason)
  } else if (e instanceof ClientError) {
    /* any other server non-2xx — same shape as other endpoints */
  }
}
```

`ActionDisabledError extends ClientError`, so a generic `instanceof ClientError` catch still handles gate rejections — use the typed branch when you want `e.action` / `e.id` / `e.ids` / `e.reason` / `e.reasons` without indexing into `body`. When the server's predicate returned a [reason](./actions#disabled-reasons), `e.message` is already that reason — show it as is. See [Actions — Server-side Gate](./actions#server-side-gate) for the server-side declaration.

`processor: 'custom'` actions cannot be invoked through the client — those describe UI events your application dispatches itself. The client throws `ActionUnsupportedError` in that case.

### Success response convention

Backend action handlers may return any JSON. Convention: if the response has `{ message: string }`, the UI toasts it; otherwise the UI uses a generic per-level message. See [Actions — Success response](./actions#success-response) for the server side.

```typescript
const result = await users.action<{ message?: string }>("block", { id: "abc" });
if (result?.message) toast(result.message);
else toast("Action completed");
```

## Per-row action availability — `$actions=true` {#dollar-actions}

Add `$actions: true` to any read-method `controls` to ask the server which row/rows-level actions each returned row qualifies for. The server runs every row/rows-level `disabled` predicate against the returned rows inside that action's scope and attaches `$actions: string[]` (action names that did NOT reject the row) to each row.

```typescript
const r = await users.query({
  filter: { active: true },
  controls: { $actions: true } as const,
});
r[0].$actions; // string[] | undefined  (typed via ClientResponse<T, Q>)

// Pages and one() too
const page = await users.pages({ controls: { $actions: true } as const }, 1, 25);
page.data[0].$actions;

const single = await users.one({ id: "abc" }, { controls: { $actions: true } as const });
single?.$actions;

// Actions disabled WITH a reason (predicate returned a string) — action name → reason
r[0].$disabledReasons?.ship; // Record<string, string> | undefined
```

`$disabledReasons` is present only on rows where some action was disabled with a reason; its keys never appear in `$actions`. See [Actions — `$disabledReasons`](./actions#disabled-reasons-augmentation).

NOT augmented on `count()` and `aggregate()` — no row shape. `'table'`-level actions never appear in `$actions`. Action ordering follows `/meta.actions[]` declaration order.

See [Actions — `$actions=true`](./actions#actions-augmentation) for the full server-side pipeline (overlay filtering, `requiredFields`-driven projection widening, length-mismatch handling).

## Error Handling {#errors}

Non-2xx responses throw a `ClientError` with the HTTP status and structured error body. The error shape matches the server's [error response format](./crud#error-handling).

```typescript
import { Client, ClientError } from "@atscript/db-client";

try {
  await users.insert({ name: "" });
} catch (e) {
  if (e instanceof ClientError) {
    e.status; // 400
    e.message; // "Validation failed"
    e.errors; // [{ path: "name", message: "required" }]
    e.body; // full server error response
  }
}
```

`one()` is the exception — it returns `null` on 404 instead of throwing.

With a translator on the server, `message`s come in the requested [`locale`](./i18n#client-locale), and preflight errors are translated with the served templates; `code` and `params` stay the same in every language.

A `DbError` reaches the client with its code: `e.body.code` is `CONFLICT`, `FK_VIOLATION`, …, and each entry of `e.errors` carries a `code` (`UNIQUE`, `FK_MISSING`, `FK_RESTRICT`) and `params` to build a translated message from — see [Constraint violations](/api/crud#constraint-errors). moost-db's own refusals are coded the same way: `e.body.code` / `e.body.params` and each entry's `code` / `params` — `UNKNOWN_FIELD`, `FIELD_NOT_PERMITTED`, `INVALID_QUERY`, `VERSION_MISMATCH`, … (see [Request error codes](/http/i18n#request-error-codes)). Branch on `code`, never on the message.

A handler may answer an error body with fields of its own (`quota`, `tier`, …). `ServerError` admits extra fields, and `ClientError<B>` types them:

```typescript
interface QuotaBody extends ServerError {
  code: "quota_reached";
  limit: number;
}
if (e instanceof ClientError && e.body.code === "quota_reached") {
  const { limit } = (e as ClientError<QuotaBody>).body;
}
```

When the error response is not JSON (a proxy or gateway page), `e.body` is `{ message, statusCode }` with `message` = the HTTP status text, or `HTTP <status>` when the response carries none (HTTP/2 has no status text) — `e.body.message` is never empty.

### `TransportError` — no server verdict {#transport-error}

A `ClientError` means the server **answered and rejected**. A `TransportError` means there is **no verdict at all**: `fetch` itself rejected (network down, DNS, CORS, an `AbortError` from an `AbortSignal`), or a 2xx response carried a body that is not JSON. The request may or may not have reached the server, so **a write may have committed** — reload the row before retrying a non-idempotent write instead of blindly re-sending it.

```typescript
import { Client, ClientError, TransportError } from "@atscript/db-client";

try {
  await users.update({ id: 7, status: "active", version: 3 });
} catch (e) {
  if (e instanceof ClientError) {
    // the server rejected — e.status / e.errors are authoritative
  } else if (e instanceof TransportError) {
    e.method; // "PATCH"
    e.url; // full request URL
    e.cause; // the original error (e.g. cause.name === "AbortError")
    // unknown outcome: re-read the row, then decide whether to retry
    const current = await users.one(7);
    if (current?.version === 3) await users.update({ id: 7, status: "active", version: 3 });
  }
}
```

`TransportError` does not extend `ClientError`; it exposes `method`, `url`, the standard `cause`, and `aborted` — `true` when the request was cancelled through a [`signal`](#signal) rather than lost.

## Client-Side Validation {#validation}

Write methods (`insert`, `update`, `replace`) automatically validate data client-side against the Atscript type fetched from `/meta`. This catches type errors before they reach the server.

```typescript
// Throws ClientValidationError before sending the request
await users.insert({ name: 123 }); // name must be string
```

`ClientValidationError` is a [`ClientError`](#errors): `status` `400`, `body` shaped like the server's validation envelope (`{ message, statusCode: 400, errors }`), and `preflight: true` — so one `instanceof ClientError` branch shows field errors from the preflight and from the server alike. It is exported from `@atscript/db-client` (and, as the same class, from `@atscript/db-client/validator`).

Before it validates, the preflight applies the served type's [`@normalize.*`](/api/crud#normalization) annotations, the way the server's write does, and **sends the normalized data**: what the client checks is what the server stores. Patch operators and nested relation data are included; the caller's object is not changed.

```typescript
// email: @normalize.trim @normalize.lowercase
await users.insert({ email: " Ann@Example.COM ", name: "Ann" });
// sends { email: "ann@example.com", name: "Ann" }
```

### Checking a record without writing it — `preflight()` {#preflight}

`preflight(data, mode)` runs exactly the checks a write runs before it sends anything, and sends nothing. `mode` is `"insert"` (what `insert()` runs), `"patch"` (`update()`) or `"replace"` (`replace()`). It lifts `$cas` to the version field, applies `@normalize.*`, validates the result for that mode, and returns the payload the write would send. A record that fails throws the `ClientValidationError` the write would throw, with the same `errors`.

```typescript
// The order refers to a new address: check the order first, so an invalid
// order leaves no address behind (a missing @db.rel.FK field passes the client's insert checks)
await orders.preflight(orderDraft, "insert");
const { insertedId } = await addresses.insert(addressDraft);
await orders.insert({ ...orderDraft, addressId: insertedId });
```

The client accepts an insert or a replace without a required foreign key, because a nested object or a parent may supply it on the server. The server refuses the row with a validation error at the field when nothing did.

It takes one record or an array, typed like the write of the same mode. The result is the payload as the write would send it: a `$cas` lifted into the version field (`{ id, $cas: { version: 4 } }` → `{ id, version: 4 }`) and the normalized values. It is a new object only where something changed; when nothing did, it is the object you passed in, so copy it before you change it. The write methods call `preflight` themselves: there is no need to call it right before `insert()`, `update()` or `replace()`.

Access the validator directly for form generation or custom validation:

```typescript
const validator = await users.getValidator();
validator.flatMap; // Map of field paths → annotated types
validator.navFields; // Set of navigation field names
const data = validator.normalize(input, "insert"); // @normalize.* applied
validator.validate(data, "insert"); // throws on failure
```

`validate` checks data as given; call `normalize` first, as the write methods do.

Server-managed fields follow the server's rules, read from the annotations the [`/meta` type](./crud#get-meta) keeps: insert and replace accept a missing `@db.default*`, `@db.rel.FK` or `@db.column.version` field and a missing [derived column](/api/storage#derived-columns), replace a missing [`@db.onUpdate.now`](/api/defaults#on-update) field (`number.timestamp.updated` is also `@db.default*`, so insert may omit it too), insert and replace a missing [`@db.onUpdate.inc`](/api/defaults#on-update-inc) counter, and `$inc` / `$dec` / `$mul` on a derived column is a `ClientValidationError` before any request is sent. A view's [`@db.compute`](/views/computed-columns) field is server-managed too: writes through a [writable view](./writable-views) validate against the served view type, and its own fields — optional by rule, `@db.compute` server-managed — may be left out, while a full view row read back also passes (the server drops them).

```typescript
// customerId / amount are @db.column.derived (required in the type)
await orders.insert({ id: 1, status: "open", payload: { customer: { id: "c1" }, total: 3 } }); // ok
await orders.update({ id: 1, amount: { $inc: 1 } }); // ClientValidationError at "amount"
```

For form and plugin code, `@atscript/db/validator` exports `isServerStampedOnUpdate(metadata)` and the `SERVER_STAMPED_ON_UPDATE_KEYS` set behind it: `true` when a field carries `@db.onUpdate.now` or `@db.onUpdate.inc`, i.e. the server overwrites it on every update — e.g. to show it read-only in an edit form (`isServerStampedOnUpdate(validator.flatMap.get("updatedAt")!.metadata)`).

Its insert-side counterpart is `isDefaultedOnInsert(metadata)` with the `DEFAULTED_ON_INSERT_KEYS` set: `true` when a field carries `@db.default`, `@db.default.increment`, `.uuid`, `.now` or `.store`, i.e. the database fills it when an insert leaves it out. The insert validator treats such a field as optional whatever its type says, so a create form can leave it unset.

For a field written in one kind of write only (`@db.writable.create` / `.update`), `writableIn(metadata, "insert" | "update")` with the `WRITABLE_KEYS` set answers whether that write may set it — render it read-only where it may not. See [Forms and `/meta`](/api/write-lifecycle#forms-and-meta).

Patch preflight is **merge-aware**, mirroring the server's update validation exactly: a nested [`@db.patch.strategy 'merge'`](../api/update-patch#embedded-object-patches) block validates as a deep partial — absent required keys (e.g. server-stamped fields) pass, present keys are still type-checked — while non-merge nested objects keep full validation, since they are `$set` as a whole. Insert and replace always validate the full shape.

A **replace** may leave out a field that `/meta` marks [`readOnly`](./crud#meta-read-only), even when its type requires it: the server fills it or keeps the stored value. An object may be left out when any leaf of it is marked: the server then keeps the stored object whole. One that is sent still needs its required writable leaves. `client.getValidator()` and `createClientValidator(meta)` know the marks; pass `metaFields: meta.fields` to a `ClientValidator` you build yourself.

A form or patch builder decides the same way where it may send a partial object: `mergeStrategyPaths(type)` from `@atscript/db/validator` returns the dot-paths (no array indices) of the objects and arrays whose merge strategy applies — those a patch reaches by their own path, as [Where Merge Applies](/api/update-patch#where-merge-applies) describes. A patch may leave children out of an object only when its path is in the set; any other nested object is sent whole. On the client, pass the deserialized `/meta` type.

### Lenient writes (projected metas) {#lenient-writes}

When the served `/meta` type is a **projection** of the full server-side type (e.g. an ARBAC read overlay strips fields the caller may write but not read), strict preflight rejects legitimate writes carrying those fields. Opt into tolerance for _unknown_ properties on writes — required fields and formats stay enforced, and the server remains authoritative:

```typescript
const users = new Client<typeof User>("/api/users", { lenientWrites: true });
// or standalone:
const validator = createClientValidator(meta, { lenientWrites: true });
```

Leave it off elsewhere — strict preflight catches typos. Note that servers on `@aooth/arbac-moost` stamp write-granted fields into the served type as [`writeOnly`](./crud#write-only) instead of stripping them, which removes the need for this flag in most setups.

## Re-exports

### Query types (from `@uniqu/core`)

- `Uniquery`, `UniqueryControls` — query and control types
- `FilterExpr` — filter expression type
- `AggregateQuery`, `AggregateResult` — aggregation types
- `BucketExpr`, `BucketUnit`, `WeekStart`, `CalendarBucketLabel` — calendar-bucket entry and label types
- `ValidGroupBy` — the `$groupBy` check `aggregate()` applies
- `ValidAggSort` — the `$sort` check `aggregate()` applies
- `AggregateControls`, `NestedAggregateControls`, `UniqueryInsights` — the parts of an `aggregate()` query
- `TypedWithRelation` — relation loading type

```typescript
import type { FilterExpr, Uniquery } from "@atscript/db-client";
```

### Calendar-bucket helpers (from `@uniqu/core`)

- `bucketSeries(first, last, unit, { weekStart?, tz?, maxLength? })` — every label from `first` through `last` (type `BucketSeriesOptions`)
- `nextBucketLabel(label, unit, { weekStart?, tz? })` — the label of the following bucket (type `NextBucketOptions`)
- `bucketStartInstant(label, tz)` — the first instant (epoch ms) of a label's local date or hour in `tz`

See [Calendar Buckets — Filling gaps](/api/calendar-buckets#filling-gaps).

### Wire / shape types (from `@atscript/db`)

- `TDbActionInfo`, `TDbActionLevel`, `TDbActionIntent`, `TDbActionProcessor` — `/meta.actions[]` entry shape
- `TDbAvailableActions` — [`availableActions()`](#available-actions) response
- `TDbActionTargetSummary` — [`actionOnQuery()`](#query-targets) result of a summary-returning handler
- `TDbQueryTarget<T>` — the [`actionOnQuery()`](#query-targets) target
- `TCrudOp`, `TCrudPermissions` — `/meta.crud` shape (see [Permissions](./permissions))
- `TDbInsertResult`, `TDbInsertManyResult`, `TDbUpdateResult`, `TDbDeleteResult` — write-method return shapes

### Identifier helpers

Standalone exports of the same logic used internally for navigate `$1` substitution — handy when rendering identifiers outside `Client.action()`:

- `formatIdentifier(id, preferredId)` — raw `/`-joined identifier (no URL encoding)
- `encodeNavigateId(id, preferredId)` — URL-encoded `/`-joined identifier
- `formatIdentifierField(value)` — single-value coercion (`null` / `undefined` → `""`)
- `actionIdentifier(action, rowOrId, preferredId)` — the ids an action takes for a row, through a [delegated action's `idMap`](#delegated-actions)

See [Identifier rendering helpers](#identifier-helpers) for usage.

### Errors

All error classes — generic and action-specific — are exported as runtime values for `instanceof` discrimination:

- `ClientError` — base class for every non-2xx response. `status`, `body`, `errors` accessors.
- `ActionDisabledError extends ClientError` — HTTP 409 from the server-side action gate. Typed `action`, `id`, `ids`, `reason`, `reasons` accessors.
- `ActionTargetError extends ClientError` — a refused [query target](#query-targets) (400 / 409). Typed `code`, `action`, `matched`, `cap` accessors.
- `TransportError` — no server verdict: `fetch` rejected, or a 2xx body was not JSON. `method`, `url`, `cause`. Does **not** extend `ClientError`. See [TransportError](#transport-error).
- `ActionNotFoundError` — `Client.action(name)` called with a name not present in `/meta`.
- `ActionUnsupportedError` — `processor: 'custom'`, or `processor: 'navigate'` with no browser env and no `navigate` option; also `actionOnQuery()` on an action without `queryTarget`.
- `ClientValidationError extends ClientError` — thrown by client-side validation on `insert` / `update` / `replace` before sending: `status` 400, `preflight: true` (a runtime export of the main entry).

```typescript
import {
  ClientError,
  TransportError,
  ActionDisabledError,
  ActionNotFoundError,
  ActionUnsupportedError,
  ClientValidationError,
} from "@atscript/db-client";
```

### Action error body shape

`ActionDisabledError.body` matches this wire envelope (HTTP 409):

```ts
{
  name: "ActionDisabledError";
  statusCode: 409;
  message: string;
  action: string;                          // action name that rejected
  code?: "ACTION_DISABLED";                // only when no row has a reason
  params?: { action: string };             // with the code
  id?: Record<string, unknown>;            // 'row'-level rejections
  ids?: Record<string, unknown>[];         // 'rows'-level rejections
  reason?: string;                         // reason shared by every rejected row
  reasons?: (string | null)[];             // 'rows'-level, aligned with ids
}
```

## Method ↔ Endpoint Reference

| Method                 | HTTP   | Endpoint                               | Returns                                                                                              |
| ---------------------- | ------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `query()`              | GET    | `/query`                               | `DataOf<T>[]`                                                                                        |
| `count()`              | GET    | `/query` (`$count`)                    | `number`                                                                                             |
| `aggregate()`          | GET    | `/query` (`$groupBy`)                  | `AggregateResult[]`                                                                                  |
| `pages()`              | GET    | `/pages`                               | `PageResult<DataOf<T>>`                                                                              |
| `one()`                | GET    | `/one/:id` or `/one?k=v`               | `DataOf<T> \| null`                                                                                  |
| `insert()`             | POST   | `/` (`?$onConflict=ignore`)            | `TDbInsertResult` / `TDbInsertManyResult`, or the `…IgnoreResult` shapes with `onConflict: "ignore"` |
| `update()`             | PATCH  | `/`                                    | `TDbUpdateResult`                                                                                    |
| `replace()`            | PUT    | `/`                                    | `TDbUpdateResult`                                                                                    |
| `remove()`             | DELETE | `/:id` or `/?k=v`                      | `TDbDeleteResult`                                                                                    |
| `meta()`               | GET    | `/meta`                                | `MetaResponse`                                                                                       |
| `getActionForm()`      | GET    | `/meta/form/:name` or `formUrl`        | `TAtscriptAnnotatedType \| null`                                                                     |
| `getActionFormTexts()` | —      | _same response as `getActionForm()`_   | `Record<string, string> \| undefined` — the form's `$i18n`                                           |
| `getValidator()`       | —      | _client-side; uses `/meta`_            | `ClientValidator` (lazy, cached)                                                                     |
| `invalidateMeta()`     | —      | _client-side_                          | `void` — drops the cached `/meta`, validator and action forms                                        |
| `action()`             | POST   | _resolved from `/meta`_                | `unknown` (server response, or `void` for `'navigate'`)                                              |
| `actionOnQuery()`      | POST   | `queryTarget.url` or `value`           | `TDbActionTargetSummary` (or the handler's response)                                                 |
| `countActionTarget()`  | POST   | `queryTarget.url` or `value` (dry run) | `{ matched: number }`                                                                                |

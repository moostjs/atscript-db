# db-client

Browser/SSR fetch client for `moost-db` REST endpoints. Zero runtime deps apart from `@atscript/db` types (type-only at runtime).

## Install

```bash
pnpm add @atscript/db-client
```

## Basic usage

```ts
import { Client } from "@atscript/db-client";
import type { User } from "./schema/user.as";

const users = new Client<typeof User>("/api/users");

await users.query(); // GET /api/users/query
await users.query({ filter: { active: true } });
await users.pages({ controls: { $sort: { name: 1 } } }, 1, 20);
// Geo (tables with @db.index.geo; all adapters → geo-search.md):
await listings.geoSearch([-122.42, 37.77], { controls: { $maxDistance: 50_000 } }); // rows + $distance
await listings.geoPages([-122.42, 37.77], {}, 1, 20);
// Vector (server `computeEmbedding`): controls with $search + $vector → rows typed `$score: number` (query + pages)
await docs.query({ controls: { $search: "ml", $vector: "embedding", $threshold: 0.8 } }); // every row $score >= 0.8
// Text search excerpt: $snippet = a field of T, or `${field}:${size}` (1–64 words, default 20) → rows typed `$snippet: TDbSnippetPart[]` (query + pages)
await docs.query({ controls: { $search: "cough", $snippet: "body:24", $select: ["id", "title"] } }); // parts { text, hit?: true } → crud.md#snippets
// Typed controls are CLOSED (`ReadControls<T>`): `{ $limit: 5, $sortt: … }` → compile error, in a `$with` entry's controls too; untyped Client: any `$`-key
await users.one(42); // GET /api/users/one/42 — server calls `resolveIdFilter(id)` which matches the PK or any primary identification (configurable via `@db.table.preferredId.uniqueIndex`)
await users.one({ username: "admin" }); // single-field unique idx → GET /api/users/one?username=admin (deterministic field-shape, no ambiguity)
await users.one({ orderId: 1, productId: 2 }); // composite key → GET /api/users/one?orderId=1&productId=2
await users.count({ filter: { active: true } }); // GET /api/users/query?$count=1
await users.aggregate({ controls: { $groupBy: ["role"], $select: [...] } });

await users.insert({ name: "Alice", email: "a@e.com" });
await users.insert([{ ... }, { ... }]); // array body → insertMany
// composite PK: insertedId = { orderId, productId } — pass it to one() as is; undefined when a DB-generated part is unknown
await users.insert(row, { returning: true }); // Prefer: return=representation → { insertedId, row? } (row = what one() answers; absent when the controller did not opt in via returnRepresentation() or the read-back failed). Single row only: an array with returning = type error
// Write types: insert → InsertOf<T>, update → PatchOf<T> (typed $inc/$dec/$mul on numbers, array ops on top-level arrays, $cas), replace → RowOf<T>. Rows through a navigation property = insert payload of their own table.
// No Record<string, unknown> index signature: an interface value fits (`users.insert(user)` with `user: User`); untyped Client → any object; undeclared keys on a typed Client = type error.
await users.update({ id: 1, status: "active" }); // PATCH
await users.update({ id: 1, $cas: { version: row.version } }); // SDK shape → sent as { id, version }; PK-only = versioned touch (bumps)
await users.replace({ id: 1, ...full }); // PUT — version column optional (server-managed)
await users.remove(42); // DELETE
await users.remove({ orderId: 1, productId: 2 }); // composite → DELETE /?orderId=1&productId=2

await users.meta(); // TMetaResponse — cached on the client instance
```

## `insert()` with `onConflict: "ignore"`

```ts
await tickets.insert({ id: 1, title: "A" }, { onConflict: "ignore" }); // POST /?$onConflict=ignore → { insertedId, conflict: false } | { conflict: true }
await tickets.insert(rows, { onConflict: "ignore" }); // → { insertedCount, insertedIds, inserted, conflicts } (indices into `rows`)
```

Types: `TDbInsertIgnoreResult` (single insert), `TDbInsertManyIgnoreResult` (batch). The option is `{ onConflict: "ignore" }` (inline, no named options type). Offer it only when `meta.crud.insert` includes `"onConflict"`.

## `aggregate()` and calendar buckets

```ts
import { bucketSeries, bucketStartInstant } from "@atscript/db-client";

const weekly = await tickets.aggregate({
  controls: {
    $select: [
      { $bucket: "week", $field: "openedAt", $tz: "Europe/Berlin", $as: "week" }, // serialized to bucket(…)
      { $fn: "count", $field: "*", $as: "n" },
    ],
    $groupBy: ["week"], // ValidGroupBy: an entry that is neither a field nor a $select bucket alias is a TYPE error
    $sort: { week: 1 },
  },
});
weekly[0].week; // string ("YYYY-MM-DD"; hour bucket "YYYY-MM-DDTHH:00"); string | null when openedAt is optional
```

- Result keys typed from `$select` (`AggregateResult`); aggregates `number`, plain fields keep their type; every aggregate but `count` / `countDistinct` is `| null` in an ungrouped query and with a `$where` (`row.total ?? 0`), `sum` / `avg` of an optional or nullable number field `number | null`, `avg` of a `decimal` / `long` = `DecimalText` (= `decimal`); `sum` / `avg` of a `decimal` = `decimal` (a string at run time: the server answers a decimal string on every adapter — compare with `Number(x)`).
- The type param is the CONTROLS (`aggregate<const C>(query: { filter?, controls: C & AggregateControlsCheck, insights? })`) → `filter` typed by `T` (typo = compile error; `$some` / `$none` on nav keys OK, server runs them); `$sort` keys must be `$groupBy` keys or `$select` fields / aliases (`ValidAggSort`, default aliases like `count_star` included). Check + rows = `@atscript/db`'s `AggregateCheck` / `AggregateRows` (re-exported, same as the server's typed `aggregate()` — rules: [aggregation.md](aggregation.md) rule 24). Runtime-built query (`AggregateQuery` value, `string[]` `$groupBy`) → `client.aggregate(q as never)` → rows `Record<string, unknown>`.
- Offer time grouping only when `meta.bucketUnits` has the unit and `meta.fields[path].bucketable === true`.
- Gap fill with `bucketSeries(first, last, unit, { weekStart?, tz? })` — pass the query's `$tz` (zone-free otherwise); time axis via `bucketStartInstant(label, tz)`. Rules, errors (400 / 501) → [calendar-buckets.md](calendar-buckets.md).
- Arithmetic: `{ $fn: "sum", $expr: { $op: "*", $args: ["price", "qty"] }, $as }` and `{ $expr, $as }` serialize to `sum(price*qty)` / `expr(a/b)` (`+` → `%2B`); `{ $fn: "first" | "last", $field, $as }` + `$rowOrder: { f: 1 }` → `first(f)` / `$rowOrder=f`. Aliases typed `number | null` (expressions) / the field's type (first, last). Offer operands from `meta.fields[path].numeric` when `meta.aggregateExpressions`.
- `{ $fn: "countDistinct", $field: ["a", "b"] }` → `countDistinct(a,b)`; `{ $fn, $field, $where: { status: "paid" }, $as }` → `sum(amount|status=paid):x` (typed filter; the alias `number | null` unless a count); `controls.$from: { $groupBy, $select, … }` = two-level aggregate — checked by `ValidNested` (outer names must be inner columns), rows typed `NestedAggregateResult`; `$from` serializes first. Re-exported: `NestedAggregateQuery`, `NestedAggregateResult`, `StageRow`, `AggregateStage`, `ValidNested`. Gate the UI on `meta.distinctFieldLists` / `conditionalAggregates` / `nestedAggregates`.
- Ungrouped: `$groupBy: []` + aggregate-only `$select` → one typed row over the filtered set (URL has no `$groupBy`); `sum` / `avg` / `min` / `max` / `first` / `last` typed `| null` (`null` over no row), counts `number`. Inner `$from: { $groupBy: [] }` = compile error.
- Type re-exports: `BucketExpr`, `BucketUnit`, `WeekStart`, `CalendarBucketLabel`, `BucketSeriesOptions`, `NextBucketOptions`, `ValidGroupBy`, `ValidAggSort` / `AggregateControls` / `NestedAggregateControls` / `UniqueryInsights` / `AggregateControlsCheck`, `DbAggregateControls` / `ValidControls`.

## Generic surface

```ts
class Client<T extends AtscriptClientShape = AtscriptClientShape, W extends AtscriptClientShape = WriteOf<T>, O extends TClientCallOptions = TClientCallOptions>
```

`T` is the Atscript-annotated type for the endpoint (e.g. `typeof User`). The constraint accepts any object with the standard Atscript brand fields (`__pk`, `__ownProps`, `__navProps`, `type`); plain interfaces and `Record<string, unknown>` also satisfy it. **`new Client('/users')` (no generic) works** with `unknown` / `Record<string, unknown>` fallbacks — typed callers gain inference.

### `ClientLike<T, W>` — a client without the class

`ClientLike<T, W> = Pick<Client<T, W>, keyof Client<T, W>>` — the class's public surface (overloads + JSDoc kept, private members excluded). Any object with every member stands in for a `Client` (no `extends` needed); type parameters / factory results as `ClientLike<T>` when code only calls the client. EVERY member is required (a member added to `Client` is at once required of implementers). Cannot perform an operation → reject with `ClientError(400, { message, statusCode: 400, code: "NOT_SUPPORTED" })` and leave it out of `/meta` (`crud`, `actions`, `aggregateFns`, `geoSearchable`). Read-only: working `meta`, `query`, `pages`, `one`, `count`, `getValidator` (`createClientValidator(await this.meta())`), `invalidateMeta`, `metaEtag` (may return `undefined`), `metaStore` (may be `undefined`); `availableActions` → `{ actions: [] }`, `getActionForm` → `null`, `getActionFormTexts` → `undefined`; reject the rest. Building `/meta` yourself → `serializeMetaType(type)` from `@atscript/db/meta` (browser-safe; options default `metaSerializeOptions()`) gives the `type` moost-db would serve (annotation list, shallow refs, terminal refs; moost-db adds its per-app `db.http.path` values and translation). Signature helper types exported: `ReadRow<T, Q>`, `InsertedRow<T>`, `ReadControls<T>` / `ReadQuery<T>`, `SingleInsertOf<T>`, `WriteOf<T>`, `AggregateCheck<T, Q>`, `AggregateControlsCheck<T, C>`, `AggregateRows<T, Q>` — generic read methods return rows typed by the call's query, so an implementation casts the rows it builds. An implementer's `aggregate` is generic over controls (`C extends AggregateControls<OwnOf<T>> | NestedAggregateControls<OwnOf<T>>`, `filter?: FilterExpr<OwnOf<T>, NavOf<T>>`, returns `AggregateRows<OwnOf<T>, { controls: C }>`).

Own per-call options → third type param `ClientLike<T, W, O>` (`ClientLike<T, WriteOf<T>, O>` keeps the default write model — `ClientLike<T, T, O>` drops a writable view's table), `O` = an interface extending `TClientCallOptions` (types every method's last `opts`; `insert` overloads add `onConflict` / `returning`); NEVER augment `TClientCallOptions` (global → a plain `Client` accepts the option and ignores it). `ClientLike<T, W, O>` still passes where `ClientLike<T>` is taken.

### Write model `W`

`W` types `insert` / `update` / `replace` / `remove`; EVERY read (rows, `$select`, filter, `$sort`, `$groupBy`, `one()`, action ids, the `insert(…, { returning: true })` row) is typed by `T`. Default `W = WriteOf<T>`: `T['__write']` — the table a `@db.view.writable` view's generated class names (`static __write: typeof Ticket`, type-only) — else `T`. Writable view: `new Client<typeof TicketRow>("/api/tickets")` → rows carry join / computed / host fields; `update({ id, ownerName })` = type error (not a table column) → [writable-views.md](writable-views.md). An explicit `W` wins (`Client<typeof TicketRow, typeof Ticket>`). `ClientLike<T>` defaults the same. Host-computed fields are plain fields of `T`: selectable, rows carry them; filter / sort type-check but answer 400 `FIELD_HOST_COMPUTED` (`meta().fields[k].hostComputed`).

Host-computed fields: type the client by the view declaring them (`Client<typeof TicketRow>`, [host-computed.md](host-computed.md)). Preflight against a writable view's `/meta.type`: own fields optional by rule, `@db.compute` server-managed → table-field bodies AND full view rows pass.

Per-method generic narrowing on `query()`, `pages()`, `one()`:

```ts
const r = await users.query({
  controls: { $with: [{ name: "posts" }] as const },
});
r[0].posts; // typed (no `any`) — relations not in $with are stripped from the row type
```

The narrowing mirrors backend `AtscriptDbReadable.findMany`: the row type omits `__navProps` by default, then re-adds the relations literally listed in `$with`. The `as const` (or a literal `$with: [...]`) is what TS needs to extract the relation names at the type level.

View fields read through a first-row join or declared with `@db.compute` are ordinary typed fields of the view type (`number`, `number | null` when optional) — sort / filter them like any column; `client.meta()` flags computed ones `fields[path].computed: true`.

## Constructor options

```ts
new Client<T>(path, {
  baseUrl?: string,                  // prepended to every URL
  fetch?: typeof fetch,              // custom fetch (SSR / testing / auth proxying)
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>),
  navigate?: (url: string) => void | Promise<void>,  // SPA router for action() navigate dispatch
  metaStore?: MetaStore | false,     // /meta ETag store; default = shared module-level store
  metaKey?: string,                  // store key; default = the /meta URL
  locale?: string | (() => string | undefined), // Accept-Language + per-locale caches → i18n.md
})
```

`headers` may be a function — re-evaluated per request, useful for token refresh. `navigate` overrides the default browser `window.location.assign` for `Client.action(name)` invocations of `processor: 'navigate'` actions.

## Actions

```ts
client.action<R = unknown>(
  name: string,
  id?: Partial<Own<T>> | Partial<Own<T>>[],
  input?: unknown
): Promise<R>

client.getActionForm(name: string): Promise<TAtscriptAnnotatedType | null>
client.getActionFormTexts(name: string): Promise<Record<string, string> | undefined> // the form's served $i18n, same cached response
```

Body shape on the wire is the **envelope** `{ ids?, input? }`:

- `ids` carries `id` (object for `'row'`, array of objects for `'rows'`, omitted for `'table'`).
- `input` carries the third arg, present only when supplied.
- Table-level + no `input` ⇒ no body sent.

Identifier shape is **object-only** — single object for `'row'` actions, array of objects for `'rows'` actions, omitted for `'table'` actions. Even single-field PK tables send `{ id: "abc" }`, never the bare scalar. See [actions.md](actions.md) for the full server-side contract (legitimate identification list, strict unknown-field rejection, precedence).

```ts
import {
  Client,
  ActionNotFoundError,
  ActionUnsupportedError,
  ActionDisabledError,
} from "@atscript/db-client";

await users.action("block", { id: "abc" }); // backend, row → POST { ids: { id: "abc" } }
await users.action("lock", [{ id: "a" }, { id: "b" }]); // rows → POST { ids: [...] }
await users.action("promote", { tenantId, userId }); // composite PK
await users.action("promote", { email: "jane@example.com" }); // unique-index addressing
await users.action("refresh-cache"); // table, no form → no body
await users.action("edit", { slug: "alpha" }); // navigate → /users/alpha/edit (preferredId-driven)

// @InputForm payload (third arg)
await users.action("approve", { id: "o1" }, { note: "ok" }); // → POST { ids: ..., input: ... }
await users.action("broadcast", undefined, { msg: "hi" }); // table + form → POST { input: ... }

await users.action<{ message: string }>("block", { id: "abc" }); // typed return shape

new Client("/api/users", { navigate: (url) => router.push(url) }); // SPA integration
```

### Client-side validation

The client refuses obviously-wrong shapes BEFORE the network round-trip:

- `'row'` level + non-object (scalar, `null`, array) for `id` → `TypeError`.
- `'rows'` level + non-array (single object included — no auto-wrap) for `id` → `TypeError`.
- `input` is `unknown` — no client-side validation. Caller must match the action's `inputForm` schema; server-side validation depends on a Moost atscript validator pipe (see [actions.md § `@InputForm`](actions.md#inputformformtype-validatoropts--structured-user-input)).

The TypeScript signature catches the `id`-shape cases at compile time when `Client<typeof T>` is used. Untyped `Client<>` clients fall back to `Partial<Record<string, unknown>>` and get only the runtime guard.

### Form-schema discovery — `getActionForm(name)`

Lazily fetches `GET <controller>/meta/form/<inputForm>` — or `baseUrl + formUrl` when the action carries `formUrl` (class-level forms served by another controller) — and returns the deserialized `TAtscriptAnnotatedType`. Returns `null` when the action has no `inputForm` declared, or the action name isn't on `/meta`. Cached per resolved URL on the client instance; failed fetches are evicted.

```ts
const meta = await users.meta();
const action = meta.actions.find((a) => a.name === "approve");
if (action?.inputForm) {
  const form = await users.getActionForm("approve");
  // → pass `form` to a UI form-renderer (e.g. @atscript/ui)
}
```

### `<R>` return-type generic

`action<R>(name, id?)` lets the caller assert the action handler's return shape. The server returns whatever the handler emits (commonly `{ message?: string, ... }` per convention); the client cannot validate. Use `<R>` to move the cast onto the call site:

```ts
const result = await users.action<{ message: string; affected: number }>("block", { id });
result.affected; // typed
```

Default `R = unknown` when omitted.

### Navigate URL substitution

For `level: 'row'` + `processor: 'navigate'`, the client substitutes `$1` in the action's `value` template by walking `meta.preferredId` field declaration order — NOT object-key insertion order. Each value is `encodeURIComponent`'d, compound preferred-id values are joined with `/`. Missing fields render as empty segments (e.g. `acme//jane`), NOT the literal `"undefined"`.

```ts
// preferredId = ['tenantId', 'userId']
await users.action("edit", { userId: "jane", tenantId: "acme/co" });
// → navigate('/members/acme%2Fco/jane/edit') — order from preferredId, not object keys
```

For `'rows'` / `'table'` navigate, `value` is sent verbatim (no substitution).

### Identifier rendering helpers

Same logic `Client.action()` uses for `$1` substitution, exported for consumers rendering identifiers elsewhere (prompt text, log lines, deep-link copy). `undefined` / `null` → `""` (never literal `"undefined"`); `bigint` → string; objects → JSON.

```ts
import { formatIdentifier, encodeNavigateId, formatIdentifierField } from "@atscript/db-client";
```

| Export                  | Use for                                                                  | Output for `{ tenantId: "acme/co", userId: "jane" }`, `["tenantId","userId"]` |
| ----------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `formatIdentifier`      | Human-readable (prompts, error messages, dialog titles). Raw, no encode. | `"acme/co/jane"`                                                              |
| `encodeNavigateId`      | Building deep-link URL templates outside `Client.action()`.              | `"acme%2Fco/jane"`                                                            |
| `formatIdentifierField` | Single-value coercion (one field, not whole object).                     | n/a — scalar in, string out                                                   |

### Errors

Throws:

- `ActionNotFoundError` — unknown name (not in `/meta`).
- `ActionUnsupportedError` — `'custom'` processor (UI dispatches the event itself); or `'navigate'` with no browser + no `navigate` option.
- `ActionDisabledError` — HTTP 409 from server-side gate. `extends ClientError`; adds typed `e.action` / `e.id` / `e.ids` / `e.reason` / `e.reasons` accessors (`e.message` is the reason when one exists). See [actions.md § Server-side gate](actions.md#server-side-gate).
- `VersionMismatchError` — HTTP 409 from OCC `$cas` mismatch. `extends ClientError`; adds typed `e.currentVersion: number` accessor. Auto-dispatched when the server response body has `kind: "version_mismatch"`. See [versioning.md § Handling 409](versioning.md#handling-409).
- `ClientValidationError` — preflight failure (no request sent). `extends ClientError` (`status` 400, `body: { message, statusCode: 400, errors }`, `preflight: true`) and a RUNTIME export of `@atscript/db-client` (same class as `/validator`) — an `instanceof ClientError` branch catches it too; check it FIRST or test `e.preflight`.
- `ClientError` — server non-2xx (other). `ClientError<B>` types a body with own fields; `ServerError` admits extra keys, `body.code` = the `DbError` code or moost-db's own (every 400/403/409 coded: `UNKNOWN_FIELD`, `INVALID_QUERY`, `VERSION_MISMATCH`, … + `body.params`), `errors[i].code` / `.params` per entry. `ActionDisabledError` and `VersionMismatchError` extend `ClientError`, so a generic catch still works. Non-JSON error body → `e.body = { message, statusCode }` with `message` = statusText or `HTTP <status>` (never empty).
- `TransportError` — NO server verdict: `fetch` rejected (network, DNS, CORS, `AbortError`) or a 2xx body was not JSON. `e.method`, `e.url`, standard `e.cause`, `e.aborted` (`true` for an `AbortError` / `TimeoutError` cause: a cancelled request, not a lost one). Does NOT extend `ClientError`. A write may have committed — reload the row before retrying a non-idempotent write.
- `TypeError` — client-side shape validation (non-object on row, non-array on rows).

## Per-call `signal`

Last optional arg `{ signal }` on `query`, `count`, `aggregate`, `pages`, `geoSearch`, `geoPages`, `one`, `insert` (merged with `onConflict`), `update`, `replace`, `remove` → passed to `fetch`. Abort → `TransportError` with `aborted: true`. `meta()` takes none (shared promise).

## Row typing

Rows of a table WITH nav props keep their field types. `query`/`pages`/`one`/`geo*` take a `const Q`: `$with: [{ name: "author" }]` narrows without `as const`; readonly arrays and the string shorthand narrow too. Unlisted relations are absent from the row type.

## Typed filters

`Own<T>` / `Nav<T>` / `Id<T>` / `Data<T>` / `ClientResponse<T, Q>` are computed from the `.as` type:

```ts
// Own<User>: own-prop fields (no nav props)
// Nav<User>: nav-relation fields (Record<string, unknown> when no nav present)
// Id<User>:  composite id shape when PK is composite, scalar otherwise
// Data<T>:   full data shape (Own + Nav)
// ClientResponse<T, Q>: response row — narrowed by literal $with; carries optional $actions?: string[] and $disabledReasons?: Record<string, string>
```

Autocomplete works on every filter path, sort key, and `$select` element. The query/one/pages return-type narrowing is automatic when `$with` is a literal (use `as const` if TS doesn't infer it as literal).

A literal `$select` array narrows the row to the listed fields + `$with` relations: `query({ controls: { $select: ["id", "name"] } })` → `rows[0].email` = type error. Dotted path keeps its top-level field; object form / `[]` / `string[]` → full row. No PK added — select it if you read it.

An array field is typed by its element (`tags: "a"`, `$in: ["a"]`; `tags: ["a"]` = type error). `$size` type-checks on array fields but has NO URL form — the client throws building the URL; filter by length server-side ([queries.md § Array fields](queries.md#array-fields--containment--size)).

Relational predicates type-check on NAV keys only — `query` / `count` / `pages` / geo methods:

```ts
await issues.query({ filter: { ticket: { $some: { status: "open" } } } }); // → ?ticket=$some(status=open)
await issues.count({ filter: { $or: [{ title: "x" }, { ticket: { $none: {} } }] } });
// @ts-expect-error — own field: { title: { $some: {} } }; unknown keys rejected too
```

Operand typed by the related model's fields; `$with` entry `controls` typed the same way. Server needs `@db.rel.filterable` on the relation (else 400) → `meta().relations[i].filterable === true`. Semantics → [queries.md](queries.md#relational-predicates--some--none).

## Per-row action availability — `$actions=true`

Opt-in URL control on read methods. When set, every returned row carries `$actions: string[]` — names of `'row'`/`'rows'`-level actions NOT disabled for that row. See [actions.md § `$actions=true`](actions.md#actionstrue--server-evaluated-row-availability) for the server-side pipeline.

```ts
const r = await users.query({
  filter: { active: true },
  controls: { $actions: true } as const,
});
r[0].$actions; // string[] | undefined  (typed via ClientResponse<T, Q>)
r[0].$disabledReasons?.ship; // reason string — only rows where an action was disabled WITH a reason
```

`$disabledReasons` keys never appear in `$actions`; how a UI renders the three cases → [actions.md § Disabled reasons](actions.md#disabled-reasons) rule 2.

Available on `query()` / `pages()` / `one()` / `count()` is N/A. `$count` and `$groupBy` paths are not augmented. `'table'`-level actions never appear.

## Delegated actions + query targets

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | An action with `idMap` (listed by a view via `@DbActionsFrom`, `owner` = the runner): pass THIS controller's rows/ids to `action()` — it maps each to `{ [ownerField]: row[path] }` (dot paths: nested value or a flat `"a.b"` key — flat first) and POSTs to `value`. Missing path → `TypeError`. Navigate `$1` uses the mapped id in `idMap` key order. `actionIdentifier(action, rowOrId, preferredId)` = same mapping for UIs.                                                                                                                                                                                                                                                                                                     |
| 2   | `actionOnQuery<R = TDbActionTargetSummary>(name, { filter?, search?, index?, exclude?, expectCount?, maxRows? }, input?)` → POST `{ query: { q, … }, input }` to `queryTarget.url ?? value`. `countActionTarget(name, target)` = dry run → `{ matched }`. Any other key in the target (`q`, a spread extra) → `ClientValidationError`, no action request. A run stopped part-way RESOLVES (no throw) with `aborted: { status, message }` + the rest in `failed` — render as partial. A `failed` entry an error caused has `status` + `code?` (e.g. 429 `STORE_THROTTLED` → offer retry); text reasons / `"not run"` have neither (narrow by `e.status !== undefined`). Delegated runs add `messages[]` / `message` (source handler's). |
| 3   | No `queryTarget` on the action (or not `'backend'`) → `ActionUnsupportedError` before any request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 4   | Refusals → `ActionTargetError` (`code`: `TARGET_INVALID` / `TARGET_TOO_LARGE` + `cap` / `TARGET_CHANGED` + `matched`). Pattern: count → confirm with user → run with `expectCount: matched` → on `TARGET_CHANGED` re-confirm with `e.matched`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Server semantics → [query-targets.md](query-targets.md), [view-actions.md](view-actions.md).

## One row's available actions — `availableActions(id)`

`await client.availableActions(id)` → `GET /meta/actions/:id` (object id → `?k1=v1&k2=v2`) → `{ actions: string[], disabledReasons? }` (`TDbAvailableActions`). Works for rows the caller cannot read; unknown / out-of-scope id → `{ actions: [] }`. Use for a single-row view; lists use `$actions`. Server rules → [actions.md § Available actions](actions.md#get-metaactionsid--available-actions-for-one-row).

## Error handling

```ts
import {
  ClientError,
  ActionDisabledError,
  VersionMismatchError,
  TransportError,
} from "@atscript/db-client";

try {
  await users.insert({ email: "bad" });
} catch (e) {
  if (e instanceof ActionDisabledError) {
    // HTTP 409 from server-side action gate (only thrown by client.action()).
    e.action; // the @DbAction name that rejected
    e.id; // row-level rejection — Record<string, unknown> (the submitted identifier object)
    e.ids; // rows-level rejection — Record<string, unknown>[]
    e.reason; // reason shared by every rejected row (predicate returned a string)
    e.reasons; // rows-level: (string | null)[] aligned with e.ids
  } else if (e instanceof VersionMismatchError) {
    // HTTP 409 from OCC $cas mismatch (PATCH/PUT with `version` or `$cas` in body).
    e.currentVersion; // row's now-stored version — refresh + retry
  } else if (e instanceof ClientValidationError) {
    // preflight, no request sent: type errors; `$cas` on insert / non-versioned table /
    // disagreeing with `version` (path "$cas", arrays "[i].$cas") — same messages as the server
  } else if (e instanceof ClientError) {
    e.status; // HTTP status
    e.body; // parsed JSON body from the server (includes `errors[]`)
    e.errors; // convenience: `body.errors ?? []`
  } else if (e instanceof TransportError) {
    // no verdict: fetch rejected or the 2xx body was not JSON — the insert MAY have committed.
    e.method;
    e.url;
    e.cause; // re-read before retrying a non-idempotent write
  }
}
```

## Meta + validator caching

- `client.meta()` lazy-fetches `/meta` on first call and caches the response. `client.invalidateMeta()` drops it plus the validator and action forms — call it when the viewer's identity changes on a reused client (`/meta` is per-user).
- **Meta store** — `meta()` revalidates through an ETag-keyed store (`import { MetaStore, clearMetaStore } from "@atscript/db-client"`). Rules:
  1. Default ON, one store shared by all clients: a new `Client` for a loaded controller, or `meta()` after `invalidateMeta()`, sends `If-None-Match` and reuses the stored body on `304`.
  2. Candidates are remembered per store key = the `/meta` URL. For a parametric mount (`/api/tenant/:id/todos`) pass `metaKey: "<route template>"` to all its clients → a new param value costs a `304`, not the full body. Safe even if `/meta` varies by param (the server sends `304` only for byte-identical bodies).
  3. Never stores errors or network failures; a `304` without a readable/known `ETag` refetches unconditionally. `meta()` never fails because of the store.
  4. On identity change call `clearMetaStore()` (default store) / `store.clear()` plus `invalidateMeta()` on kept clients. A cross-user `304` is byte-identical with moost-db, so this is hygiene, not a correctness fix.
  5. Bounded: `new MetaStore({ maxEntries })`, default 50 bodies, LRU. `metaStore: false` = always download.
  6. A conditional request refused at transport level (CORS preflight rejecting `If-None-Match`) → plain retry, and that key skips `If-None-Match` for `unconditionalMs` (default 5 min), then tries again.
- `client.metaStore` (read-only getter) — the `MetaStore` this client revalidates through: the shared default, the one passed in, or `undefined` for `metaStore: false`. Code handed a client (factories, UI caches) clears it with `client.metaStore?.clear()` — never read the private `_metaStore`. `defaultMetaStore` (exported) is the shared default: `client.metaStore === defaultMetaStore` ⇔ the client uses the shared store.
- `client.metaEtag()` — ETag of the body `meta()` resolved to; `undefined` before resolve / after `invalidateMeta()` / no readable ETag. Use it to key derived data (deserialized types, validators) across clients; equal ETag ⇒ identical `/meta` bytes.
- `$nulls` is typed like `$sort` (own field keys) and serialized as the `:first` / `:last` suffix. 6. Cross-origin: the server must send `Access-Control-Expose-Headers: ETag` and allow `If-None-Match` in `Access-Control-Allow-Headers`. Without the exposed ETag nothing is stored (behaves like `metaStore: false`). If the preflight rejects `If-None-Match`, the request is retried without it, and that key stops sending it.
- `meta.preferredId: string[]` is a guaranteed field (always populated; defaults to `primaryKeys`). Used internally for `'navigate'` URL substitution; consumers can read it to drive their own list-key selection or link-building.
- The client builds a runtime validator from the meta type (same validator engine as the server). Meta ships `refDepth: 0.5` so FK refs carry target discovery metadata only; nested-write depth is enforced server-side via `@db.depth.limit`. A prop declared through a reference chain carries the terminal `ref` (e.g. the dictionary, not the intermediate table) plus `db.rel.FK: true` — `deserializeAnnotatedType` yields `prop.ref.type().metadata.get('db.http.path')` of the dictionary (its canonical route in the serving app).
- `meta.fields[path]` is exact: `sortable` ⇔ `$sort` accepted, `filterable` ⇔ value-comparison filter accepted; `indexed?: true` is an advisory hint (`TFieldMeta.indexed`). `filterOps?: string[]` appears when `filterable` is false yet narrower operators pass (SQL JSON / array column → `["$exists"]`, SQL geoPoint → `["$exists"]`, plus `"$geoWithin"` on a geo-searchable adapter), and on any field whose adapter restricts its operators (`filterOps(fd)`) — a filter UI must offer only conditions whose operators are all listed; never infer "unfilterable" from `filterable: false` alone. `bucketable?: true` marks fields that accept a calendar bucket; `groupable?: true` marks fields that accept `$groupBy` (a distinct-values picker needs `filterable ∧ groupable`); top-level `meta.bucketUnits` (absent when none).
- Every `/meta` field (incl. `crud` whitelists, `versionColumn`, the inline endpoint read-only check — there is no top-level `readOnly`; `FieldMeta.readOnly` = per-field "never written, drop on write") → [moost-db.md § Meta endpoint shape](moost-db.md#meta-endpoint-shape).
- `TCrudOp` and `TCrudPermissions` are re-exported from `@atscript/db-client` for consumer convenience.

```ts
const validator = await client.getValidator();
validator.validate(payload, "insert"); // throws ClientValidationError with `errors: { path, message }[]`
validator.validate(payload, "patch");
validator.validate(payload, "replace");
```

`client.preflight(data, mode)` (`mode`: `"insert"` | `"patch"` | `"replace"` — what `insert()` / `update()` / `replace()` run) = the write's own client-side checks WITHOUT sending: `$cas` lifted → `@normalize.*` → validated for the mode; returns the payload AS SENT (`$cas` lifted into the version field, normalized values; copy-on-change — the caller's own object when nothing changed, so don't mutate it), throws the write's `ClientValidationError`. One record or an array, typed like the write. The writes call it themselves — use it to check a record before creating another one it depends on, never "to be safe" before the same write.

Pre-flight validation saves a round-trip on bad payloads. Server-managed fields (the plugin's skip list, derived `$inc/$dec/$mul` rejection) follow the server's rules — see [validation.md § Version column](validation.md#version-column).

Preflight normalizes first: `@normalize.*` from the served type is applied exactly as the server's write does (patch operators, nested rows), the result is validated and SENT — the caller's object is untouched. `validator.normalize(data, mode)` does the same for custom flows; `validator.validate()` alone does not normalize. See [validation.md § Normalization](validation.md#normalization-normalize).

Patch preflight is merge-aware: nested `@db.patch.strategy 'merge'` blocks validate as deep partials, same as the server — do NOT hand-fill server-stamped required keys just to satisfy the client validator. Non-merge nested objects still require their full shape on patch ($set as a whole); insert/replace always validate fully, except that a replace may omit a field `/meta.fields` marks `readOnly` (or an object with such a leaf: left out, it is kept whole) even when required — `getValidator()` / `createClientValidator(meta)` know it, `new ClientValidator(type, { metaFields: meta.fields })` by hand. See [validation.md](validation.md) for the per-mode contract.

`new Client(path, { lenientWrites: true })` makes write preflight tolerate UNKNOWN properties (required fields/formats still enforced). Use it when the served `/meta` type is a projection of the full server type (e.g. an ARBAC read overlay strips write-only fields) — otherwise a legitimate write carrying a stripped field is rejected client-side while the server accepts it. Leave off elsewhere: strict preflight catches typos. (`createClientValidator(meta, { lenientWrites })` for standalone validators.)

## Auth

Use `headers` for bearer / cookie / CSRF:

```ts
const client = new Client<typeof User>("/api/users", {
  headers: async () => ({
    Authorization: `Bearer ${await getToken()}`,
    "X-CSRF-Token": readCsrfCookie(),
  }),
});
```

For cookie-based auth, pass `credentials: 'include'` via a custom `fetch`:

```ts
new Client<typeof User>("/api/users", {
  fetch: (input, init) => globalThis.fetch(input, { ...init, credentials: "include" }),
});
```

URL serialization uses `@uniqu/url/builder` — same grammar the server parses (see `http-query-syntax.md`). For SSR, pass a fetch-compatible function via `fetch` and request-scoped tokens via `headers`.

## `null` on 404

`client.one(id)` returns `null` for HTTP 404. All other non-2xx responses throw `ClientError`.

## Read-response baseline

Server-side, every row-returning read endpoint silently widens `$select` to include `meta.preferredId` fields. So `users.query({ controls: { $select: ['name'] } })` against a `slug`-keyed table still returns rows containing both `slug` AND `name`. See [moost-db.md § Read-response baseline](moost-db.md#read-response-baseline) for the full contract — the consequence on the client side is that list/table UIs can rely on `preferredId` fields being present without remembering to include them in `$select`.

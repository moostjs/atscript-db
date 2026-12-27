# moost-db (`@atscript/moost-db`: REST controllers for tables and views)

URLs: [http-query-syntax.md](http-query-syntax.md). Buttons: [actions.md](actions.md). Typed client: [db-client.md](db-client.md).

## Set up

`npm i @atscript/moost-db moost @moostjs/event-http` (plus `@wooksjs/event-core` when you use `useRouteParams`). `tsconfig.json`: `experimentalDecorators: true` (else no routes), `emitDecoratorMetadata: true` (own services in constructors, `@InputForm()`). Build with Vite and `unplugin-atscript/vite`: Node.js cannot run decorators.

```ts
import { createAdapter } from "@atscript/db-sqlite";
import {
  AsDbController,
  AsDbReadableController,
  closeDbSpaces,
  provideDbSpace,
  ReadableController,
  TableController,
} from "@atscript/moost-db";
import { MoostHttp } from "@moostjs/event-http";
import { Moost } from "moost";

@TableController(Order) // path = name of the table: /orders
export class OrdersController extends AsDbController<typeof Order> {}

@ReadableController(OpenOrder) // views, read-only tables: GET only
export class OpenOrdersController extends AsDbReadableController<typeof OpenOrder> {}

provideDbSpace(createAdapter("./shop.db")); // before init()
const app = new Moost();
app.adapter(new MoostHttp()).listen(3000);
app.registerControllers(OrdersController, OpenOrdersController);
await app.init();
```

- **Every new controller is open to everybody**: add rules before you publish it.
- Tables are not created here: run the schema sync before ([schema-sync.md](schema-sync.md)).
- Path, first that is set wins: `registerControllers(["shop/orders", OrdersController])` (replaces the whole path) → `@TableController(Order, "shop/orders")` → `@db.http.path` in the model → name of the table. One prefix for all: `registerControllers({ prefix: "api", controllers: […] })` or `new Moost({ globalPrefix: "api" })`.
- Own services: `constructor(app: Moost, private readonly prices: PriceService) { super(app); }`.
- Second database: `provideDbSpace(db2, "analytics")` + `@db.space 'analytics'` or `@TableController(Visit, { space: "analytics" })`.
- `@TableController(() => db.getTable(Order), "orders")` for a table you build yourself (path required).
- Shutdown: call `closeDbSpaces()` in a `@MoostDispose()` method + `app.disposeOnSignals()`.
- `assertExposed(app, models)` warns about models with `@db.http.path` that no controller serves (`{ all: true, exclude }` for every model).
- Tests: `provideTestDbSpace([Order])` / `resetTestDbSpaces()` from `@atscript/moost-db/testing` ([testing.md](testing.md)).
- A view under `AsDbController` must be [writable](writable-views.md).

## Routes

| Request                                                   | Answer                                                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /query`                                              | rows; a number with `$count`; totals                                                                                                  |
| `GET /pages`                                              | `{ data, page, itemsPerPage, pages, count }`                                                                                          |
| `GET /one/:id`, `/one?a=1&b=2`                            | a row, 404. `:id`: primary key first, then unique fields (with `preferredId.uniqueIndex` only that key). `/one?…` with a non-key: 400 |
| `GET /geo`                                                | [geo-search.md](geo-search.md)                                                                                                        |
| `POST /query`, `/pages`, `/geo` with `{ "q": "<query>" }` | as the `GET` with this query, for one too long for a URL ([http-query-syntax.md](http-query-syntax.md))                               |
| `GET /meta`, `/meta/form/:name`, `/meta/actions/:id`      | description, form, allowed actions                                                                                                    |
| `POST /`                                                  | 201 `{ insertedId }`, list: `{ insertedCount, insertedIds }`, all or none                                                             |
| `PATCH /`                                                 | by key in the body, object or list: `{ matchedCount, modifiedCount }`                                                                 |
| `PUT /`                                                   | replaces: left-out fields get their default or `null`, also `@db.writeOnly` ones                                                      |
| `DELETE /:id`, `DELETE /?…` (no slash before `?`)         | `{ deletedCount }`, 404                                                                                                               |

- Paths have no slash at the end: `/orders/` is a 404.
- **`PATCH` / `PUT` of a missing row is 200 with `matchedCount: 0`**; 404 only when a version is sent. Without a key: 400 `INVALID_QUERY`.
- Field operations (`{"stock": {"$inc": 1}}`) and list operators work in `PATCH` ([patch.md](patch.md)). Related rows in a body only with `@db.depth.limit` on the model.
- **A unique `@db.writeOnly` field names no row over HTTP** (`/one`, `PATCH`, `DELETE`, action ids answer as for a field that is no key); server code still finds rows by it.
- `@db.writeOnly` values are in no answer, also not in rows of `$with`, and cannot be filtered or sorted. Server code reads them.

### Read-response baseline {#read-response-baseline}

Every row of a read has its `preferredId` fields and the version field, whatever `$select` says (version: unless excluded by name). Not in totals, not in rows of `$with`.

### Serve only some requests

```ts
@Inherit(false) // from moost; no route decorator: the route is gone
override async remove(): Promise<never> { throw new Error("not served"); }
@Inherit(false)
override async removeComposite(): Promise<never> { throw new Error("not served"); }
protected override buildCrud() { const { remove: _, ...crud } = super.buildCrud(); return crud; } // /meta
```

Others: `insert`, `update`, `replace`, `query`, `pages`, `getOne` + `getOneComposite`, `geo`.

### Insert options {#insert-ignore-and-closing-spaces}

- `POST /orders?$onConflict=ignore`: rows with a taken key or unique value are skipped: `{ insertedId, conflict }`, list: `{ insertedCount, insertedIds, inserted, conflicts }` (positions). Not with a new related row in the body. Refuse it with `ctx.onConflict` in `prepareRequest`.
- `protected override returnRepresentation() { return true; }` + header `Prefer: return=representation` (client: `insert(row, { returning: true })`) → `{ insertedId, row }` for a single object. It reads with a second `prepareRequest`, `endpoint: "one"`: **decide by `ctx.endpoint`, not by the route**, or the row leaks to callers who may only insert.

## Hooks (override on subclass) {#hooks-override-on-subclass}

| Hook                                                                                                                                                                | Use                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepareRequest(ctx)`                                                                                                                                               | first on every request, async; throw to refuse; load rights here. `ctx.endpoint`: `query`, `pages`, `geo`, `one`, `insert`, `update`, `replace`, `remove`, `meta`, `metaForm`, `action`, `availableActions`, `delegatedAction`; `ctx.action`, `ctx.controls` (may be changed), `ctx.filter` (frozen), `ctx.hasRelationFilters`, `ctx.onConflict` |
| `transformFilter(filter)`                                                                                                                                           | rows of `/query`, `/pages`, `/geo`, totals; may be async                                                                                                                                                                                                                                                                                         |
| `transformOne(filter)`                                                                                                                                              | rows of `/one`, `DELETE`, actions; default `transformFilter`                                                                                                                                                                                                                                                                                     |
| `transformRelationFilter(path, filter)`                                                                                                                             | related rows a client's `$some` / `$none` looks at                                                                                                                                                                                                                                                                                               |
| `hasField(path)`                                                                                                                                                    | sync; `false` = unknown field in every request                                                                                                                                                                                                                                                                                                   |
| `transformProjection(select)`                                                                                                                                       | leave fields out of rows                                                                                                                                                                                                                                                                                                                         |
| `validateControls(controls, type)`                                                                                                                                  | change or refuse (return a text) `$limit`, `$with`, … `type`: `query`, `pages`, `geo`, `getOne`, `nested`                                                                                                                                                                                                                                        |
| `validateInsights(fields)`                                                                                                                                          | refuse a field with your own text                                                                                                                                                                                                                                                                                                                |
| `computeHost(rows, ctx)`                                                                                                                                            | [fields the server fills](host-computed.md)                                                                                                                                                                                                                                                                                                      |
| `decorateRows(rows, ctx)`                                                                                                                                           | extra `$keys` on rows, one call per response; not a way to correct stored values (the database still filters by them)                                                                                                                                                                                                                            |
| `computeEmbedding(text, field)`                                                                                                                                     | vector for `$vector`                                                                                                                                                                                                                                                                                                                             |
| `resolveRowIds(ids, ctx)`                                                                                                                                           | renamed ids                                                                                                                                                                                                                                                                                                                                      |
| `onWrite(action, data)`, `onRemove(id)`                                                                                                                             | change the body before checks; outside the transaction                                                                                                                                                                                                                                                                                           |
| `readableFields(paths)`                                                                                                                                             | of the fields with a limit that a `PATCH` body changes with `$inc` / `$dec` / `$mul`, those the caller may read; the others → 400 `FIELD_OP_UNREADABLE` (the refusal would tell the stored number). Default `hasField`; override when `hasField` answers by the right to write                                                                   |
| `keptOnReplace(action)`                                                                                                                                             | fields a `PUT` keeps when the body lacks them                                                                                                                                                                                                                                                                                                    |
| `guardWrite(ctx)`, `guardRemove(ctx)`                                                                                                                               | in the transaction, before the write                                                                                                                                                                                                                                                                                                             |
| `checkWrite(ctx)`, `usesCheckWrite()`                                                                                                                               | in the transaction, after the write (not for deletes)                                                                                                                                                                                                                                                                                            |
| `actionRowScope`, `actionFieldVisible`, `queryTargetScope`                                                                                                          | [actions.md](actions.md), [query-targets.md](query-targets.md)                                                                                                                                                                                                                                                                                   |
| `applyMetaOverlay`, `buildCrud`, `buildActions`, `allowedActions`, `authorizeForm`, `metaHttpCaching`, `getSerializeOptions`, `metaTranslation`, `nestedAggregates` | [`/meta`](#meta-endpoint-shape)                                                                                                                                                                                                                                                                                                                  |
| `offlineOwner()`                                                                                                                                                    | id of the user (with the tenant) an answer is for, sent as a hash: the [store of the client](db-client.md#offline) empties itself when somebody else answers. On all controllers or none                                                                                                                                                         |

`this.table` (on a read-only controller too), `this.readable`, `this.logger`, `this.withTransaction(fn, opts?)`. Calls to `this.table` run no hook. The controller is one object for all requests: keep per-request data with `key()` / `current()` from `moost`, not in fields.

**Hooks for all tables: a base class of your own needs `@Inherit()`** (from `moost`), on every class between `AsDbController` and the table controllers. Without it the app stops at the start (`Cannot read properties of undefined (reading 'getLogger')`), or, when the subclass has a constructor, all its routes are 404:

```ts
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

@Inherit()
export class PolicyController<T extends TAtscriptAnnotatedType> extends AsDbController<T> {
  protected async prepareRequest(ctx: TDbRequestContext) {
    if (!(await currentUser())) throw new HttpError(401, "Please sign in");
  }
}

@TableController(Order) // includes @Inherit()
export class OrdersController extends PolicyController<typeof Order> {}
```

**An own route (`@Get("stats")`) runs none of the hooks**:

```ts
await this.parseRequest("query"); // runs prepareRequest({ endpoint: "query" })
const mine = await this.transformFilter({}); // your row rules
return this.table.count({ filter: { $and: [mine, { status: "new" }] } });
```

A `@UseValidationErrorTransform()` is needed on plain controllers that write to tables, else refused writes are a 500.

### Limit rows (tenant, owner) — three hooks, always all of them

```ts
protected override transformFilter(filter: FilterExpr): FilterExpr { // GET, DELETE, actions
  return { $and: [filter, { storeId: storeId() }] };
}
protected override onWrite(_action: TDbWriteAction, data: object | object[]) { // handle lists too!
  const stamp = (row: object) => ({ ...row, storeId: storeId() });
  return Array.isArray(data) ? data.map(stamp) : stamp(data);
}
protected override async guardWrite(ctx: TDbWriteGuardContext<Order>) { // PATCH and PUT
  if (ctx.action.startsWith("insert")) return;
  if ((await ctx.currentAll()).some((row) => row?.storeId !== storeId())) throw notFoundError();
}
```

- **`transformFilter` does not see `PATCH` / `PUT`.** With `onWrite` alone a `PATCH` moves a foreign row into the caller's store.
- **The rules hold only for their own controller.** A second controller or a view over the table needs them too. Rows loaded by `$with` (also `/orders/query?$with=customer($with=orders)`): add the filter to every entry of `controls.$with`, recursively, in `validateControls`, or hide the relation (`hasField("customer.orders")` = `false`). Wrap the client's filter object, do not copy it: `entry.filter = { $and: [mine, entry.filter] }`.
- Ids of related rows in a body are not limited; a taken unique value of a hidden row is a 409.
- Tenant in the path (`["stores/:storeId/orders", Ctrl]`): `useRouteParams()` from `@wooksjs/event-core`; a missing tenant must refuse, never mean "all".

### Hide fields — two methods, always both

`hasField(path)` stops filters, sorts, totals; `transformProjection(select)` takes the values out of rows.

- `hasField` gets full paths (`customer.phone`). Hiding `address.zip` → refuse `address` as well, else `$select=address` returns it.
- `transformProjection` gets `undefined`, a list, or `{ field: 0 }`. Return a list or `{ cost: 0 }`. **An empty list reads every field.** Keys are added again.
- A unique hidden field no longer names a row; indexes that read a hidden field count as missing; a derived / computed field follows its sources; a joined view column does not.
- `$inc` / `$dec` / `$mul` in a `PATCH` body on a hidden or `@db.writeOnly` field WITH a limit → 400 `FIELD_OP_UNREADABLE`.
- Neither changes `/meta` (→ `applyMetaOverlay`) nor stops a write (→ delete the key in `onWrite`, plus `keptOnReplace`).
- Nobody may read it at all → `@db.writeOnly`.

### Write hooks

| Step                    | Sees                                                                                                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onWrite(action, data)` | the unchecked body: `insert` / `update` / `replace` an object, `insertMany` / `updateMany` / `replaceMany` a list. Return the same form. **`undefined` is a 500: throw `HttpError` to refuse.** Calls to other services belong here |
| `guardWrite(ctx)`       | `ctx.rows` (checked, may be changed), `ctx.current(i)`, `ctx.currentAll()` (stored rows or `null`), `ctx.expectedVersions[i]`, `ctx.action`                                                                                         |
| `checkWrite(ctx)`       | the stored result: `ctx.filters` (one per written row, empty if none matched), `ctx.count(filter)`, `ctx.transactional`. Place for rules across fields and for a log                                                                |

- A throw undoes everything, also what the hook wrote; not on MongoDB without a replica set and memory (check in `guardWrite` there).
- When no row matched or the version was old, what `guardWrite` wrote to other tables STAYS: write logs in `checkWrite`.
- In the transaction: no external calls (SQLite blocks all writers), do not swallow database errors, on MongoDB the function may run twice.
- Rule across fields: count broken rows in `checkWrite`, throw `new ValidatorError([{ path, message }])` (`@atscript/typescript/utils`). Not in `onWrite`: a `PATCH` has only changed fields.
- Row cap ("at most 20 items"): in `guardWrite` first lock the parent, `await orders.findById(id, { lock: "update" })`, as the FIRST read, then count. Counting alone races. MongoDB has no locks: write to the parent instead.
- Unique under your own spelling: fill a `@db.index.unique` field in `guardWrite`.
- Soft delete: override `remove()` (call `this.parseRequest("remove")`, `updateMany(await this.transformOne({ id: Number(id) }), { deletedAt: Date.now() })`, 404 if none), switch off `removeComposite`, hide marked rows in `transformFilter` and `guardWrite`.
- The hooks of a related table's controller do not run for related rows in a body. Direct `table.insertOne()` runs no hook: pass `{ guard, check }` ([crud.md](crud.md#write-guards-guard)).

### Limit the size

```ts
protected override validateControls(controls: Record<string, unknown>, type: TDbControlsType) {
  if (type === "query") controls.$limit ??= 200; // totals too
  if (Number(controls.$limit) > 200 || Number(controls.$size) > 200) return "At most 200 rows per request";
  return super.validateControls(controls, type); // entries of controls.$with have a $limit of their own
}
```

### `resolveRowIds` {#resolverowids--stale--alias-ids}

One id back per id, same order (else 500). An id that names a row, or an unknown one, comes back unchanged; never throw for it; look only inside `ctx.overlay`. `ctx.purpose`: `one`, `remove`, `available`, `action`. Not for `POST` / `PATCH` / `PUT`.

## Optimistic concurrency over HTTP {#optimistic-concurrency-over-http}

With `@db.column.version` ([versioning.md](versioning.md)):

| Body of `PATCH` / `PUT` | Answer                                                                     |
| ----------------------- | -------------------------------------------------------------------------- |
| current version         | saved, version + 1                                                         |
| old version             | 409 `VERSION_MISMATCH`, `currentVersion`, `kind: "version_mismatch"`       |
| version, row missing    | 404                                                                        |
| no version              | saved WITHOUT a check. To insist, refuse such bodies in `onWrite`          |
| `{ id, version }` only  | version + 1: do not save unchanged forms                                   |
| list                    | old rows are skipped silently: compare `matchedCount` with the number sent |

`DELETE` checks no version. Own endpoint: `throw versionMismatchError(currentVersion)` / `notFoundError()`, only for rows the caller may see.

## Relational predicates over HTTP {#relational-predicates-over-http}

`customer=$some(…)` / `$none(…)` needs `@db.rel.filterable`; relation and fields visible and filterable in the related table; at most 3 levels and 8 predicates. They look at ALL related rows unless `transformRelationFilter(path, filter)` limits them (`path.split(".").at(-1) === "orders" ? { $and: [mine, filter] } : filter`). Filters of your own code are neither limited nor need the annotation.

## Errors {#errors}

Body: `{ statusCode, message, code?, params?, errors?: [{ path, message, code?, params? }], error }`. **Decide by `statusCode` and `code`**, never by `message` or `error`.

| Status        | Codes                                                                                                                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400           | validation (codes on the entries), `INVALID_QUERY`, `UNKNOWN_FIELD`, `FIELD_…`, `FK_VIOLATION`, `NOT_SUPPORTED`, most `DbError`s                                                                                                                           |
| 403 / 404     | `ACTION_FORBIDDEN` / `NOT_FOUND` (hidden row = missing row)                                                                                                                                                                                                |
| 409           | `CONFLICT` (entry `UNIQUE` or `FK_RESTRICT`), `RULE_VIOLATION` (trigger / CHECK; neutral text, the database's only in the log; own text: `defineErrorInterceptor` at the controller), `VERSION_MISMATCH`, `CAS_…`, `ActionDisabledError`, `TARGET_CHANGED` |
| 429, 502, 504 | `STORE_THROTTLED`, `STORE_FAILED`, `STORE_TIMEOUT`                                                                                                                                                                                                         |
| 500           | `ENC_…`, `SCHEMA_MISMATCH`, `ISOLATION_MISMATCH`, `ACTION_TABLE_NOT_BOUND`: cause only in the log                                                                                                                                                          |
| 501           | `LOCK_NOT_SUPPORTED`, `ISOLATION_NOT_SUPPORTED`, `BUCKET_TZ_UNAVAILABLE`, `$vector` without `computeEmbedding`                                                                                                                                             |
| 503           | try again: `DEADLOCK`, `LOCK_TIMEOUT`, `SERIALIZATION_FAILURE`, `TX_WAIT_TIMEOUT`, `SPACE_CLOSED`                                                                                                                                                          |

To refuse: `new HttpError(403, "…")` (`@moostjs/event-http`), or from `@atscript/moost-db` `badRequest(path, message, code, { params })`, `unknownFieldError(path)`, `unknownRelationError(name, visible)`, `notFoundError()`, `versionMismatchError(v)`, `errorEnvelope(status, message, entries, code)`, `dbErrorToHttp(dbError)`. Outside a controller (an agent tool, a log): `error instanceof DbError ? dbErrorToHttp(error) : validatorErrorToHttp(error)`, `undefined` for any other error. Both only map, they log nothing: log a 5xx yourself (`useLogger("db").error(inspect(error))`); the original error is the `cause` of the returned one, never sent to the client. `@UseValidationErrorTransform()` answers and logs. All codes: https://db.atscript.dev/http/errors

## `/meta` {#meta-endpoint-shape}

`type` (model with labels and rules → `deserializeAnnotatedType()` from `@atscript/typescript/utils`), `fields[path]` (`sortable`, `filterable` exact; `filterOps`, `groupable`, `bucketable`, `numeric`, `indexed`, `geo`, `readOnly` + `derived` / `computed` / `hostComputed`, `writeOnly`, `encrypted`), `primaryKeys`, `preferredId`, `versionColumn?`, `relations` (`name`, `direction`, `isArray`, `filterable?`), `crud` (operation → accepted settings; missing = not allowed; `insert: ["onConflict"]` when rows can be skipped), `actions`, `searchable`, `vectorSearchable`, `geoSearchable?`, `searchIndexes`, `nullsPlacement?`, `aggregateFns?`, `bucketUnits?`, `aggregateExpressions?`, … A missing key = not supported, except `aggregateSearch`: it is there, `false`, only when `$search` and totals do not work in one request.

- `offline`: `"seen"` / `"all"` = `@db.http.offline`; with `"all"` also `fields[path].searchable`.
- **`/meta` protects nothing**: refuse the request first, then remove the button.
- `applyMetaOverlay(meta)` per user: return a COPY, never change `meta`; remove a hidden field from `fields` and from `type`; an action removed here is also gone from `$actions`. Return the same object for the same rights, passed through `stableMeta()`, else there is no `ETag`.
- `buildCrud()` / `buildActions()` for everybody, run once. `allowedActions(names)` answers `$actions` without the whole overlay.
- Caching: `Cache-Control: private, no-cache`, `Vary: Authorization, Cookie`, `ETag` per result. Another header that tells who the caller is → `metaHttpCaching()` `{ vary: [...] }`. Never cache `/meta` by URL alone. No `ETag` with an overridden `meta()` or `getSerializeOptions()`.
- `getSerializeOptions()`: compose from `metaSerializeOptions()` and keep its `db.*` keys, the client checks writes with them.
- Guards that refuse unknown methods: let `getDbEndpoint(controller, method)` ones pass (`prepareRequest` decides). `DB_CRUD_HANDLERS`, `QUERY_CONTROLS`, `PAGES_CONTROLS`, `ONE_CONTROLS` for permission layers.

**Path of a model in references** (forms look up a foreign key there): the path under which this app serves it. Several controllers for one model: mark one with `{ canonical: true }`, else no path is sent and the start warns. Paths with parameters are never sent.

## Value-help controllers {#value-help-controllers}

For lists that are in no table (a table → an ordinary controller).

```ts
@Inherit() // from moost: on EVERY subclass, else no routes, all 404
@Controller("countries")
export class CountriesController extends AsJsonValueHelpController<typeof Country> {
  constructor(app: Moost) {
    super(Country, rows, app, "countries");
  } // 5th: { canonical: true }
}
```

- Field side: `@ui.valueHelp Country, 'code'`, or a foreign key to a table.
- `/query` (all rows without `$limit`), `/pages`, `/one`, `/meta`; filters, `$sort`, `$select`, `$search` on top-level fields; no totals, `$snippet`, writes, actions. `@ui.dict.filterable` / `.sortable` are only hints; `@ui.dict.searchable` limits `$search`.
- **Rows are sent as they are, undeclared properties too.**
- `transformFilter` (also for `/one`), `transformProjection`, `hasField`, `prepareRequest`, `applyMetaOverlay` work as on tables.
- Own source: extend `AsValueHelpController<typeof Partner, Row>` (`super(Partner, "partners", app)`), write `query({ filter, controls })` → `{ data, count }` (apply all of it, or refuse) and `getOne(id)` → row or `null`.

Docs: https://db.atscript.dev/http/customization , https://db.atscript.dev/http/permissions , https://db.atscript.dev/http/write-hooks

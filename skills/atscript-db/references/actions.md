# Actions

`@atscript/moost-db` declarative actions surfaced via `/meta`. Three levels: `'row'` (per-row button), `'rows'` (batch over selection), `'table'` (header / scope).

Use for: row-level button (Block/Approve/Archive), batch toolbar (Lock Selected, Bulk Export), table-scope (Refresh, Import CSV), nav entry (Edit/View — no server call), UI event (open modal — no server call). Not for: CRUD ops (use built-in), CRUD-with-side-effects (use `transformFilter` / `onWrite` — see `moost-db.md`).

`actions[]` and `crud` (CRUD permissions) are siblings on `/meta`; both subject to per-request `applyMetaOverlay()`.

## Imports

```ts
import {
  // Method decorators
  DbAction,
  DbActionDefault,
  DbActionID,
  DbActionIDs,
  DbActionRow,
  DbActionRows,
  InputForm,
  // Class decorators
  DbActions,
  DbTableActions,
  DbRowActions,
  DbRowsActions,
  // Composables (gate-cached identifiers / rows / form input)
  useDbActionId,
  useDbActionIds,
  useDbActionRow,
  useDbActionRows,
  useDbActionInput,
  // Helpers
  perRow,
  // Errors
  ActionDisabledError,
  // Typed metadata accessor (see § getAtscriptDbMate())
  getAtscriptDbMate,
} from "@atscript/moost-db";

import type {
  TDbActionInfo,
  TDbActionLevel,
  TDbActionIntent,
  TDbActionProcessor,
  TDbActionsEntry,
  DbActionOpts,
  TDbActionDisabledVerdict, // boolean | string — one `disabled` verdict (0.1.141)
  TDbActionInputFormMeta,
  TDbActionMeta,
  TDbActionParamKind,
  TDbClassActionMeta,
  AtscriptDbMate,
  AtscriptDbMeta,
  AtscriptDbParamsMeta,
  ActionDisabledErrorBody,
} from "@atscript/moost-db";
```

Peer deps: `@wooksjs/http-body` (identifier body parse), `@wooksjs/event-core` (slots + gate interceptor), `moost` + `@moostjs/event-http`.

## Decorators

| Decorator                | Target | Effect                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@DbAction(name, opts?)` | method | Backend action. Pair with `@Post(...)`. Registers an interceptor on every `'row'`/`'rows'` action (gate when `disabled`, else id/row loader + [row-scope check](#row-scoping-01143), 0.1.143); on an `AsReadableController` subclass also on `'table'` actions — each first runs [`prepareRequest`](#preparerequest-on-actions-01143). Throws on a value-help controller. |
| `@DbActionDefault()`     | method | Sugar for `opts.default = true`. Order-independent.                                                                                                                                                                                                                                                                                                                       |
| `@DbActionID()`          | param  | Single identifier object from JSON body. Infers `level: 'row'`.                                                                                                                                                                                                                                                                                                           |
| `@DbActionIDs()`         | param  | Identifier-object array from body. Infers `level: 'rows'`.                                                                                                                                                                                                                                                                                                                |
| `@DbActionRow()`         | param  | Injects gate-loaded row (no double-fetch). Infers `level: 'row'`.                                                                                                                                                                                                                                                                                                         |
| `@DbActionRows()`        | param  | Injects gate-loaded rows (survivors only in `'skip'` mode). Infers `level: 'rows'`.                                                                                                                                                                                                                                                                                       |
| `@InputForm(FormType?)`  | param  | Injects `body.input` **validated** against the form; form inferred from the param's type when arg omitted. Does NOT affect level. One per action.                                                                                                                                                                                                                         |
| `@DbActions(dict)`       | class  | Generic dict; each entry must include `level`.                                                                                                                                                                                                                                                                                                                            |
| `@DbTableActions(dict)`  | class  | Sugar — pins `level: 'table'`.                                                                                                                                                                                                                                                                                                                                            |
| `@DbRowActions(dict)`    | class  | Sugar — pins `level: 'row'`.                                                                                                                                                                                                                                                                                                                                              |
| `@DbRowsActions(dict)`   | class  | Sugar — pins `level: 'rows'`.                                                                                                                                                                                                                                                                                                                                             |

## Level inference (method decorators)

| Param decorators                                           | Level       |
| ---------------------------------------------------------- | ----------- |
| `@DbActionID()` or `@DbActionRow()` (no rows-cardinality)  | `row`       |
| `@DbActionIDs()` or `@DbActionRows()` (no row-cardinality) | `rows`      |
| neither                                                    | `table`     |
| mixing row + rows cardinality                              | warn + drop |
| any `@DbAction*` + `@Body()`                               | warn + drop |

## Body envelope — `{ ids?, input? }`

Every action POST body is a JSON object envelope. `ids` carries the identifier(s); `input` carries `@InputForm` payload. Both fields optional.

```json
// row              { "ids": { "id": "abc" } }
// rows             { "ids": [{ "id": "a" }, { "id": "b" }] }
// table (no form)  {}                              ← or no body at all
// row + form       { "ids": { "id": "abc" }, "input": { "note": "looks good" } }
// table + form     { "input": { "message": "hi" } }
```

Array or scalar root → HTTP 400 `ValidatorError` (envelope is strict; this is the breaking change vs the pre-`InputForm` shape that placed identifiers at the root).

Since 0.1.147 a third field `query` (never with `ids`) targets every row matching a query on `'rows'` actions declaring `queryTarget` → [query-targets.md](query-targets.md). Actions listed on a view via `@DbActionsFrom` → [view-actions.md](view-actions.md).

### Identifier shape (`ids` field)

`ids` is **always an object** (single) or **array of objects** (multi) — never a scalar. Each object's field set must EXACTLY match one **legitimate identification** on the table:

- the **primary key** (`primaryKeys`), or
- any declared `@db.index.unique` group (single-field or compound).
- …minus unique groups over a field the controller's `hasField` hides (since 0.1.134): such a group is not an identification and is not listed in the 400 message. PK / `preferredId` always count. Not applied to an `opts.table`-bound action table.

The validator is **strict** — unknown fields are rejected with HTTP 400. Precedence: PK first, then unique-index groups in declaration order. The same `@DbActionIDs()` array MAY mix shapes per-element (one element by PK, another by `email`, etc.).

```json
{ "ids": { "id": "abc123" } }                                  // row, single-field PK
{ "ids": { "tenantId": "acme", "userId": "u1" } }              // row, composite PK
{ "ids": { "email": "jane@example.com" } }                     // row, unique-index addressing
{ "ids": [{ "id": "a" }, { "id": "b" }] }                      // rows, single-field PK
{ "ids": [{ "id": 1 }, { "email": "x@y" }] }                   // rows, mixed identifier shapes
```

Even single-field PK tables MUST send `{ "ids": { "id": "abc" } }`, never bare `"abc"`. `Content-Type: application/json` only.

Identifier VALUES must be scalars (0.1.143): `{ "id": { "$ne": null } }` → 400 whatever the field type. A `'rows'` `ids` array longer than `maxIds` (default 1000) → 400 `Too many identifiers: N (at most M per request)` before any row is loaded. Ids resolve PK-first ([crud.md § Id resolution](crud.md#id-resolution--one-row-primary-key-first-01143)).

Field names are **logical** (the `.as` prop names) — never physical column names from `@db.column "..."`. The matcher always operates in logical-name space.

### Input shape (`input` field)

Validated server-side against the action's form before the handler fires (see § InputForm). Meaningful iff the action declares `@InputForm(...)`. Empty `{}` body is fine; absent `input` is validated as `{}` — all-optional forms pass, required fields produce a structured 400.

## Preferred row identifier

The interface-level annotation `@db.table.preferredId.uniqueIndex(name?: string)` picks a unique-index group as the row's display/addressing identifier. When omitted, `preferredId` defaults to `primaryKeys`.

```atscript
@db.table 'users'
@db.table.preferredId.uniqueIndex 'by_slug'
interface User {
    @meta.id
    @db.default.uuid
    id: string
    @db.index.unique 'by_slug'
    slug: string
    name: string
}
```

The wire ships `meta.preferredId: string[]`, always populated, always logical names. The UI uses these fields to:

- Build `'navigate'` URLs (`$1` substitution, see § Processor).
- Pick the identifier object to send to backend actions (e.g. `{ slug: 'alpha' }` instead of `{ id: '...' }`).
- Key reactive list views (no risk of "PK was stripped from `$select`").

The table API exposes the same fields via `readable.preferredId: readonly string[]` alongside `readable.primaryKeys`.

### Read-response baseline

Every row-returning read endpoint (`GET /query`, `/pages`, `/one`, `/one/:id`, including `$search` and vector-search paths) silently widens the projection so each row carries the `preferredId` fields, regardless of `$select`. See [moost-db.md § Read-response baseline](moost-db.md#read-response-baseline) for the full contract.

## Processor

| `processor`  | `value` at definition                                   | `value` in `/meta`                   | UI dispatch                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'backend'`  | required (class) / N/A (method, auto from `@Post` path) | bound POST path / dict path verbatim | UI POSTs envelope `{ ids?, input? }` as JSON body (omits body for table-level + no form)                                                                                                          |
| `'navigate'` | required, non-empty (class only)                        | dict value verbatim                  | UI routes to `value`; `$1` → row's `preferredId` field values (URL-encoded; compound joined `/` in `preferredId` declaration order; missing fields → empty segments, never literal `"undefined"`) |
| `'custom'`   | **forbidden** (class only)                              | dict key (auto-filled)               | UI dispatches event named `value`                                                                                                                                                                 |

`'navigate'`/`'backend'` empty/missing `value` → drop. `'custom'` with `value` → drop.

## DbActionOpts

`@DbAction<TRow, const R>(name, opts)` — annotate `<TRow>` at the call site with the annotated type (`typeof Order`; the instance type `Order` narrows rows to nothing) (TS decorators can't infer it from the enclosing class). `R` is the literal `requiredFields` tuple (inferred via `const R`).

| Opt              | Type                                                                | Semantics                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `label`          | `string`                                                            | Required (or `@Label('...')`; `opts.label` wins).                                                                                                                                                                                                                                                                                   |
| `icon`           | `string`                                                            | UI icon name.                                                                                                                                                                                                                                                                                                                       |
| `intent`         | `'positive' \| 'negative' \| 'warning' \| 'primary' \| 'secondary'` | Color/prominence.                                                                                                                                                                                                                                                                                                                   |
| `description`    | `string`                                                            | Tooltip.                                                                                                                                                                                                                                                                                                                            |
| `order`          | `number`                                                            | Display order.                                                                                                                                                                                                                                                                                                                      |
| `default`        | `boolean`                                                           | One per `(controller × level)`; later demoted with warn.                                                                                                                                                                                                                                                                            |
| `promptText`     | `string \| [string, string]`                                        | Tuple = `[singular, plural]`. UI substitutes `$1` (preferred-id values), `$N` (count).                                                                                                                                                                                                                                              |
| `shortcut`       | `string`                                                            | Single char. UI binds modifier.                                                                                                                                                                                                                                                                                                     |
| `requiredFields` | `readonly FlatKey<TRow>[]` (literal tuple)                          | **Required when `disabled` is set.** Dot-paths the predicate reads. Server-internal — never on the wire. Type-narrows `disabled`'s row arg AND drives projection widening (`@DbActionRow*` fetch + `$actions` augmentation read). Listing a relation field is a TS error.                                                           |
| `disabled`       | `(rows: Pick<FlatOf<TRow>, R[number]>[]) => (boolean \| string)[]`  | **Sync batch gate.** Row arg is narrowed to `requiredFields` only; reading another field is a TS error. One verdict per input row, parallel by index: truthy = disabled, non-empty string = disabled + reason (§ Disabled reasons). Length mismatch → HTTP 500. `Promise` not permitted. Without `requiredFields` → action dropped. |
| `onDisabledRows` | `'reject' \| 'skip'`                                                | `'rows'`-level only. Default `'reject'`.                                                                                                                                                                                                                                                                                            |
| `maxIds`         | `number`                                                            | `'rows'`-level only (0.1.143). Max identifiers per request, default `1000`; above → 400. Server-internal.                                                                                                                                                                                                                           |
| `table`          | `AtscriptDbTable<TRow>`                                             | Required on plain controllers when `disabled`, `@DbActionID*`, or `@DbActionRow*` present. Ignored on `AsDbReadableController` subclasses.                                                                                                                                                                                          |

`FlatKey<TRow> = keyof FlatOf<TRow> & string` (dot-paths over scalars; relations excluded). When `TRow = unknown` (no `<TRow>` generic), all string keys allowed; `disabled` row arg falls back to `any[]` and `requiredFields` is loosely `string[]` — runtime still drops `disabled` without `requiredFields`.

### `perRow()` helper

Lift a per-row predicate into batch shape; polarity preserved (`true` = disabled; a string = disabled with that reason).

```ts
import { perRow } from "@atscript/moost-db";

@DbAction<typeof Order, ["status"]>("archive", {
  requiredFields: ["status"],
  disabled: perRow((o) => o.status === "archived"),
})
```

## Examples

### Method-decorator (single ID + auth)

```ts
@TableController(usersTable)
export class UsersController extends AsDbController<typeof User> {
  @Post("actions/block")
  @Authenticate(adminGuard)
  @DbAction("block", { label: "Block", icon: "i-as-block", intent: "negative" })
  async blockUser(@DbActionID() id: { id: string }) {
    await this.table.updateOne({ id: id.id, blocked: true });
    return { message: `User ${id.id} blocked` };
  }
}
```

### Method-decorator (gated, batch disabled, with row injection)

```ts
@TableController(ordersTable)
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/ship")
  @DbAction<typeof Order, ["status"]>("ship", {
    label: "Ship",
    intent: "primary",
    requiredFields: ["status"], // REQUIRED with `disabled`; narrows row arg
    disabled: (orders) => orders.map((o) => o.status !== "processing"),
  })
  async ship(@DbActionID() id: { id: string }, @DbActionRow() order: Order) {
    // gate already vetted; `order` is gate-loaded (no second fetch).
    // `order` is projected to identifier-shape ∪ preferredId ∪ requiredFields.
    // To access `orderNumber`, add it to requiredFields.
    await this.table.updateOne({ id: id.id, status: "shipped" });
    return { message: `Shipped order ${id.id}` };
  }
}
```

### Slug-keyed action (unique-index addressing)

```ts
@TableController(usersTable)
@Provide(usersTable)
export class UsersController extends AsDbController<typeof User> {
  @Post("actions/promote")
  @DbAction("promote", { label: "Promote" })
  async promote(@DbActionID() id: { slug: string }) {
    await this.table.updateOne({ slug: id.slug, role: "admin" });
    return { message: `Promoted ${id.slug}` };
  }
}
// Client POSTs `{ "ids": { "slug": "alpha" } }` — slug is a `@db.index.unique` field.
// Same controller can also accept `{ "ids": { "id": "<uuid>" } }` (PK precedence) on
// the same endpoint; both shapes are legitimate identifications.
```

### Plain controller (must pass `opts.table`)

```ts
@Controller()
export class AdminController {
  @Post("orders/ship")
  @DbAction<typeof Order, ["status"]>("ship", {
    label: "Ship",
    table: ordersTable, // REQUIRED — no AsDbReadableController extends
    requiredFields: ["status"],
    disabled: (orders) => orders.map((o) => o.status !== "processing"),
  })
  async ship(@DbActionID() id: { id: string }, @DbActionRow() order: Order) {
    /* ... */
  }
}
```

### Class-level dict

```ts
@TableController(usersTable)
@DbRowActions({
  edit: { label: "Edit", processor: "navigate", value: "/users/$1/edit" },
  view: { label: "View", processor: "navigate", value: "/users/$1" },
  block: { label: "Block", processor: "backend", value: "/admin/users/block" }, // backend escape hatch
})
@DbTableActions({
  refresh: { label: "Refresh", processor: "custom" }, // value auto-filled with "refresh"
  importCsv: { label: "Import CSV", processor: "custom" },
})
export class UsersController extends AsDbController<typeof User> {}
```

For `'navigate'` actions, `$1` is substituted with the row's `preferredId` field values — see § Processor.

#### Class-level input form (since 0.1.136)

Entries accept `inputForm?: TAtscriptAnnotatedType | { name: string; url: string }` so a listing controller can advertise a form for an action whose handler lives elsewhere:

| `inputForm`         | Result                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------- |
| compiled `.as` type | registered on THIS controller → served by its `/meta/form/:name`; wire `inputForm: Type.name` |
| `{ name, url }`     | wire `inputForm: name` + `formUrl: url`; clients fetch `baseUrl + formUrl`                    |

Any other shape is a type error (and `inputForm` is `never` on `processor: "navigate"`); JS callers that pass one anyway get warn + drop.

```ts
@DbRowActions({
  ship: { label: "Ship", processor: "backend", value: "/api/shipping/actions/ship", inputForm: ShipForm },
  refund: {
    label: "Refund",
    processor: "backend",
    value: "/api/payments/actions/refund",
    inputForm: { name: "RefundForm", url: "/api/payments/meta/form/RefundForm" },
  },
})
```

- The entry only DESCRIBES the form — the target handler must still validate `input` (its own `@InputForm(Type)` param).
- A type here shares the controller's form-name registry with method-level `@InputForm`: same name + different type → warn + drop.
- `url` is a server-absolute path (same convention as `'backend'` `value`). `formUrl` is wire-only — not accepted on `@DbAction` method opts.

## Server-side gate

`disabled` predicate — Moost interceptor at `AFTER_GUARD` priority (auth → gate → handler). Server is authoritative. Wire ships `fn.toString()` for UI mirror.

**Signature:** sync `(rows: Pick<FlatOf<TRow>, R[number]>[]) => (boolean | string)[]`. Runs **once per request**. `Promise` not permitted. Verdict truthiness decides; `false`/`""` = enabled.

| Level    | Gate calls                                    |
| -------- | --------------------------------------------- |
| `'row'`  | `disabled([row])` → reads `verdicts[0]`       |
| `'rows'` | `disabled(survivorRows)` (existing rows only) |

Verdicts MUST be parallel by index. Length mismatch → HTTP 500.

Same predicate runs in three places: gate enforcement on POST, `$actions` augmentation on reads, and UI mirror via wire string.

**Missing rows (`'rows'` level):** unresolved identifiers (no match, or outside the [row overlay](#row-scoping-01143)) fail without invoking `disabled` against `undefined`; their `reasons` entry is `null`. Surviving rows are batched into one call.

**Batch mode (`'rows'`):**

| `onDisabledRows`     | On any failure                                                        | Handler runs with |
| -------------------- | --------------------------------------------------------------------- | ----------------- |
| `'reject'` (default) | throws `ActionDisabledError` listing all failing IDs in request order | n/a               |
| `'skip'`             | filters to passing-only; throws if zero survivors                     | survivors only    |

Cached identifier slot holds the original submitted object references; skip-mode filtering preserves reference equality.

### Disabled reasons (since 0.1.141)

Return a non-empty string instead of `true` → action disabled AND the string is the user-facing reason.

```ts
disabled: perRow((o) => (o.status === "shipped" ? "Order already shipped" : false)),
```

| #   | Rule                                                                                                                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Gate 409: `message` = the reason; body `reason` (shared by every rejected row) + `'rows'` level `reasons: (string \| null)[]` aligned with `ids`. Mixed reasons → generic message + up to 3 distinct reasons appended. |
| 2   | `$actions=true` reads: rows with ≥1 reason get `$disabledReasons: { [action]: reason }`; keys never in `$actions`. In neither → disabled without reason (hide).                                                        |
| 3   | `'skip'` mode drops reasoned rows like `true` ones; skipped rows' reasons are not reported (only a zero-survivor 409 carries them).                                                                                    |
| 4   | Boolean predicates → wire unchanged (no `reason`/`reasons`/`$disabledReasons`).                                                                                                                                        |
| 5   | Reasons ship verbatim to the browser — never embed data the caller can't see.                                                                                                                                          |
| 6   | Code evaluating the `/meta` `disabled` string must test truthiness, not `=== true`.                                                                                                                                    |

**Closure-emission rule:** `disabled` body must reference only the rows arg — outer-scope captures (`this`, imports, `const`s) work server-side but break UI eval (`ReferenceError`).

### `ActionDisabledError` (HTTP 409)

```json
{
  "name": "ActionDisabledError",
  "message": "...",
  "statusCode": 409,
  "action": "ship",
  "id": { "id": "abc" }
}
```

`'rows'` rejection: `ids: [...]` instead of `id` — all failing identifier objects in `'reject'`, all request identifiers in `'skip'`-zero-survivors. Each entry is `Record<string, unknown>` in the shape originally submitted by the client (PK or unique-index form). Optional `reason` / `reasons` — see § Disabled reasons.

Server class: `@atscript/moost-db` (`extends HttpError`). Client class: `@atscript/db-client` (`extends ClientError`, typed `e.action` / `e.id` / `e.ids` / `e.reason` / `e.reasons`). Bridged by JSON body's `name` discriminator — neither package depends on the other.

### Class-level dict gating is UI-only

`@DbActions*` accept `disabled` (with required `requiredFields`) but DO NOT register a server interceptor — the dict's `value` may target another controller. The predicate runs in two places: (1) `$actions=true` augmentation against the controller's own read result; (2) UI mirror via wire `disabled` string. POSTs to the dict's `value` endpoint are NOT blocked here. For server enforcement on the actual handler, also declare `@DbAction(name, { requiredFields, disabled })` on it.

## Row scoping (0.1.143)

Action ids and rows obey the controller's row overlay — `transformOne({})` (defaults to `transformFilter`), the one `GET /one/:id` uses. Since 0.1.145 ANDed with the action's [`actionRowScope`](#actionrowscope--per-action-row-scope-01145). Whether the gate verifies ids depends on what there is to verify — see [the gate table (0.1.148)](#what-the-gate-verifies-01148) below. Applies with or without `disabled`:

| Action                                                   | Id outside the overlay                                                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `'row'` with a row load (`@DbActionRow()` or `disabled`) | Overlay ANDed into the load → the coded 404 `NOT_FOUND` (same as missing, 0.1.173).                                              |
| `'row'`, `@DbActionID()` only                            | With an overlay or a restricting `actionRowScope`: the row is loaded (`id AND overlay AND scope`) before the handler → same 404. |
| `'rows'` (`@DbActionIDs()` / `@DbActionRows()`)          | Fails like a missing id: same position in `ids`, `null` reason; `onDisabledRows` applies (`'reject'` → 409, `'skip'` → dropped). |

| #   | Rule                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Out-of-scope ≡ nonexistent: nothing in status, body, `ids` or `reasons` tells them apart; `disabled` never runs for an out-of-scope row; the handler never runs for one.                                                                                           |
| 2   | Under an overlay an UNGATED `'rows'` action rejects unmatched ids (missing and out-of-scope) by default; `onDisabledRows: 'skip'` drops them. Without an overlay: unchanged (`undefined` gap in `@DbActionRows()`).                                                |
| 3   | The check lives in the interceptor `@DbAction` registers — a `@DbActionID*` param on a route WITHOUT `@DbAction` is not checked.                                                                                                                                   |
| 4   | Overlay = the controller's own table only; an `opts.table` binding on a plain controller has none.                                                                                                                                                                 |
| 5   | A `requiredFields` entry the controller's `hasField` hides (or a `@db.column.derived` field whose source it hides) is never loaded — `disabled` and `@DbActionRow*` see `undefined` (also on `$actions=true` widening), so a hidden column never drives a verdict. |

### What the gate verifies (0.1.148)

The gate asks `actionRowScope` FIRST, with the request's ids, and loads only when the answer restricts .

| Row overlay | `actionRowScope(action)`                   | Gate on `'row'` / ungated `'rows'`                                                                                        |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| none        | not overridden, or `undefined`/`null`/`{}` | NOTHING — a missing id reaches the handler (`@DbActionRow` / `useDbActionRow` 404 when they load; id-only sees the miss). |
| none        | restricted, ids in `preferredId` shape     | ONE query `id AND scope`; miss / out-of-scope = same 404 / failing id.                                                    |
| none        | restricted, ids in a unique-index shape    | Load, then scope on the candidate (hook sees the loaded `preferredId`).                                                   |
| present     | any                                        | Load `id AND overlay`, then scope on the candidate (hook never sees out-of-overlay ids).                                  |

Gate verifies existence only when it has something to verify: row overlay, non-empty action scope, `disabled`, query target. 403 = no grant (`prepareRequest`); out-of-scope ≡ missing. `disabled` gates and `@DbActionRow*` loads fold a restricting scope into their ONE query too. At `purpose: "execute"` without an overlay `ctx.ids` are the REQUEST's ids (may not exist; `loadRows` omits them).

### `resolveRowIds` on action ids (0.1.148)

When the controller overrides `resolveRowIds`, each action id goes through it once per request (`ctx.purpose: "action"`, `ctx.action`, `ctx.level`). Handlers (`@DbActionID(s)`, `useDbActionId(s)`, `@DbActionRow(s)`), `actionRowScope` `ctx.ids` and `target.batches()` get the RESOLVED ids; `ActionDisabledError.ids` / `id` and `summary().skipped` / `failed` echo the ids the CLIENT sent. A literal id repeated in one request (`[T-A, T-A]`) is judged per request id, so it is echoed and counted twice (`matched`, `ids`); only the handler sees it once. Contract and safety rules: [moost-db.md § resolveRowIds](moost-db.md#resolverowids--stale--alias-ids-01148).

### `actionRowScope` — per-action row scope (0.1.145)

`protected actionRowScope(actionName, ctx): FilterExpr | undefined | Promise<…>` on the `AsDbReadableController` / `AsDbController` subclass — the rows that action may run on. Default `undefined` (no restriction, zero cost). Since 0.1.147 `ctx: TDbActionScopeContext` (`import type { TDbActionScopeContext } from "@atscript/moost-db"`) carries the candidates: `purpose` (`"execute"` gate / `"rows"` `$actions` + view delegated verdicts / `"available"` `GET /meta/actions/:id`), `ids` (preferredId-shaped, deduped, non-empty), `loadRows(fields)` (unscoped read of the candidates, memoized). One-arg overrides keep working; `ctx` is optional in the base signature so `super.actionRowScope(name)` compiles (moost-db always passes it). No caller-observable side effects: it runs for EXISTING out-of-scope candidates, never for missing ids — a visible effect is an existence oracle.

```ts
protected override async actionRowScope(action: string, ctx: TDbActionScopeContext) {
  if (action !== "resolve") return undefined;
  const issues = await ctx.loadRows(["ticketKey"]);
  const own = await ticketTable.findMany({ filter: { key: { $in: issues.map((i) => i.ticketKey) }, teamId: team() }, controls: { $select: ["key"] } });
  return { ticketKey: { $in: own.map((t) => t.key) } }; // bounded by the candidates
}
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | ENFORCED by the action gate: rows load under `transformOne({})`, then must match the scope → out-of-scope = the table above (404 / missing-id slot). No `transformOne` override needed.                                                                                                                                                                                                                          |
| 2   | Reflected in `$actions` and `GET /meta/actions/:id` through the SAME rule — never a UI-only hint.                                                                                                                                                                                                                                                                                                                |
| 3   | Called only with ≥1 candidate, at most once per action per evaluation; `ctx.ids` is ONE array per evaluation (memoize with `WeakMap`). Candidates already passed the row overlay — out-of-overlay ids never reach it. On the action route WITHOUT an overlay (ids in `preferredId` shape, not a query target) it is asked BEFORE the load with the REQUEST's ids (may not exist).                                |
| 4   | Bounded: `rows` ≤ the page; `execute` ≤ `maxIds` (or one query-target batch); `available` = 1.                                                                                                                                                                                                                                                                                                                   |
| 5   | Result only restricts; a throw fails the request (never "allow"). `undefined` / `{}` = unrestricted. Equal filters (same object OR structurally equal, 0.1.147) share one query.                                                                                                                                                                                                                                 |
| 6   | ORDER on the action route: `prepareRequest` → overlay (before body) → body ids → `resolveRowIds` → `actionRowScope` (pre-load when no overlay) → row load → `actionRowScope` on candidates otherwise. Don't rely on it running before the body. Every `'rows'` action validates `ids` IN ITS GATE INTERCEPTOR (0.1.147) — same 400, earlier; a `query` key on a non-`queryTarget` action → 400 `TARGET_INVALID`. |
| 7   | Filter / `loadRows` may reference `hasField`-hidden fields; never exposed. Own table only (a plain controller's `opts.table` action is never scoped).                                                                                                                                                                                                                                                            |
| 8   | May scope by RELATED rows with `$some` / `$none` (0.1.147) — e.g. `{ ticket: { $some: { teamId: { $in: currentTeams() }, status: "open" } } }`. Server-side filter: no `@db.rel.filterable`, no `transformRelationFilter`. Prefer it over `ctx.loadRows` when a relation is declared.                                                                                                                            |

## prepareRequest on actions (0.1.143)

Every `@DbAction` handler (`'row'` / `'rows'` / `'table'`, gated or not) runs the controller's `prepareRequest({ endpoint: "action", action: "<name>" })` ONCE, from the action interceptor (`AFTER_GUARD`: after auth guards) and BEFORE id validation (`hasField` / `idSource`), `@DbActionRow*` loads, the `disabled` gate and the row overlay (`transformOne({})`). A throw aborts with that error — even a malformed body answers the hook's error. Permission layers resolve policy there and need NO own action guard. No `prepareRequest` → no await. A plain (non-`AsReadableController`) controller's `'table'` actions get no interceptor.

## `@DbActionRow*` projection narrowing

Handlers using `@DbActionRow()` / `@DbActionRows()` receive rows projected to:

```
identifier-shape fields ∪ preferredId ∪ requiredFields
```

Other table columns are absent (and `requiredFields` hidden by `hasField`, 0.1.143). `requiredFields` is the only knob — there is no auto-deps tracker. Rows outside the row overlay are not loaded ([§ Row scoping](#row-scoping-01143)).

```ts
@DbAction<typeof Order, ["archived", "orderNumber"]>("archive", {
  requiredFields: ["archived", "orderNumber"],
  disabled: (orders) => orders.map((o) => o.archived === true),
})
async archive(@DbActionIDs() ids, @DbActionRows() orders: Order[]) {
  // `orders[i]` contains identifier fields ∪ preferredId ∪ ['archived', 'orderNumber'].
  // To access `customerEmail`, add it to requiredFields.
}
```

### Composables

```ts
const id = await useDbActionId().load(); // single identifier object: Record<string, unknown>
const ids = await useDbActionIds().load(); // identifier-object array: Record<string, unknown>[]
const row = await useDbActionRow().load(); // gate-loaded row
const rows = await useDbActionRows().load(); // gate-loaded rows (survivors in `'skip'` mode)
const input = await useDbActionInput().load(); // body.input — unknown; not validated by default
```

`defineWook`-based, return `{ load() }`. Read inside `INTERCEPTOR`-priority interceptors — gate (`AFTER_GUARD`) has populated them.

In skip-mode, `useDbActionIds().load()` returns the **filtered subset of original objects** (reference-equal to the entries the client posted), and `useDbActionRows().load()` returns the parallel-aligned filtered rows. No `undefined` gaps.

## `@InputForm(FormType?, validatorOpts?)` — structured user input

Marks a param as the action's `input` payload (`body.input`). `FormType` is a compiled `.as` interface class. One per action; for multiple structured inputs, compose a single `.as` interface.

`FormType` may be **omitted** — `@InputForm() input: CommentForm` infers the form from the param's reflected type (`design:paramtypes`). Inference requires the compiled `.as` class as the param annotation through a **value import** (`import type` elides the class → reflection yields `Object`). When the reflected type is unusable, decoration **throws at import time** with a fix hint — never a silently form-less action. The explicit arg sidesteps reflection and always wins over the annotation.

Stamps two param mate keys:

| Key                             | Value                                | Consumer                                                                         |
| ------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| `atscript_db_action_input_form` | `{ type: FormType, name: <string> }` | Discovery — emits `inputForm` on `/meta`; registers form for `/meta/form/:name`. |
| `atscript_type`                 | `FormType`                           | Generic atscript-aware Moost pipe hook.                                          |

**Validation is built in.** The resolver runs `FormType.validator(validatorOpts).validate(input ?? {})` before the handler fires; a mismatch throws `ValidatorError` → structured HTTP 400 via the controllers' own `validationErrorTransform()` (same envelope as strict-`ids` failures). Absent `input` validates as `{}` and the handler always receives an object, never `undefined`. An app-level `validatorPipe()` re-validating the same param is harmless.

Form name on the wire is `FormType.name` (compiled `.as` classes have stable names). Reusing the same `FormType` across multiple actions on the same controller is allowed; clashing names with different type refs → discovery warns and drops the second action.

Co-occurrence rules: orthogonal to level — `@InputForm` alone keeps the action `'table'`-level. Combines freely with `@DbActionID*` / `@DbActionRow*`. Class-level dict entries have no params to decorate — they declare a form via `inputForm` instead (§ Class-level input form) without validating it.

### Example — `@InputForm` on a row action

```atscript
// schema/comment.as
export interface CommentForm {
    note: string

    visibility?: 'public' | 'internal'
}
```

```ts
import { CommentForm } from "./schema/comment.as";

@TableController(ordersTable)
export class OrdersController extends AsDbController<typeof Order> {
  @Post("actions/approve")
  @DbAction("approve", { label: "Approve", intent: "positive" })
  async approve(@DbActionID() id: { id: string }, @InputForm(CommentForm) input: CommentForm) {
    await this.table.updateOne({ id: id.id, status: "approved", note: input.note });
    return { message: `Approved ${id.id}` };
  }
}
```

Wire body: `{ "ids": { "id": "abc" }, "input": { "note": "ok", "visibility": "public" } }`.

`/meta.actions[*]` for this action carries `inputForm: "CommentForm"`. Clients fetch the schema via `GET /orders/meta/form/CommentForm` and render a form.

### `GET /meta/form/:name` — form schema discovery

Per-controller route on every `AsReadableController` subclass. Returns the serialized `TSerializedAnnotatedType` of the named form (same annotation-allowlist policy as `/meta.type`). 404 when the name is unregistered — or when the controller's `authorizeForm(name, actionNames)` returns `false` (0.1.143, identical 404; see [moost-db.md § Hooks](moost-db.md#hooks-override-on-subclass)).

```bash
GET /orders/meta/form/CommentForm
→ <TSerializedAnnotatedType>
```

Discovery is lazy — calling `metaForm` triggers `discoverActions` if `/meta` hasn't been hit yet. Schemas are serialized once and cached per `(controller, name)`.

### `useDbActionInput()` composable

```ts
const input = await useDbActionInput().load(); // body.input — unknown
```

Reads the cached envelope; safe inside any `INTERCEPTOR`-priority interceptor.

## Bound-table resolution (request time)

For `@DbActionID*` identifier validation and gate / `@DbActionRow*` row loading:

1. `opts.table` (any class).
2. `AsDbController` / `AsDbReadableController` subclass — auto from `@TableController` / `@ReadableController`.
3. Duck-type fallback — `controller.readable ?? controller.table` (legacy; identifier-only, NOT enough for gate or row injection).

If none → HTTP 500 (server-misconfig). For controllers with no typed table at all, use `@Body()` and validate manually. Gate / `@DbActionRow*` on plain controller without `opts.table` → discovery drops the action.

## Success response (convention)

Backend handler returns any JSON. Top-level `"message": string` → UI toasts it; otherwise generic per-level toast. No type validation.

```ts
return { message: `User ${id.id} blocked` }; // toast
return { message: `${ids.length} users locked`, locked: ids }; // toast + payload
return { ok: true }; // generic toast
```

## `/meta` wire shape

```ts
type TDbActionLevel = "table" | "row" | "rows";
type TDbActionIntent = "positive" | "negative" | "warning" | "primary" | "secondary";
type TDbActionProcessor = "backend" | "navigate" | "custom";

interface TDbActionInfo {
  name: string;
  label: string;
  level: TDbActionLevel;
  processor: TDbActionProcessor;
  value: string;
  icon?: string;
  intent?: TDbActionIntent;
  description?: string;
  order?: number;
  default?: boolean;
  promptText?: string | [string, string]; // [singular, plural]; UI substitutes $1 (preferred-id values), $N (count)
  shortcut?: string; // single char; UI binds modifier
  disabled?: string; // fn.toString() — UI mirror only; truthy = disabled, string = reason; server-evaluated availability is in row-level $actions / $disabledReasons
  inputForm?: string; // form name (@InputForm param or class-level inputForm); client fetches GET /meta/form/<name>
  formUrl?: string; // class-level inputForm { name, url }; client fetches baseUrl + formUrl instead
}
```

`requiredFields` is **server-internal only** — it never crosses the wire. Predicate field-deps are declared by the dev, drive server-side projection widening, and are surfaced to UIs implicitly via the row-level `$actions` overlay (see § `$actions=true`).

`TMetaResponse.actions: TDbActionInfo[]`. Always present; `[]` when none declared. Discovery is **lazy** — runs on first `GET /meta`; warnings (greppable `[moost-db actions]`) emit then, not at `app.init()`.

`TMetaResponse.preferredId: string[]` is also part of the same envelope — see [moost-db.md § Meta endpoint shape](moost-db.md#meta-endpoint-shape).

## Validation drops (warn + remove from `/meta`)

- `@DbAction` without `@Post(...)` (or with `@Get`/`@Put`/`@Patch`/`@Delete`).
- `@Body()` co-occurring with any `@DbActionID*` / `@DbActionRow*`.
- Mixing row + rows cardinality on same method.
- `@DbActionDefault()` without `@DbAction(name)` (stranded sugar).
- Missing label (no `opts.label`, no `@Label`).
- `'navigate'` / `'backend'` class entry with empty/missing `value`.
- `'custom'` class entry supplying `value`.
- Class-level dict entry missing `level` (use `@DbTableActions`/`@DbRowActions`/`@DbRowsActions` or set `level` explicitly).
- Class-level dict entry missing `label`.
- Two `default: true` at same `(controller × level)` — first wins, second demoted.
- `'table'`-level action with `disabled` (no row scope; gate via auth/arbac).
- Gate / `@DbActionRow*` on plain controller without `opts.table`.
- **`disabled` set without (non-empty) `requiredFields` → drop the action.** Field-deps must be declared explicitly.
- Duplicate action name within a controller — second declaration dropped.
- Two actions with the same `@InputForm` form name but different type refs on the same controller — second declaration dropped.
- Class-level `inputForm` that is neither a compiled type nor `{ name, url }` (JS callers), or on a `'navigate'` entry.

Value-help controllers (`AsValueHelpController` / `AsJsonValueHelpController`) always emit `actions: []`. `@DbAction` / `@DbActions*` on them is NOT a drop but a hard error (0.1.143; ≤ 0.1.142 silently ignored, route ran ungated) — see [moost-db.md § Value-help controllers](moost-db.md#value-help-controllers).

## Class-level `'backend'` row/rows caveat

Dict-supplied `value` MUST point to a `@Post`-bound endpoint accepting the identifier-shaped JSON body — typically a method using `@DbActionID()` / `@DbActionIDs()` on the controller serving that path. Builder does NOT validate; dev-side contract.

## `$actions=true` — server-evaluated row availability

URL control on `/query`, `/pages`, `/one`, `/one/:id` (and `$search` / vector paths). When set, every returned row carries `$actions: string[]` — names of `'row'` and `'rows'`-level actions NOT disabled for that row. Action ordering follows `/meta.actions[]` declaration order.

```
GET /users/query?status=active&$actions=true
→ [{ id, status, $actions: ['edit', 'archive'] }, ...]
```

Pipeline (per request, on `AsDbReadableController`):

1. Discover row/rows-level envelopes (memoized per controller ctor); keep only names `buildActions()` returns (0.1.200 — hiding an action there hides it from EVERY list: `/meta`, `$actions`, `/meta/actions`, delegations; its own route still runs, a view's delegated query target for it → 403).
2. Filter through `allowedActions(names)` (0.1.145; default = the per-request `applyMetaOverlay()` set) — actions stripped by overlay are absent. Skipped when overlay is the default no-op. Then (only when overridden) `actionRowScope(name, ctx)` per surviving action AFTER the read, with the page's rows as candidates (0.1.147).
3. Pre-widen `$select` to union all `requiredFields` (only when caller restricted projection).
4. Run the read.
5. One id-only query per distinct non-empty `actionRowScope` filter (identity, else structural — 0.1.147) (parallel); run each `disabled` once on the full result — narrowed to that action's gate columns (id cols + visible `requiredFields`, 0.1.145; = the gate's verdict), fan verdicts into per-row `$actions` (+ `$disabledReasons` on rows where a verdict was a reason string). Actions without `disabled` are unconditionally included.
6. Strip `requiredFields`-only fields the caller didn't ask for (so the response shape matches the original `$select`).

Notes:

- `'table'`-level actions never appear in `$actions`.
- [`actionRowScope`](#actionrowscope--per-action-row-scope-01145) (0.1.145): a row lists an action only inside its scope; out-of-scope → absent from `$actions` AND `$disabledReasons`. Check = `findMany({ filter: { $and: [{ $or: <page ids> }, scope AND transformOne({})] }, $select: id cols })` per distinct scope OBJECT (the gate's composition), straight on the bound readable — NOT subject to `hasField`, response shape unchanged. Rows matched by `preferredId` (= PK unless re-pointed); no PK → every scoped action withheld (+ warn once per class — only when the class has OWN row actions, 0.1.147).
- One row, no read grant: `GET /meta/actions/:id` → [§ Available actions](#get-metaactionsid--available-actions-for-one-row-01145).
- `$count` / `$groupBy` paths are NOT augmented (no row shape).
- A `disabled` length mismatch on the result-set still throws HTTP 500 — same contract as the gate.
- Caller boolean control: URL (`?$actions=true`/`1`) → server coerces; programmatic (`controls: { $actions: true }`) → boolean.
- Same predicate also runs in two other places — server-side gate enforcement on POST and UI mirror via `disabled` string.

```ts
// Client
const r = await users.query({
  filter: { active: true },
  controls: { $actions: true } as const,
});
r[0].$actions; // typed string[] on ClientResponse<T, Q>
```

## `GET /meta/actions/:id` — available actions for one row (0.1.145)

`$actions` needs a read; this route answers for ONE row the caller may act on but not read. `GET <ctrl>/meta/actions/:id` or `GET <ctrl>/meta/actions?k1=v1&k2=v2` (the `/one/:id` / `/one?…` id forms; no identification match → 400) → `{ actions: string[], disabledReasons?: Record<string, string> }` (`TDbAvailableActions` from `@atscript/db`). Client: `await client.availableActions(id)`.

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | = what calling each `'row'`/`'rows'` action would do: listed by `buildActions()` (0.1.200) and in `allowedActions` (default: the `applyMetaOverlay` set); row inside `transformOne({})` AND its `actionRowScope`; `disabled` passes on exactly the columns its gate loads.                                                                                                                                                    |
| 2   | Unknown id ≡ out-of-scope id → `200 { actions: [] }`, headers included (no existence oracle). A row outside EVERY action's `actionRowScope` is out of scope; an action's `disabled` rule runs only on rows inside THAT action's scope, here and in `$actions` (since 0.1.172; before, an out-of-scope row got `Vary: Accept-Language` under a translator, an unknown id did not). No row data returned; no read grant needed. |
| 3   | `prepareRequest({ endpoint: "availableActions" })` runs first — authorize it there; `transformOne` / `transformFilter` then run in this request like in an action's.                                                                                                                                                                                                                                                          |
| 4   | Id resolves ONCE like `/one/:id` (under `transformOne({})`); scoped actions are then checked on that row like `$actions` rows. Use `$actions` for lists.                                                                                                                                                                                                                                                                      |
| 5   | Per row AND per caller — never cache it like `/meta`; sent with `Cache-Control: private, no-store` (0.1.172; an app-set `Cache-Control` is kept); headers never row-dependent (translator → always `Vary: Accept-Language`).                                                                                                                                                                                                  |

## Client side: `client.action(name, id?, input?)` + `client.getActionForm(name)`

```ts
const users = new Client<typeof User>("/api/users", { navigate: (url) => router.push(url) });

await users.action("block", { id: "abc123" }); // backend, row → POST { ids: { id: "abc123" } }
await users.action("lock", [{ id: "a" }, { id: "b" }]); // rows → POST { ids: [...] }
await users.action("promote", { tenantId: "acme", userId: "u1" }); // composite PK
await users.action("promote", { email: "jane@example.com" }); // unique-index addressing (same endpoint)
await users.action("refresh-cache"); // table, no form → no body
await users.action("edit", { slug: "alpha" }); // navigate → /users/alpha/edit (preferredId-driven $1)

// Form input (third arg)
await users.action("approve", { id: "o1" }, { note: "ok" }); // → POST { ids: ..., input: { note: "ok" } }
await users.action("broadcast", undefined, { msg: "hi" }); // table + form → POST { input: ... }

await users.action<{ message: string }>("block", { id: "abc" }); // typed return shape

// Discovery — fetch the deserialized form schema for an action's @InputForm
const form = await users.getActionForm("approve"); // TAtscriptAnnotatedType | null
// → null when action has no inputForm or the action name is unknown.
// → fetched from baseUrl + formUrl when the action carries formUrl;
// → cached per resolved URL on the client instance.
```

- POST always (hardcoded for `'backend'`). Body is the `{ ids?, input? }` envelope; table-level + no form ⇒ no body sent.
- Single object on `'rows'`-level → **TypeError client-side** (no auto-wrap; pass `[{...}]`).
- Scalars / `null` for `id` → **TypeError client-side** for both row and rows. TS signature also rejects them at compile time when `Client<typeof T>` is used.
- `input` is `unknown` at the type level — caller's responsibility to match `FormType` (no client-side validation).
- Compound preferred-id navigate: each `preferredId` field's value URL-encoded, joined `/` in field-declaration order (NOT object-key insertion order).
- `'rows'` / `'table'` navigate: `value` verbatim (no `$1` substitution).
- `'custom'` → `ActionUnsupportedError` (UI dispatches itself).
- Unknown name → `ActionNotFoundError`.
- HTTP 409 (gate) → `ActionDisabledError extends ClientError` with `e.action` / `e.id` / `e.ids` / `e.reason` / `e.reasons` (`e.message` is the reason when one exists).
- Other non-2xx → `ClientError` (same shape as other endpoints).

See [db-client.md](db-client.md) for the full client surface.

## `getAtscriptDbMate()` — typed metadata accessor

Public API for inspecting metadata written by the action decorators. Returns a `Mate` instance narrowed to every key `@atscript/moost-db` writes — no magic strings, no manual casts.

```ts
import { getAtscriptDbMate } from "@atscript/moost-db";

const mate = getAtscriptDbMate();

// Class- / method-level
const meta = mate.read(ControllerCtor.prototype, "approve");
meta?.atscript_db_action; // TDbActionMeta | undefined  — { name, opts }
meta?.atscript_db_actions; // TDbClassActionMeta[] | undefined  — class-level dict entries
meta?.handlers; // standard moost handlers[]
meta?.label; // standard @Label

// Param-level
meta?.params?.[0]?.atscript_db_action_param; // 'id' | 'ids' | undefined
meta?.params?.[0]?.atscript_db_action_row; // true | undefined
meta?.params?.[0]?.atscript_db_action_rows; // true | undefined
meta?.params?.[0]?.atscript_db_action_input_form; // TDbActionInputFormMeta | undefined
meta?.params?.[0]?.atscript_type; // TAtscriptAnnotatedType | undefined
```

Re-exports the same singleton as `getMoostMate()` from `moost`, just with the workspace-wide `TMoostMetadata` / `TMoostParamsMetadata` augmentation that `@atscript/moost-db` declares. Prefer it over `getMoostMate()` when reading `atscript_db_*` keys — the typed shape removes the need to retype string literals or hand-cast.

Companion type exports for typing your own helpers:

| Export                   | Use for                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `AtscriptDbMate`         | The fully-typed `Mate` shape (return type of `getAtscriptDbMate()`).                                |
| `AtscriptDbMeta`         | Class- and method-level keys (`atscript_db_action`, `atscript_db_actions`, …).                      |
| `AtscriptDbParamsMeta`   | Param-level keys (`atscript_db_action_param`, `atscript_db_action_input_form`, `atscript_type`, …). |
| `TDbActionMeta`          | Method-level `{ name, opts }` payload written by `@DbAction`.                                       |
| `TDbActionInputFormMeta` | Param-level `{ type, name }` payload written by `@InputForm`.                                       |
| `TDbActionParamKind`     | `'id' \| 'ids'` written by `@DbActionID*`.                                                          |
| `TDbClassActionMeta`     | Class-level dict entry written by `@DbActions` and the level-pinned shortcuts.                      |

Typical use cases: writing a custom Moost pipe that consumes `atscript_type` for validation, building tooling that introspects the `actions[]` surface without going through `/meta`, or composing a downstream decorator that needs to read what the action decorators wrote.

## Advanced internals (re-exports)

Low-level slot/cache primitives backing the composables — exported from `@atscript/moost-db` for advanced integrations (custom pipes, alternate body readers): `dbActionBodySlot`, `dbActionInputSlot`, type `DbActionEnvelope` (`actions/index.ts:13-18`). Use the composables (`useDbAction*`) by default; reach for these only when bypassing the standard envelope path.

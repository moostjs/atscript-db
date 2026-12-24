---
outline: deep
---

# Host-Computed Fields

<!--@include: ../_experimental-warning.md-->

A view field can be **host-computed**: `@db.compute.host` declares a field the database has no column for. The host that serves the view fills it after each read — a moost-db controller's [`computeHost`](/http/customization#computehost), a browser client, any runtime serving the model. Because the `.as` model declares the field, every runtime that serves the view knows it has to compute it.

Use it for values the database cannot produce: an owner's display name from another service, an unread counter, a signed link, a label assembled from several columns.

A host field may have any type — a scalar, an object, a `@db.table` interface, an array of one. It is one value: annotations inside its type are inert (no view column, index or relation comes from them), and it is selected whole.

```atscript
@db.view 'ticket_rows'
@db.view.for Ticket
export interface TicketRow extends Ticket {
    @meta.label 'Owner'
    @db.compute.host 'ownerId'
    ownerName?: string

    @meta.label 'Unread'
    @db.compute.host 'id'
    unread?: number.int
}
```

```typescript
import { AsDbReadableController, ReadableController } from "@atscript/moost-db";
import type { TDbComputeHostContext } from "@atscript/moost-db";
import { TicketRow } from "./ticket.as";

@ReadableController(TicketRow)
export class TicketRowsController extends AsDbReadableController<typeof TicketRow> {
  protected async computeHost(rows: Partial<TicketRow>[], ctx: TDbComputeHostContext<TicketRow>) {
    if (ctx.fields.has("ownerName")) {
      const names = await userNames(rows.map((r) => r.ownerId!)); // one lookup per response
      for (const row of rows) row.ownerName = names.get(row.ownerId!);
    }
    if (ctx.fields.has("unread")) {
      const unread = await countUnread(rows.map((r) => r.id!));
      for (const row of rows) row.unread = unread.get(row.id!) ?? 0;
    }
  }
}
```

`GET /ticket-rows/query?$select=title,ownerName` reads `title` and `ownerId`, calls `computeHost`, and answers `title` and `ownerName` — `ownerId` was read only for the hook and is removed again. The controller side is documented at [`computeHost`](/http/customization#computehost).

## Inputs

Each `@db.compute.host` line names one **input**: a field of this view the host reads to compute the value. Repeat the annotation for several inputs; a bare `@db.compute.host` has none.

```atscript
@db.compute.host 'status'
@db.compute.host 'title'
summary?: string        // two inputs

@db.compute.host
badge?: string          // no inputs
```

**List every field whose data the value may reveal.** The inputs drive two guarantees:

- **Selecting the field reads its inputs.** The host gets them even when the client did not select them, and they are removed from the response again unless it did. Of an object input the client gets the parts it selected: `$select=detail.note,card` with `@db.compute.host 'detail'` returns `detail.note` only.
- **The field is served only while every input is visible** to the caller. A permission layer that hides `ownerId` hides `ownerName` too, so the name cannot leak an id the caller may not see. Data the host fetches from elsewhere (another service) is the host's to protect.

## Rules

Checked at compile time:

| Rule  | Check                                                                                                                                                                                                                                                                                                                                                     |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1    | Only on a top-level field of a `@db.view` — not on a table (a table declares only real fields), not inside a nested object                                                                                                                                                                                                                                |
| H2    | The field is optional (`ownerName?: string`) — rows from the database never carry it                                                                                                                                                                                                                                                                      |
| H3–H4 | It has no column, so it takes no column annotation: `@meta.id` and every `@db.*` are refused except what a UI formats a value with — `@db.amount.currency`, `@db.amount.currency.ref`, `@db.unit`, `@db.unit.ref`, `@db.column.precision`. `@meta.*`, `@ui.*` and `@expect.*` are fine                                                                    |
| H5    | Each input is a field path of this view (inherited fields included) with a column: not host-computed, not `@db.ignore`, not a navigation field, not `@db.writeOnly` (its own or its source's), not an object holding a `@db.writeOnly` field (name its readable fields instead), not inside a `@db.json` or `@db.encrypted` object (name the whole field) |
| H6    | No input is listed twice; a bare `@db.compute.host` is not combined with inputs                                                                                                                                                                                                                                                                           |
| H7    | A downstream view cannot read an upstream view's host-computed field, by chain ref or by name — it has no column. Declare it on the downstream view with `@db.compute.host`                                                                                                                                                                               |

A host-computed field is no [`@db.compute`](./computed-columns) operand either. The editor completes the input names with the view's fields.

## Reads

A host-computed field exists only after the read, so it is **selectable and nothing else**:

| Use                                                                | Result                                                                 |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| No `$select`                                                       | Every visible host field is requested                                  |
| `$select` naming it (`["title", "ownerName"]`, `{ ownerName: 1 }`) | Requested; its inputs are read too                                     |
| `$select` excluding it (`{ ownerName: 0 }`)                        | Every other visible host field is requested                            |
| Filter, `$sort`, `$groupBy`, aggregate field, `$having`            | `DbError` `INVALID_QUERY`, entry code `FIELD_HOST_COMPUTED` (HTTP 400) |
| A path below it (`$select: ["ticket.code"]`, a filter on one)      | `DbError` `INVALID_QUERY` — an unknown field (HTTP 400)                |

The database layer never sends a host field to the adapter: a `$select` naming one is planned first — the field removed, its inputs added. It **never fills or strips** the field either. Server code that reads the view with `findMany` gets rows without it (and with the inputs it selected); filling is the host's job.

`readable.hostComputedFields` maps each host field to its inputs (`Map { "ownerName" => ["ownerId"], "unread" => ["id"] }`); a field's metadata (`TDbFieldMeta.hostComputed`) carries `{ inputs }`.

## `/meta`

| Where                           | What                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fields[name]`                  | `{ sortable: false, filterable: false, hostComputed: true, readOnly: true }` — a UI shows the column, never a sort or filter on it, and never sends it                                 |
| `type` — the field's `metadata` | `"db.compute.host": ["ownerId"]` — the input list (`[]` for a bare marker), so any host knows what to read; display annotations (`meta.label`, `db.amount.currency`, …) travel with it |

A `@db.compute` column is served as `"db.compute": true` (the expression stays on the server). A host field whose input is hidden from the caller is left out of `fields` and `type` alike, so the served input list never names a hidden field.

## Computing in another host {#another-host}

The planning step is a pure, browser-safe function, so any host plans a read the way the server does. `planHostSelect(source, $select, visible?)` from `@atscript/db/meta` returns:

| Key          | Meaning                                                                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select`     | The `$select` to send to the backend: no host field, the requested ones' inputs added (`undefined` = all)                                                                                          |
| `requested`  | The host fields to compute: named (or not excluded) and visible with every input                                                                                                                   |
| `inputsOnly` | Paths read only for the host — strip them from the rows after computing. An object input with a selected path below it is not listed: it comes whole, and your host removes the parts not selected |

`source` is `{ hostComputedFields, preferredId, fallbackField? }` — a `Map` of host field → inputs, as `readable.hostComputedFields` gives it or as read from `/meta.type`. `hostComputeInputs(value)` (`@atscript/db/meta` and `@atscript/db`) turns a field's `db.compute.host` metadata value — of a compiled type or a served one — into its input list, the way the server reads it (`[]` for a bare marker). `visible(path)` is the caller's field visibility (default: everything); for an object input it means the whole subtree is visible. Always send `plan.select` to the backend, never the raw `$select`. When only host fields are left to read, the preferred id or the `fallbackField` is read in their place and listed in `inputsOnly`; without either, the function throws `INVALID_QUERY` ("it excludes every field"). An `AsDbReadableController` answers 400 then: a caller who may see only host fields of a view without a primary key.

The neutral hook types are `THostComputeFn<V>` — `(rows: V[], ctx: THostComputeContext<V>) => void | Promise<void>` — and `THostComputeContext<V>`, whose `fields` is the set of host fields to fill. A host adds its own extras to the context (moost-db adds the endpoint, the projection and the controls).

```typescript
import { hostComputeInputs, planHostSelect } from "@atscript/db/meta";
import type { THostComputeFn } from "@atscript/db/meta";

// from /meta.type: the field's "db.compute.host" value
const hostFields = new Map([
  ["ownerName", hostComputeInputs(served.ownerName.metadata["db.compute.host"])],
]);
const fill: THostComputeFn = async (rows, ctx) => {
  if (!ctx.fields.has("ownerName")) return;
  const names = await userNames(rows.map((row) => row.ownerId));
  for (const row of rows) row.ownerName = names.get(row.ownerId);
};

const source = { hostComputedFields: hostFields, preferredId: ["id"] };
const plan = planHostSelect(source, ["title", "ownerName"]);
const rows = await backend.read({ $select: plan.select }); // ["title", "ownerId"]
await fill(rows, { fields: new Set(plan.requested) });
for (const row of rows) for (const path of plan.inputsOnly) delete row[path]; // top-level inputs
```

## DOs and DON'Ts

- **Do** list every input the value is derived from — the visibility guarantee rests on it.
- **Do** batch lookups: the hook gets all rows of one response.
- **Don't** fill a host field in server code that reads the view directly and expect the database to sort or filter by it. A value that must sort, filter or page is a [`@db.compute`](./computed-columns) column or a [first-row join](./#first-row-joins) field.
- **Don't** declare a host field on a table — put it on a view that [`extends`](./#thin-views) the table.

## Limitations

- A few uses of an upstream view's host field are not caught by the compiler: a chain ref into a field nested inside it, and an aggregate, filter, join condition or `@db.view.having` that names it. They fail when the view is first used or at sync, with `"x" has no column — "x" is @db.ignore, host-computed or a navigation relation`.

## See Also

- [`computeHost`](/http/customization#computehost) — the moost-db hook
- [Writable Views](./writable-views) — a view as its table's read model, host fields included
- [Computed Columns](./computed-columns) — values the database evaluates

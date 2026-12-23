# Host-computed view fields — `@db.compute.host`

A view field with NO column; the host serving the view (moost-db `computeHost`, a browser client, any runtime) fills it after each read.

## Quick start

```atscript
@db.view 'ticket_rows'
@db.view.for Ticket
export interface TicketRow extends Ticket {
    @meta.label 'Owner'
    @db.compute.host 'ownerId'       // one line per input
    ownerName?: string

    @db.compute.host 'status'
    @db.compute.host 'title'
    summary?: string

    @db.compute.host                 // bare = no inputs
    badge?: string
}
```

```ts
@ReadableController(TicketRow)
export class TicketRowsController extends AsDbReadableController<typeof TicketRow> {
  protected async computeHost(rows: Partial<TicketRow>[], ctx: TDbComputeHostContext<TicketRow>) {
    if (!ctx.fields.has("ownerName")) return;
    const names = await userNames(rows.map((r) => r.ownerId!)); // batch: one call per response
    for (const r of rows) r.ownerName = names.get(r.ownerId!);
  }
}
```

## Compile rules H1–H7

| #     | Rule                                                                                                                                                                                                                                                                                     |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1    | Top-level field of a `@db.view` only — never a table, never nested.                                                                                                                                                                                                                      |
| H2    | Field optional (`x?: …`).                                                                                                                                                                                                                                                                |
| H3–H4 | No column → no `@meta.id`, no `@db.*` except display keys `@db.amount.currency[.ref]`, `@db.unit[.ref]`, `@db.column.precision`. `@meta.*` / `@ui.*` / `@expect.*` fine.                                                                                                                 |
| H5    | Input = field path of THIS view (inherited incl.) with a column: not host-computed, not `@db.ignore`, not nav, not `@db.writeOnly` (own or source seal), not an object holding a write-only leaf (name readable leaves), not inside `@db.json` / `@db.encrypted` (name the whole field). |
| H6    | No duplicate input; bare marker not mixed with inputs.                                                                                                                                                                                                                                   |
| H7    | A downstream view must not read an upstream view's host field (chain ref or same name) — declare it again with `@db.compute.host`. Not a `@db.compute` operand either.                                                                                                                   |

## Invariants

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Inputs list EVERY field whose data the value may reveal: selecting the field reads them (stripped again unless the client selected them; of an object input it gets the parts it selected); the field is served ONLY while the field and every input are visible (`hasField`) and kept by `transformProjection` (an object input narrowed to some leaves drops it).                                               |
| 2   | Selectable only: filter / `$sort` / `$groupBy` / aggregate field / `$having` / bucket / grouped `$select` → `INVALID_QUERY` / HTTP 400 code `FIELD_HOST_COMPUTED` `{ field, op }`.                                                                                                                                                                                                                                |
| 3   | No `$select` → every visible host field requested; inclusion → the named ones; exclusion → all but excluded (an excluded input is read + stripped).                                                                                                                                                                                                                                                               |
| 4   | Core reads: a `$select` naming a host field is planned (field removed, inputs added); host keys NEVER reach the adapter; the db layer NEVER fills or strips → server code reading the view via `findMany` gets no value.                                                                                                                                                                                          |
| 5   | moost-db: a controller over a view with host fields MUST implement `computeHost(rows, ctx)` — constructor throws `… declares @db.compute.host fields (…) — implement computeHost(rows, ctx) to fill them`.                                                                                                                                                                                                        |
| 6   | `computeHost` runs once per response on `/query`, `/pages`, `/geo`, `/one` + insert read-back, only when a host field is served; AFTER `$actions`, BEFORE `decorateRows`. Not for `$count`, `$groupBy`, nested `$with` rows, a `/one` 404. Fill only `ctx.fields`; other host keys are removed afterwards.                                                                                                        |
| 7   | `ctx` = `{ fields, endpoint, projection, controls }` (`TDbComputeHostContext<V>`); rows + `ctx.fields` typed by the bound view.                                                                                                                                                                                                                                                                                   |
| 8   | `resolveQuery({ select })` runs no hook → a host field there = `Unknown field` 400.                                                                                                                                                                                                                                                                                                                               |
| 9   | `/meta`: `fields[f] = { sortable: false, filterable: false, hostComputed: true }`; `type` prop metadata `"db.compute.host": [inputs]` (`[]` bare); `@db.compute` served as `true`. A hidden input / hidden field → pruned from BOTH `fields` and `type`.                                                                                                                                                          |
| 10  | Metadata: `readable.hostComputedFields` (`Map` field → inputs), `TDbFieldMeta.hostComputed = { inputs }`; host fields are ignored fields (no column, SELECT, hash, sync). Any type (object, `@db.table` interface, array of one) is ONE value on every adapter: annotations inside it are inert (no view column / index / FK), a sub-path (`ticket.code`) → `INVALID_QUERY`; `/meta.type` keeps the nested shape. |
| 11  | `decorateRows` is ONLY for ad-hoc `$`-prefixed keys (never listed / selectable).                                                                                                                                                                                                                                                                                                                                  |
| 12  | Compile gaps (fail at first use / sync: `"x" has no column — "x" is @db.ignore, host-computed or a navigation relation`): chain ref into a field nested in an upstream host field; aggregate / filter / join / having naming one.                                                                                                                                                                                 |

## Another host — `planHostSelect` (browser-safe, `@atscript/db/meta`)

`planHostSelect({ hostComputedFields, preferredId, fallbackField? }, $select, visible?)` → `{ select, requested, inputsOnly }`: send `plan.select` to the backend (NEVER the raw `$select`), compute `requested` on the rows (`THostComputeFn<V>` = `(rows, ctx: THostComputeContext<V>) => void | Promise<void>`, `ctx.fields`), then delete `inputsOnly` paths (an object input with a selected path below it is not among them: it comes whole, delete the parts not selected). `visible(path)` for an object input = whole subtree visible. An input-free host field alone reads `preferredId` (else `fallbackField`), stripped again.

Build `hostComputedFields` from types with `hostComputeInputs(value)` (`@atscript/db/meta` + `@atscript/db`): a field's `db.compute.host` metadata value (compiled `prop.metadata.get(…)` or served `/meta.type` `metadata["db.compute.host"]`) → its input list, the server's reading (`[]` for a bare marker). Don't parse the value by hand.

## Key imports

```ts
import { planHostSelect, hostComputeInputs } from "@atscript/db/meta";
import type {
  THostComputeFn,
  THostComputeContext,
  THostSelectSource,
  THostSelectPlan,
} from "@atscript/db/meta";
import type { TDbComputeHostContext } from "@atscript/moost-db";
```

## References

| Domain         | File                                       | When                                                     |
| -------------- | ------------------------------------------ | -------------------------------------------------------- |
| Writable views | [writable-views.md](writable-views.md)     | Host fields on a table's read model, combined controller |
| Views          | [tables-and-views.md](tables-and-views.md) | `extends` (thin views), joins, computed columns          |
| Controller     | [moost-db.md](moost-db.md)                 | Hook order, `hasField`, `transformProjection`            |
| Error codes    | [i18n.md](i18n.md)                         | `FIELD_HOST_COMPUTED` template                           |

## See also

- https://db.atscript.dev/views/host-computed
- https://db.atscript.dev/http/customization#computehost

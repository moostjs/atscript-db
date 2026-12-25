# host-computed (`@db.compute.host`: view fields the server fills)

For values that are not in the database (another service, a signed link). What the database can calculate belongs in `@db.compute` or a join: only those can be filtered and sorted.

```atscript
@db.view 'ticket_rows'
@db.view.for Ticket
export interface TicketRow extends Ticket {
    @meta.label 'Owner'
    @db.compute.host 'ownerId'       // one line per field it needs; bare = needs nothing
    ownerName?: string
}
```

```ts
@ReadableController(TicketRow)
export class TicketRowsController extends AsDbReadableController<typeof TicketRow> {
  protected override async computeHost(
    rows: Partial<TicketRow>[],
    ctx: TDbComputeHostContext<TicketRow>, // { fields, endpoint, projection, controls }
  ) {
    if (!ctx.fields.has("ownerName")) return;
    const names = await userNames(rows.map((r) => r.ownerId!)); // one call per response
    for (const r of rows) r.ownerName = names.get(r.ownerId!);
  }
}
```

## Rules

| #   | Rule                                                                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The field is optional, top-level, in a `@db.view`. For a table: a view that `extends` it. Allowed annotations: `@meta.*` (not `@meta.id`), `@ui.*`, `@expect.*`, currency / unit / `@db.column.precision`.                                       |
| 2   | **Name every field whose data the value may reveal**: the inputs are read with it (and removed again), and a caller who may not see an input does not get the value. What the method reads elsewhere it must check itself.                       |
| 3   | Input = a field of this view with a column, also nested (`'address.city'`). Not another host field, relation, `@db.ignore`, `@db.writeOnly` (or an object with one). Inside a `@db.json` / `@db.encrypted` object name the whole field.          |
| 4   | A controller over such a view must implement `computeHost`, else it does not start.                                                                                                                                                              |
| 5   | `computeHost` runs once per response of `/query`, `/pages`, `/geo`, `/one`, after `$actions` and before `decorateRows`, when a host field is asked for. Not for counts, totals, rows loaded by `$with` of another table. Fill only `ctx.fields`. |
| 6   | **`findMany()` never fills it**: call your own function there. `resolveQuery({ select })` refuses it.                                                                                                                                            |
| 7   | Selected as a whole. Filter, sort, group, total → 400 `FIELD_HOST_COMPUTED`; a part of it → unknown field.                                                                                                                                       |
| 8   | Another view cannot read the field: declare it there again.                                                                                                                                                                                      |
| 9   | `/meta`: `fields[f].hostComputed: true`, not sortable, not filterable.                                                                                                                                                                           |
| 10  | Extra data that is no field of the model (`$`-prefixed keys) → `decorateRows`.                                                                                                                                                                   |

## Fill it without the controller

`planHostSelect()` and `hostComputeInputs()` from `@atscript/db/meta` (browser-safe):

```ts
const plan = planHostSelect(db.getView(TicketRow), select, visible); // visible?: (path) => boolean
const rows = await read(plan.select as string[] | undefined); // never the original select
await fill(rows, { fields: new Set(plan.requested) });
for (const row of rows) for (const path of plan.inputsOnly) delete row[path]; // a dotted path: inside its object
```

Without a `DbSpace` the first argument is `{ hostComputedFields: Map<field, inputs>, preferredId, fallbackField? }`, inputs from `hostComputeInputs(field.metadata.get("db.compute.host"))`, also from the `type` of `/meta`.

Related: [writable-views.md](writable-views.md), [moost-db.md](moost-db.md#hooks-override-on-subclass). Docs: https://db.atscript.dev/views/host-computed , https://db.atscript.dev/views/host-computed-clients

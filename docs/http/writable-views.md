---
outline: deep
---

# Writable Views over HTTP

Since 0.1.205 one controller can serve a table through its **read model**: bind `AsDbController` to a [`@db.view.writable`](/views/writable-views) view, and it reads through the view and writes to the view's `@db.view.for` table. The client gets join columns, computed and host-computed fields on every read, and writes the same rows back.

```typescript
import { AsDbController, TableController } from "@atscript/moost-db";
import type { TDbComputeHostContext } from "@atscript/moost-db";
import { TicketRow } from "./ticket.as";

@TableController(TicketRow)
export class TicketsController extends AsDbController<typeof TicketRow> {
  // only when the view declares @db.compute.host fields
  protected async computeHost(rows: Partial<TicketRow>[], ctx: TDbComputeHostContext<TicketRow>) {
    if (!ctx.fields.has("unread")) return;
    const unread = await countUnread(rows.map((r) => r.id!));
    for (const row of rows) row.unread = unread.get(row.id!) ?? 0;
  }
}
```

The model (`TicketRow extends Ticket`, with a left join to `User` for `ownerName` and a `@db.compute` `remaining`) is on [Writable Views](/views/writable-views).

## Reads and writes

| Endpoint                               | Goes to   | Answers                                                                                  |
| -------------------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| `GET /query`, `/pages`, `/one`, `/geo` | The view  | View rows — join columns, `@db.compute` and [host-computed](/views/host-computed) fields |
| `POST`, `PUT`, `PATCH`, `DELETE`       | The table | The usual write results; OCC on the table's version column                               |
| `GET /meta`                            | The view  | One type — see [`/meta`](#meta)                                                          |

Inside the controller `this.readable` is the view and [`this.table`](./customization#accessing-the-underlying-table) is the table — write to it in custom routes and actions. The same holds for an `AsDbReadableController` bound to a writable view: its `@DbAction` handlers write through `this.table`.

The view's join columns and computed columns filter and sort like any field; host fields are selectable only. Relations the view inherits from the table work as on the table: `$with=owner`, `comments=$some(…)`.

## Write bodies

Every item of a write body is the table's row:

- **The view's own fields are dropped** — the top-level keys of its join columns, `@db.compute` and `@db.compute.host` fields — silently, in every item of a bulk body. A full view row read from the endpoint writes back as is.
- **Any other unknown key still fails** the table's validator with a 400.
- [`onWrite`](./customization#onwrite) receives the body after those keys are dropped.
- [Optimistic concurrency](./crud#occ-over-http) uses the table's version column — `version` from a view row is lifted to `$cas` like on the table.

With [`Prefer: return=representation`](./crud#post-insert-representation) (opted in with `returnRepresentation()`), the insert reads the stored row back **through the view**: the response carries the join columns and computed fields, and `computeHost` fills the host fields.

## `/meta` {#meta}

`/meta` serves one type — the view:

- **Inherited fields** are the table's fields, with the table's annotations (`db.default.increment`, `db.column.version`, `db.rel.FK`, labels, `expect.*`).
- **The view's own fields** are [`fields[name].readOnly: true`](./crud#meta-read-only) (since 0.1.209 — before, `type` carried an injected `"meta.readonly": true` on them); `type` serves them as declared, with `"db.compute": true` on a computed column and `"db.compute.host": [inputs]` on a host-computed field. Forms show them read-only and never send them, and [client preflight](./client#validation) lets a write leave them out.
- **`crud`** lists the writes; **`primaryKeys`**, **`preferredId`** and **`versionColumn`** are the table's; **`relations`** are the ones the view inherits.

## Row overlays

A row overlay — [`transformFilter`](./customization#transformfilter) / [`transformOne`](./customization#transformone) — is written in the view's terms: it may name a join column or a computed field the table does not have. Reads apply it to the view.

A `DELETE` under an overlay resolves the id **through the view** inside the overlay first: a row the view does not show there is a 404, before [`guardRemove`](./customization#guardwrite) runs. The table then deletes the row with that row's primary key. Without an overlay, the delete goes to the table directly.

## Write-side policies {#write-side-policies}

Write-side hooks run against the **table** and must name table fields:

- [`guardWrite` / `guardRemove`](./customization#guardwrite): `ctx.rows` are table rows, and `ctx.current()` returns the stored table row.
- [`checkWrite`](./customization#checkwrite): `ctx.filters` and `ctx.count(filter)` address the table — a filter on a view-only field (a join column) fails.
- A permission layer's write grants (filters and checks) name table fields too; one that names a view-only field fails closed.

## Value help into the table

A writable view's controller is also a mount of its table: a foreign key into `Ticket` from another table publishes the combined controller's route as its [`db.http.path`](/adapters/annotations#http), so a picker opens the read model.

When a controller serves the table itself (`@TableController(Ticket)`), the table's own controller wins. To publish the read model instead, mark the table's own controller `canonical: false` — see [Several controllers over one model](./#several-controllers).

## Boot errors

| Situation                                                    | Error                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A view **without** the marker under `AsDbController`         | `[moost-db] TicketsController: "ticket_rows" is a view — AsDbController writes, and a view has no table to write to. Serve it read-only with AsDbReadableController (@ReadableController / @ViewController), or mark it @db.view.writable (it must extend its @db.view.for table) to read through the view and write to that table.` |
| A marked view whose rows are not one-to-one with its table's | `View "ticket_rows" cannot be its table's read model (@db.view.writable): …` — thrown by `db.getView()` and by the controller ([the row rule](/views/writable-views#the-row-rule))                                                                                                                                                   |
| A view with `@db.compute.host` fields and no `computeHost`   | `[moost-db] TicketsController: "ticket_rows" declares @db.compute.host fields (unread) — implement computeHost(rows, ctx) to fill them`                                                                                                                                                                                              |

Before 0.1.205 an unmarked view under `AsDbController` booted, answered reads, and threw on every write. It is now a boot error: mark the view, or serve it with `AsDbReadableController`.

## Typed client

`Client<typeof TicketRow>` types reads by the view and writes by the table — see [Read and write models](./client#write-model).

## DOs and DON'Ts

- **Do** name table fields in write-side policies, not view fields.
- **Do** remove the view's own keys when a custom route or `@DbAction` writes a view row through `this.table` — `writableViewReadOnlyFields(type)` from `@atscript/db` (or the browser-safe `@atscript/db/meta`) lists them. Only the built-in write endpoints drop them.
- **Don't** scope rows with `@db.view.filter` (refused by the marker) — use a row overlay.
- **Don't** expect a join column to follow its `ON` clause for visibility: a [`hasField`](./customization#hasfield) override that hides `ownerId` leaves `ownerName` visible. Hide the join column too.

## See Also

- [Writable Views](/views/writable-views) — the marker, its rules and the row rule
- [Customization](./customization) — hooks, including [`computeHost`](./customization#computehost)
- [CRUD Endpoints](./crud) — the endpoints themselves

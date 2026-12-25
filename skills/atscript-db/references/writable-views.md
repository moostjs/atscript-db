# writable-views (`@db.view.writable`: read the view, write its table)

```atscript
@db.view 'ticket_rows'
@db.view.for Ticket
@db.view.joins User, `User.id = Ticket.ownerId`, 'left'
@db.view.writable
export interface TicketRow extends Ticket {
    ownerName?: User.name            // own fields: read-only, optional

    @db.compute `estimate - spent`
    remaining: number                // only @db.compute may be required
}
```

```ts
@TableController(TicketRow)
export class TicketsController extends AsDbController<typeof TicketRow> {}

const tickets = new Client<typeof TicketRow>("/tickets"); // reads TicketRow, writes Ticket
```

## The model

| #   | Rule                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The view `extends` the `@db.table` of its `@db.view.for`.                                                                                                                                                                                                                                   |
| 2   | No `@db.view.filter`, `@db.view.having`, totals, `@db.view.materialized`, own `@meta.id`.                                                                                                                                                                                                   |
| 3   | Joins are `'left'` and find ONE row at most: `=` on every field of the primary key or of a unique index of the other table (more conditions with `and`, no `or` / `not`), or a first-row join, or a view with totals joined by all its group fields. Declare the unique index in the model. |
| 4   | The compared fields have the same type and collation; on MongoDB the field of the unique index is required.                                                                                                                                                                                 |
| 5   | The table has a primary key.                                                                                                                                                                                                                                                                |

3–5 are checked at first use (`db.getView()`, sync, start of the controller): `View "x" cannot be its table's read model (@db.view.writable): …`. Totals per row → join a second view that has them.

## Reads and writes

| #   | Rule                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `GET` → view (joined and computed fields filter and sort; relations of the table work). `POST` / `PUT` / `PATCH` / `DELETE` → table, with its keys, unique fields and version.                                                                                |
| 2   | **HTTP drops the view's own fields from a body**, so a row can be sent back as read. Other unknown fields: 400.                                                                                                                                               |
| 3   | In code the view has no write methods: write `view.entryTable` / `db.getTable(Table)`. **The table refuses the view's fields**: before writing a whole row delete the names in `writableViewReadOnlyFields(TicketRow)` (`@atscript/db`, `@atscript/db/meta`). |
| 4   | In the controller `this.readable` = view, `this.table` = table.                                                                                                                                                                                               |
| 5   | `transformFilter` / `transformOne` speak of the view (`{ ownerName: "Ada" }` ok). `guardWrite`, `guardRemove`, `checkWrite` see the TABLE: a filter with a view field fails.                                                                                  |
| 6   | A `DELETE` looks the row up in the view with the row filter (hidden = 404). `PATCH` / `PUT` do not: check the stored row in `guardWrite`.                                                                                                                     |
| 7   | Hiding `ownerId` does not hide `ownerName`: hide the joined field too.                                                                                                                                                                                        |
| 8   | With `Prefer: return=representation` an insert answers the row of the view.                                                                                                                                                                                   |
| 9   | `/meta` describes the view; own fields have `readOnly: true`.                                                                                                                                                                                                 |
| 10  | Value help into the table points to this controller, unless the table has its own; to prefer the view, set `{ canonical: false }` on the table's controller.                                                                                                  |
| 11  | A view without the annotation under `AsDbController` does not start; serve it with `AsDbReadableController`.                                                                                                                                                  |
| 12  | The memory adapter supports only views without joins and calculations: test on SQLite `:memory:`.                                                                                                                                                             |

`view.isWritable`, `view.rowPreservingProblems()` (texts, for any view), `view.writableRefusal()`, `viewEntryType(type)`.

Related: [host-computed.md](host-computed.md), [tables-and-views.md](tables-and-views.md), [moost-db.md](moost-db.md). Docs: https://db.atscript.dev/views/writable-views , https://db.atscript.dev/http/writable-views

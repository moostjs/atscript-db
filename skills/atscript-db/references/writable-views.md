# Writable views — a view as its table's read model (0.1.205)

`@db.view.writable` on a view that `extends` its `@db.view.for` table → reads go through the view (join columns, `@db.compute`, `@db.compute.host`), writes go to the table. Served by `AsDbController` = the **combined controller**.

## Quick start

```atscript
@db.view 'ticket_rows'
@db.view.for Ticket
@db.view.joins User, `User.id = Ticket.ownerId`, 'left'
@db.view.writable
export interface TicketRow extends Ticket {
    ownerName?: User.name            // own field: read-only, MUST be optional

    @db.compute `estimate - spent`
    remaining: number                // @db.compute: may be required

    @db.compute.host 'id'
    unread?: number.int              // host-computed → computeHost required
}
```

```ts
@TableController(TicketRow)
export class TicketsController extends AsDbController<typeof TicketRow> {
  protected computeHost(rows: Partial<TicketRow>[], ctx: TDbComputeHostContext<TicketRow>) {
    if (ctx.fields.has("unread")) for (const r of rows) r.unread = 0;
  }
}

const tickets = new Client<typeof TicketRow>("/api/tickets"); // reads by view, writes by table (W = WriteOf<T>, 0.1.207)
```

## Compile rules (errors prefixed `@db.view.writable:`)

| #   | Rule                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------ |
| 1   | `@db.view.for` names a `@db.table` (not a view); the view `extends` it (every table field is a view field)   |
| 2   | No `@db.view.materialized`, no `@db.agg.*`, no `@db.view.having`                                             |
| 3   | No `@db.view.filter` — writes reach rows past it. Scope rows with `transformFilter` / an ARBAC scope instead |
| 4   | Every `@db.view.joins` is `'left'`                                                                           |
| 5   | No own `@meta.id` (the key is the table's)                                                                   |
| 6   | Every OWN field optional (`x?: …`) — a write never carries it; `@db.compute` exempt (server-managed)         |

## Row rule R1–R6 (exact check at first use: `getView`, sync pre-flight, controller boot)

Rows must be 1:1 with the table's. Refused when: R1 materialized; R2 entry is a view; R3 aggregate / having; R4 filter; R5 an inner join or a left join that may match several rows (allowed: first-row join; ON = pure `and` of `=` pinning EVERY column of a PK / `@db.index.unique` of the target TABLE — same rule as join pruning; a grouped managed view joined on ALL its GROUP BY fields counts); R6 table has no PK, or view key ≠ table key (same names, reading the table's own column). Uniqueness comes from the MODEL — declare the unique index.

Refusal: `View "x" cannot be its table's read model (@db.view.writable): <first problem>` — thrown by `db.getView()` EVERY call, reported as a sync pre-flight refusal, and blocks controller boot.

## Invariants

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Inherited fields ARE the table's props (writable: PK, defaults, version, FK, json, patch strategy). Own fields (join cols, `@db.compute`, `@db.compute.host`) are read-only = `writableViewReadOnlyFields(type)`; an `annotate … as` copy of the view has the view's set (0.1.208).                                                                                                                                |
| 2   | Identity = the table's: `primaryKeys`, `preferredId`, unique keys (`/one?code=`, `DELETE ?code=`). An UNMARKED view keeps its own identity.                                                                                                                                                                                                                                                                        |
| 3   | `AtscriptDbView` has no write methods → write via `view.entryTable` / `db.getTable(Table)`. `entryTable` throws for external views, view entries, views built outside a `DbSpace`.                                                                                                                                                                                                                                 |
| 4   | Combined controller: `/query` `/pages` `/one` `/geo` `/meta` → view; `POST/PUT/PATCH/DELETE` → table. `this.readable` = view, `this.table` = TABLE (also on `AsDbReadableController` over a writable view).                                                                                                                                                                                                        |
| 5   | Write bodies: top-level view-own keys DROPPED silently (every bulk item; a full view row writes back as is); any other unknown key → table validator 400. `onWrite` sees the body after the drop. OCC = the table's `versionColumn`.                                                                                                                                                                               |
| 6   | Insert read-back (`Prefer: return=representation`, opt-in `returnRepresentation()`) answers the VIEW row, `computeHost` applied.                                                                                                                                                                                                                                                                                   |
| 7   | `/meta` = one type (the view): inherited fields = table props + metadata; own fields `meta.readonly: true` (+ `db.compute: true` / `db.compute.host: [inputs]`); `crud` lists writes; `primaryKeys`/`preferredId`/`versionColumn` = table's; `relations` = inherited nav (`$with`, `$some`/`$none` work).                                                                                                          |
| 8   | Row overlay (`transformFilter` / `transformOne`) is in VIEW terms (may name join / compute fields). `DELETE` under an overlay: id resolved through the view inside it (no row → 404 BEFORE `guardRemove`), then the table deletes by that row's PK.                                                                                                                                                                |
| 9   | Write-side policies run on the TABLE and must name TABLE fields: `guardWrite`/`guardRemove` `ctx.rows` / `ctx.current()`, `checkWrite` `ctx.filters` / `ctx.count()`, permission write grants (a view-only field fails closed).                                                                                                                                                                                    |
| 10  | Value help: the combined controller is also a mount of the TABLE (FK pickers into the table). A controller serving the table itself WINS; mark that one `canonical: false` to publish the read model.                                                                                                                                                                                                              |
| 11  | Boot errors: UNMARKED view under `AsDbController` → `[moost-db] X: "v" is a view — AsDbController writes, and a view has no table to write to. Serve it read-only with AsDbReadableController … or mark it @db.view.writable …` (≤ 0.1.204: booted, reads ok, writes threw). Host fields without `computeHost` → boot error.                                                                                       |
| 12  | db-client preflight validates writes against the served VIEW type: own fields optional by rule, `@db.compute` server-managed → table-field bodies and full view rows both pass.                                                                                                                                                                                                                                    |
| 13  | Memory adapter: only PROJECTION writable views (no joins / `@db.compute`) — read-through, see [tables-and-views.md § Read-through](tables-and-views.md#read-through-on-backends-without-native-views-01205).                                                                                                                                                                                                       |
| 14  | Generated d.ts (`@atscript/typescript` ≥ 0.2.30) declares type-only `static __write: typeof Table` on a `@db.view.writable` view (inherited by types extending it). db-client `Client<T>` / `ClientLike<T>` default `W = WriteOf<T>` reads it (0.1.207) → `Client<typeof TicketRow>` writes `Ticket`. Older d.ts (no `__write`) → pass `Client<typeof TicketRow, typeof Ticket>`. Regenerate d.ts after upgrading. |
| 15  | `viewEntryType` / `writableViewReadOnlyFields` also from the browser-safe `@atscript/db/meta` (0.1.207) → a UI holding the compiled view marks its own fields read-only locally.                                                                                                                                                                                                                                   |

## Limitations

- Sync pre-flight THROWS (not an entry) when another view joins a refused writable view — fix the writable view first.
- A join column does NOT follow its ON-clause inputs for visibility: hiding `ownerId` (`hasField`) leaves `ownerName` visible — hide it too.
- A `@DbAction` / custom route writing a view row back through `this.table` must strip the view-own keys itself (`writableViewReadOnlyFields(type)`); only built-in write endpoints drop them.

## Key imports

```ts
import { viewEntryType, writableViewReadOnlyFields } from "@atscript/db"; // or "@atscript/db/meta" (browser-safe, 0.1.207)
// view.isWritable, view.entryTable, view.rowPreservingProblems(), view.writableRefusal()
import { AsDbController, TableController } from "@atscript/moost-db";
import type { TDbComputeHostContext } from "@atscript/moost-db";
import { Client, type WriteOf } from "@atscript/db-client"; // Client<typeof View> writes WriteOf<View> = the table
```

## References

| Domain            | File                                       | When                                                                 |
| ----------------- | ------------------------------------------ | -------------------------------------------------------------------- |
| Thin views, joins | [tables-and-views.md](tables-and-views.md) | `extends` semantics, join rules, pruning, materialized, read-through |
| Host fields       | [host-computed.md](host-computed.md)       | `@db.compute.host` rules, `computeHost`, `planHostSelect`            |
| Controller hooks  | [moost-db.md](moost-db.md)                 | `transformFilter`, `guardWrite`, `checkWrite`, `canonical` mounts    |
| Typed client      | [db-client.md](db-client.md)               | `Client<T, W>`                                                       |

## See also

- https://db.atscript.dev/views/writable-views
- https://db.atscript.dev/http/writable-views

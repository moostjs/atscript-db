---
outline: deep
---

# Writable Views

<!--@include: ../_experimental-warning.md-->

A managed view can be its table's **read model**: rows are read through the view — with its join columns, [computed columns](./computed-columns) and [host-computed fields](./host-computed) — and written to its `@db.view.for` table. Mark the view `@db.view.writable` and let it [`extends`](./#thin-views) the table:

```atscript
import { User } from './user'

@db.table 'tickets'
export interface Ticket {
    @meta.id
    @db.default.increment
    id: number

    @db.index.unique 'ticket_code'
    code: string

    title: string

    @db.rel.FK
    ownerId?: User.id

    estimate: number

    @db.default 0
    spent: number

    @db.column.version
    version: number.int
}

@db.view 'ticket_rows'
@db.view.for Ticket
@db.view.joins User, `User.id = Ticket.ownerId`, 'left'
@db.view.writable
export interface TicketRow extends Ticket {
    ownerName?: User.name

    @db.compute `estimate - spent`
    remaining: number
}
```

Serve it with `AsDbController`, and the one endpoint answers view rows and writes ticket rows:

```typescript
import { AsDbController, TableController } from "@atscript/moost-db";
import { TicketRow } from "./ticket.as";

@TableController(TicketRow)
export class TicketsController extends AsDbController<typeof TicketRow> {}
```

What the HTTP endpoints do with it — reads, write bodies, `/meta`, overlays, value help — is on [Writable Views over HTTP](/http/writable-views). This page covers the model and the database layer.

## Inherited and own fields

The fields a writable view inherits from its table **are** the table's fields: writable, with every annotation of the table — the primary key, defaults, the version column, foreign keys, `@db.json`, patch strategies. The fields the view declares itself are **read-only**: join columns (`ownerName`), `@db.compute` columns (`remaining`) and `@db.compute.host` fields. A write never carries them; the HTTP controller drops them from write bodies, and `/meta` lists them as [`fields[name].readOnly`](/http/crud#meta-read-only).

| Field of `TicketRow`                            | Comes from           | On a write           |
| ----------------------------------------------- | -------------------- | -------------------- |
| `id`, `code`, `title`, `ownerId`, `estimate`, … | `Ticket` (`extends`) | Written to `tickets` |
| `ownerName`                                     | Join column (`User`) | Dropped — read-only  |
| `remaining`                                     | `@db.compute`        | Dropped — read-only  |

`writableViewReadOnlyFields(TicketRow)` returns the read-only set (`ownerName`, `remaining`) — see [API](#api).

## Compile rules

The compiler checks the view's structure. Each problem is reported on the annotation that causes it, prefixed `@db.view.writable:`:

| Rule                                                        | Why                                                                                                                                                       |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@db.view.for` names a `@db.table`, not a view              | The writes go to it                                                                                                                                       |
| The view `extends` that table                               | The inherited fields are the writable ones, the primary key included                                                                                      |
| No `@db.view.materialized`                                  | A materialized view lags behind the writes                                                                                                                |
| No `@db.agg.*` field, no `@db.view.having`                  | Groups are not table rows                                                                                                                                 |
| No `@db.view.filter`                                        | Writes go to the table past the filter, so it would hide rows that writes still reach — scope rows with a row overlay for reads and a write guard instead |
| Every `@db.view.joins` is `'left'`                          | An inner join drops table rows from the view                                                                                                              |
| No field the view declares is `@meta.id`                    | The view's primary key is its table's                                                                                                                     |
| Every field the view declares is optional (`ownerName?: …`) | A write is the table's row and never carries it. A `@db.compute` field is exempt: the server manages it                                                   |

To show a subset of the rows, filter them per request with a row overlay ([`transformFilter`](/http/customization#transformfilter)) or a permission scope, not with `@db.view.filter`. Updates need a check of their own: [Which hook scopes which request](/http/customization#row-scope).

## The row rule

A writable view's rows must stay **one-to-one** with its table's rows, so a write by primary key reaches exactly the row the view shows. The compiler checks the structure; the exact rule runs when the view is first used — by `db.getView()`, by the schema sync pre-flight and when a controller boots. A view breaks it when:

| Rule | The view…                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1   | is `@db.view.materialized`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| R2   | reads a view as its entry, not a table                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R3   | has an aggregate field or a `@db.view.having`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| R4   | has a `@db.view.filter`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| R5   | has an inner join, or a left join that may match several rows. A join matches at most one row when it is a [first-row join](./#first-row-joins), or when its `ON` is a plain `and` of `=` comparisons covering every field of the target table's primary key or of one of its unique indexes (`@db.index.unique`) — the rule of [skipped joins](./querying-views#performance-unused-joins-are-skipped). A [grouped view](./aggregation-views) joined on every one of its `GROUP BY` fields counts too: it has one row per key |
| R6   | is over a table without a primary key, or its primary key is not its table's — the same fields, under the same names, each reading the table's own column                                                                                                                                                                                                                                                                                                                                                                     |

Computed columns, JSON leaves and first-row joins are fine. The uniqueness is taken from the `.as` model: declare the unique index a lookup join relies on.

A marked view that breaks the rule is refused, every time it is used:

```
View "ticket_rows" cannot be its table's read model (@db.view.writable): the join on "users" may match several rows — join on every column of a primary / unique key of a table, or make it a first-row join
```

`db.getView(TicketRow)` throws this message, schema sync reports it as a [pre-flight refusal](/sync/#pre-flight-refusals), and the controller does not boot.

## Typing

The compiled view names its table: the generated class of a `@db.view.writable` view declares the type-only `static __write: typeof Ticket` (it does not exist at run time). The [HTTP client](/http/client#write-model) reads it — `Client<typeof TicketRow>` types its reads by the view and its writes by `Ticket`. A type that extends a writable view inherits the member, as it does the other generated statics.

## Identity

A writable view's rows are its table's rows, so the view takes the table's identity: its primary key, its unique keys and its `preferredId` (`@db.table.preferredId.uniqueIndex`) are the table's. `GET /one?code=T-1` and `DELETE ?code=T-1` address the view's rows like the table's. A view without the marker keeps its own identity — nothing proves its rows are the table's.

## API

| Member                             | Returns                                                                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `view.isWritable`                  | `true` for a `@db.view.writable` view                                                                                                                             |
| `view.entryTable`                  | The `@db.view.for` table of the view's `DbSpace` — where the writes go. Throws for an external view, an entry that is a view, or a view built outside a `DbSpace` |
| `view.rowPreservingProblems()`     | Why the view's rows are not one-to-one with its table's (R1–R6) — empty when they are. Works on any managed view, marked or not                                   |
| `view.writableRefusal()`           | The refusal message above for a marked view that breaks the rule; `undefined` otherwise                                                                           |
| `viewEntryType(type)`              | The `@db.view.for` type of a managed view type; `undefined` for a table or an external view                                                                       |
| `writableViewReadOnlyFields(type)` | The read-only fields of a `@db.view.writable` view type (an `annotate … as` copy: the view's) — the top-level fields it declares itself. Empty for any other type |

`viewEntryType` and `writableViewReadOnlyFields` are exported from `@atscript/db` and from the browser-safe `@atscript/db/meta` — a client that holds the compiled view type can mark its own fields read-only without asking the server. A view has no write methods: write through `view.entryTable` (or `db.getTable(Ticket)`):

```typescript
import { writableViewReadOnlyFields } from "@atscript/db";

const rows = db.getView(TicketRow);
const tickets = rows.entryTable; // AtscriptDbTable of Ticket

const readOnly = writableViewReadOnlyFields(TicketRow); // Set { "ownerName", "remaining" }
const tableFields = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !readOnly.has(key)));

// Duplicate a ticket from its view row
const row = await rows.findOne({ filter: { code: "T-1" }, controls: {} });
const { id, version, ...copy } = tableFields(row!);
await tickets.insertOne({ ...copy, code: "T-1-copy" });
```

## DOs and DON'Ts

- **Do** scope rows with a row overlay or a permission scope — `@db.view.filter` is refused.
- **Do** declare the unique index a lookup join relies on (`@db.index.unique`), or make the join a first-row join — otherwise the row rule refuses the view.
- **Do** remove the view's own keys before writing a view row back through the table yourself — in a `@DbAction` handler that writes with `this.table`, for example. The table's validator rejects unknown keys; only the HTTP write endpoints drop them for you.
- **Don't** expect a writable view on the memory adapter to join or compute: memory reads a view through its table, which serves [projection views](./view-types#read-through-on-backends-without-native-views) only.

## Limitations

- When another view joins a writable view that breaks the row rule, the schema sync pre-flight throws the refusal instead of reporting it as an entry. Fix the writable view and run the sync again.
- A write-side policy runs against the table, so it names table fields — see [Writable Views over HTTP](/http/writable-views#write-side-policies).

## See Also

- [Writable Views over HTTP](/http/writable-views) — the combined controller
- [Thin views](./#thin-views) — `extends` the entry table
- [Host-Computed Fields](./host-computed) — view fields the host fills
- [`Client<T, W>`](/http/client#write-model) — `Client<typeof TicketRow>` reads by the view, writes by the table

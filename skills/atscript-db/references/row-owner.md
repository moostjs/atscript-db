# row-owner

`@db.table.ownedBy 'field'` (I): the table is shared by many owners (tenants), the field says whose a row is. The table itself gives NO rows; choose them first. Repeat the annotation for an owner of several fields.

```atscript
@db.table 'invoices'
@db.table.ownedBy 'tenantId'
export interface Invoice {
    @meta.id
    id: string
    @db.rel.FK
    tenantId: Tenant.id
    state: string
}
```

```ts
const invoices = db.getTable(Invoice);
const mine = invoices.of(tenantId); // several fields: of({ tenantId, bookId })
await mine.findMany({ filter: {}, controls: {} });
await mine.insertOne({ id, state: "open" }); // the owner is filled in
invoices.ofAll(); // every owner, on purpose: operator, imports, reports
const acme = db.of({ tenantId }); // a bound space: getTable / getView / get
```

| Rule                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Without `of()` / `ofAll()` every method that needs rows throws `OWNER_MISSING`; metadata (`primaryKeys`, `flatMap`, `type`, …), sync and `getAdapter().withTransaction` work.                                                                                                               |
| `of()` accepts a string or a number of the field's type; `undefined`, `null`, `""`, `NaN`, objects, lists, a string with blanks around it → `OWNER_INVALID`. Never cast around it. A row written through `ofAll()` with such an owner → `OWNER_MISMATCH`.                                   |
| A bound table adds the owner to reads, counts, totals, search, updates, replaces, deletes, `$with`, `$some` / `$none`, nested writes, guards. A row of somebody else = a missing row (`null`, `matchedCount: 0`).                                                                           |
| Naming another owner in a row or patch → `OWNER_MISMATCH`. The owner of a stored row never changes: through `ofAll()` an update that names the wrong owner finds no row.                                                                                                                    |
| A foreign key to a row of somebody else → `FK_VIOLATION`, like a key that names no row.                                                                                                                                                                                                     |
| A bound table has no `of()` / `ofAll()`: a job that gets one, or a bound space, cannot reach other owners.                                                                                                                                                                                  |
| `$with` / `$some` only between tables with the SAME owner fields, else `OWNER_MISSING`. A table without an owner leads to owned rows only through `db.of(…)`, `ofAll()` or a controller with `rowOwner()`.                                                                                  |
| Field: top-level, required, string or number; no `@db.json`, `@db.encrypted`, relation, computed or auto-changed field; a foreign key that holds the owner takes no `setNull` / `setDefault` on any of its fields. `extends` does not take the annotation along: repeat it (compile error). |
| MySQL, MariaDB, SQL Server ignore case: a text owner needs `@db.column.collate 'binary'` on the owner field, or on the id its foreign key refers to (`Tenant.id`), else every use of the table throws. `'nocase'` / `'unicode'` on an owner field: compile error.                           |
| Put the owner first in indexes, and in EVERY unique index: without it a conflict tells that another owner has the value. The same for ids that the client chooses: generate them.                                                                                                           |

**Views**: owned like their `@db.view.for` table when they show all its owner fields (any name) AND every join of an owned table compares the owner (`Customer.tenantId = Invoice.tenantId`, joined by `and`). Else only `ofAll()`; the error says what is missing. `@db.table.ownedBy` on the view itself: you vouch for it. External views need it.

**Rows that exist already** get their owner in the sync that adds the field: `rewriteRowsStep(Invoice, { phase: "beforeConstraints", field: "tenantId", map: (t, row) => t || ownerOf(row) })` from `@atscript/db/sync`. It is the only code that can change the owner of a stored row; without it only `ofAll()` finds the old rows. Insert missing tenants in a data step before it.

## HTTP

A controller of an owned table or view does not start without `rowOwner()`:

```ts
@TableController(Invoice)
export class InvoicesController extends AsDbController<typeof Invoice> {
  protected override async rowOwner() {
    return (await currentUser()).tenantId; // what of() takes; throw an HttpError to refuse
  }
}
```

- Runs once per request, after the guards, before `prepareRequest`. Covers all routes, actions, `@DbActionsFrom`, query targets, `/meta`; `this.table` / `this.readable` are bound during the request: never keep them.
- `return ALL_OWNERS` (from `@atscript/moost-db`): the rows of all, on purpose.
- On a table without an owner it is optional: return `{ tenantId }` to limit what `$with` loads.
- Row of somebody else = missing row: 404, `matchedCount: 0` for `PATCH` / `PUT`, its id never reaches an action; another owner in the body → 400 `OWNER_MISMATCH`; no owner → 500 `OWNER_INVALID`. `/meta.fields[owner].readOnly` is `true`.
- It answers "whose rows", not "what may this user do": permissions stay.

## Not covered

The table of the owners itself (`Tenant`): it has no owner, `db.of(…).getTable(Tenant)` reads and deletes all its rows (with `cascade` those of the others too), so its controller needs a row rule; SQL of your own; `onDelete` follows foreign keys whoever owns the rows; schema sync and data steps work on all rows; vector search on SQLite / MongoDB can give short pages unless the owner field has `@db.search.filter`.

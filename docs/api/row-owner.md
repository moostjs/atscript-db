---
description: "A table that many customers share: name the field that says whose a row is, and every read and write works on the rows of one of them."
---

# The Owner of a Row

Many customers share one table, and each row belongs to one of them. A single query without `tenantId` in its filter shows a customer the rows of another. Name the field in the model, and no query can forget it:

```atscript
// src/billing.as
@db.table 'tenants'
export interface Tenant {
    @meta.id
    id: string

    name: string
}

@db.table 'invoices'
@db.table.ownedBy 'tenantId'
export interface Invoice {
    @meta.id
    id: string

    @db.rel.FK
    @db.index.unique 'tenant_number'
    tenantId: Tenant.id

    @db.index.unique 'tenant_number'
    number: number.int

    state: string
}
```

The table itself gives no rows any more. You say whose rows you mean:

```ts
const invoices = db.getTable(Invoice);

await invoices.findMany({ filter: {}, controls: {} });
// DbError "OWNER_MISSING":
// The rows of "invoices" belong to an owner — say whose you mean with of(tenantId), or ofAll() for all of them

const mine = invoices.of("acme");
await mine.findMany({ filter: { state: "open" }, controls: {} }); // the open invoices of acme
await mine.insertOne({ id: "i1", number: 1, state: "open" }); // tenantId is filled in
await mine.updateMany({ state: "open" }, { state: "sent" }); // those of acme only
```

## What `of()` does {#of}

`of(owner)` gives a table with the same methods, bound to one owner:

- **Reads**: every read, count, total and search finds the rows of the owner only. A filter cannot change this, also not with `$or`. A limit counts after the owner.
- **New rows**: the owner is filled in, also in related rows that you insert with them.
- **Changes**: updates, replaces and deletes reach the rows of the owner only. The owner of a row never changes.
- **Related rows**: `$with`, [filters by related rows](/api/related-filters) and [nested writes](/relations/deep-operations) stay with the same owner. A link to the row of somebody else loads nothing.
- **Foreign keys**: a key that names the row of somebody else is refused like a key that names no row.

A row of somebody else is like a row that does not exist: `null`, `matchedCount: 0`, `deletedCount: 0`. A row or a change that names another owner is refused with `OWNER_MISMATCH`.

`of()` takes a text or a number, as the type of the field says. Everything else, such as `undefined`, `""`, a list or an object like `{ $ne: "" }`, throws `OWNER_INVALID`. A text with blanks at its start or end is refused too, also in rows that you write with `ofAll()`: SQL Server and MySQL find the rows of `acme` for `"acme "`. A bound table cannot be bound again: `mine.of("other")` and `mine.ofAll()` throw too.

## All rows, on purpose {#ofall}

`ofAll()` is the only way to the rows of all owners:

```ts
await invoices.ofAll().count({ filter: { state: "open" } });
```

Use it for the work of the operator of the app: reports over all customers, imports, clean-up. A row you insert there must name its owner. The owner of a stored row does not change here either: an update that names the wrong one finds no row. Search your code for `ofAll(` to see every place that reaches the rows of all.

## A job for one customer {#space}

A job or a service that works for one customer gets a space bound to it. It cannot leave it:

```ts
const acme = db.of({ tenantId: "acme" });

await acme.getTable(Invoice).count({ filter: {} });
await acme.getTable(Tenant).findMany({ filter: {}, controls: { $with: [{ name: "invoices" }] } });
```

- The owner is an object that names the field, also when there is only one.
- A table without an owner leads to the invoices of `acme` only. Without the bound space it refuses to load them.
- A table with other owner fields is refused (`OWNER_INVALID`).

::: warning The table of the customers has no owner
`Tenant` gives all its rows, also here: `acme.getTable(Tenant).deleteOne("other")` deletes another customer, and with [`@db.rel.onDelete 'cascade'`](/relations/referential-actions) everything that belongs to it. Limit such a table yourself, over HTTP with a [rule for its rows](/http/row-access).
:::

## An owner of several fields {#several}

Repeat the annotation, and name every field:

```atscript
@db.table 'journals'
@db.table.ownedBy 'tenantId'
@db.table.ownedBy 'bookId'
export interface Journal {
    @meta.id
    id: string

    tenantId: Tenant.id
    bookId: number.int
}
```

```ts
db.getTable(Journal).of({ tenantId: "acme", bookId: 2025 });
```

`$with` and filters by related rows work between tables with **the same** owner fields. From a journal to an invoice above they are refused with `OWNER_MISSING`, because the two owners are not the same. Load such rows with a query of their own.

## The field {#field}

An owner field is a required text or number of the table itself, such as `string`, `number.int` or the id of another table. The compiler refuses a missing or optional field, a list, an object, a relation, and a field with [`@db.json`](/api/storage), [`@db.encrypted`](/api/encryption) or a value that the database changes by itself. A foreign key that holds the owner cannot have the [action](/relations/referential-actions) `'setNull'` or `'setDefault'` on any of its fields, because this would give the row to another owner. The field may have [another name in the database](/api/tables#custom-column-names).

**Text on MySQL and SQL Server** ignores case unless the model says otherwise, and `acme` and `ACME` would be one owner. There, every use of the table throws until its owner is compared exactly. Add [`@db.column.collate 'binary'`](/api/collation) to the owner field, or, when it is a foreign key, to the id that it refers to:

```atscript
export interface Tenant {
    @meta.id
    @db.column.collate 'binary'
    id: string
}
```

The other databases compare text exactly already. A number needs nothing. `'nocase'` and `'unicode'` are refused on an owner field everywhere.

An interface that [`extends`](https://atscript.dev/packages/typescript/combine-types#extend-an-interface) a table with an owner must repeat the annotation. The compiler reports it when it is missing.

::: tip Index it
Every query compares the owner, so put it first in your [indexes](/api/indexes).
:::

::: warning Put the owner in every unique index
A unique index counts for the whole table. Without the owner in it, a conflict tells a customer that another one has the value. With `tenant_number` above, two customers can both have an invoice with the number 1.
:::

## Add an owner to a table that has rows {#adopt}

Add the field and the annotation to the model, as above. The rows that are there already get their owner in the same [sync](/sync/), with a [step](/sync/rewrite-rows):

```ts
// src/sync.ts
import { rewriteRowsStep, syncSchema } from "@atscript/db/sync";

// The list holds all your models: a table that is missing in it is deleted.
await syncSchema(db, [Tenant, Invoice], {
  onError: "throw",
  dataSteps: [
    {
      id: "first-tenant",
      phase: "beforeConstraints",
      async run(space) {
        await space.getTable(Tenant).insertOne({ id: "acme", name: "Acme" });
      },
    },
    rewriteRowsStep(Invoice, {
      phase: "beforeConstraints",
      field: "tenantId",
      map: (tenantId, row) => tenantId || "acme",
    }),
  ],
});
```

`map` gets the row too, so it can find the owner in another field. `beforeConstraints` means that the rows have their owner before the foreign key and the unique index are made. Leave out the first step if the tenants exist already.

Such a step is the only code that can give a stored row another owner. If you forget it, the old rows belong to nobody: no `of()` finds them, only `ofAll()` does.

Every place that reads the table must now say whose rows it means, and [`getTable(Invoice).findMany()`](#of) no longer compiles.

## Views {#views}

A [view](/views/) belongs to the owner of its `@db.view.for` table when it

- shows every owner field of that table, under any name, and
- compares the owner in every join of a table with an owner: `` @db.view.joins Customer, `Customer.id = customerId and Customer.tenantId = Invoice.tenantId` ``.

`getView(OpenInvoice).of("acme")` then works like the one of a table. Without these two, the view can only be read with `ofAll()`, and the error says what is missing. If you know better, for example because the join can never reach another customer, write `@db.table.ownedBy` on the view itself: it then names a field of the view, and you answer for the rest.

A view that [exists in the database already](/views/view-types#external-views) has an owner only when you write the annotation on it.

## Over HTTP {#http}

A [controller](/http/setup) of a table with an owner must say whose rows a request uses. The app does not start without `rowOwner()`:

```ts
@TableController(Invoice)
export class InvoicesController extends AsDbController<typeof Invoice> {
  protected override async rowOwner() {
    const user = await currentUser(); // your own: reads the session or the token
    if (!user) throw new HttpError(401);
    return user.tenantId;
  }
}
```

- It returns the value of the owner field, or an object with its name: `{ tenantId }`. For an owner of several fields it is always an object. The names must be exactly the owner fields of the table.
- It runs once per request, after the [guards](https://moost.org/webapp/guards) and before everything else.
- All routes use the rows of this owner: lists, `/one`, totals, writes, [actions](/http/actions) and those [taken from another controller](/http/view-actions). In your own methods `this.table` and `this.readable` are bound too. Do not keep them after the request.
- A row of somebody else gets the answer of a row that does not exist: `404`, or `matchedCount: 0` for `PATCH` and `PUT`. An action does not get its id.
- A body may leave the owner out; another one is a `400` with `OWNER_MISMATCH`.
- [`/meta`](/http/meta) marks the owner fields `readOnly`, so forms do not ask for them.
- A controller of a table without an owner may have the method too. It decides whose rows `$with` loads, and returns an object: `{ tenantId }`.

A controller for the operator of the app returns `ALL_OWNERS`:

```ts
import { ALL_OWNERS } from "@atscript/moost-db";

protected override rowOwner() {
  return ALL_OWNERS;
}
```

The owner decides whose rows there are. What a user may do with them is still the work of [permissions](/http/permissions).

## What it does not cover {#limits}

- **SQL of your own.** The driver of the database knows nothing about owners. For this reason `getTable(Invoice).dbAdapter` refuses everything that reaches rows, except on `ofAll()`.
- **Values that are taken.** A unique index without the owner in it, and an id that the client chooses, tell by their conflict that another owner has the value. Put the owner in every unique index, and let the server [make the ids](/api/defaults).
- **Deleting along foreign keys.** `@db.rel.onDelete` follows the key, whoever owns the rows. Rows of two owners can only be linked with `ofAll()` or with SQL of your own.
- **Tables without an owner**, such as the [table of the customers](#space) itself.
- **Schema sync and data steps** work on all rows. Sync refuses two models of one table when only one of them has the annotation.
- **[Vector search](/search/vector-search#pre-filtering)** on SQLite and MongoDB can find the nearest rows of all first and then drop those of others, so a page can be short or empty. Mark the owner field with `@db.search.filter`, and the search itself leaves them out.

## Next steps

- [Limit Rows](/http/row-access): finer rules inside the rows of one owner
- [Transactions](/api/transactions)
- [Handle Errors](/api/db-errors)

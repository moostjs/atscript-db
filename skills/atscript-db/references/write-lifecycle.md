# write lifecycle (`@db.writable.create` / `@db.writable.update`)

**TL;DR (0.1.213).** `@db.writable.create` = set by the insert, never changed after. `@db.writable.update` = never set by the insert, written by updates. No flag = written both ways. Every write path of every adapter enforces it in the table layer; `new DbSpace(f, { unwritable })` picks drop (`"strip"`, default) or refuse (`"reject"`).

## Quick start

```atscript
@db.table 'orders'
export interface Order {
    @meta.id
    id: number.int

    @db.writable.create
    orderType: string          // patch / replace never change it

    @db.writable.update
    approvedBy?: string        // insert never sets it — keep it optional or give it @db.default*

    title: string
}
```

```ts
import { DbSpace, DbError } from "@atscript/db";

const db = new DbSpace(() => new PostgresAdapter(driver), { unwritable: "reject" }); // default "strip"
try {
  await db.getTable(Order).updateOne({ id: 1, orderType: "x" });
} catch (e) {
  if (e instanceof DbError && e.code === "FIELD_NOT_WRITABLE") {
    for (const entry of e.errors) form.setError(entry.path, entry.message); // params: { field, write }
  }
}
```

## Rules

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Insert (`insertOne/Many`, HTTP `POST`, nested inserts): an update-only value is dropped / refused BEFORE validation and defaults — a `@db.default*` still fills the column; `null` = no value (always dropped, never refused). The insert validator (server, db-client, forms) never requires nor validates the field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2   | Patch (`updateOne`, `bulkUpdate`, `updateMany`, HTTP `PATCH`): a create-only value is dropped / refused — plain value, `$inc`/`$mul`, array ops (`$insert`, …) alike. A patch left empty = the same patch sent empty: no `$cas` → no-op (`modifiedCount: 0`); with `$cas` → versioned touch (`NOT_SUPPORTED` on a version-token table).                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 3   | Replace (`replaceOne`, `bulkReplace`, `replaceMany`, HTTP `PUT`): a create-only value is dropped / refused; the row KEEPS the stored value (every column of a create-only object too); the replace validator never requires the field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 4   | `"reject"`: refused before any write (nested inserts included; a nested patch / replace refuses inside the transaction) — `DbError("FIELD_NOT_WRITABLE")`, HTTP 400, one entry per field at its path (`[i].<field>` in a batch), `code: "FIELD_NOT_WRITABLE"` on each HTTP entry, `params: { field, write: "insert" \| "update" }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 5   | The key a PATCH finds its row by is NO write: `updateOne({ code, title })` with a create-only unique `code` finds the row by it; with the PK present, `code` is a write (a replace always finds its row by PK). Nested writes: a nested patch / replace pin (child FK → parent) is no write; a nested INSERT through a `@db.rel.from` whose FK is update-only → `FIELD_NOT_WRITABLE` at the nav path, both modes, before any write; a nested `@db.rel.to` object sets its FK — insert: an update-only FK → dropped / refused at the FK; replace: a create-only FK → it may name only the row the stored FK references (the related row sent back), another row: dropped / refused at the FK; keys compare as the database does, like a nested patch (case-insensitive collation: `"ABC"` = stored `"abc"`, 0.1.214). |
| 6   | Server code: a write guard's value the write may not set is dropped in both modes, never a 400 (create-only on patch / replace, update-only on insert). moost-db `onWrite` values are request values (follow the mode). Raw SQL / other clients are not covered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 7   | Mode is per `DbSpace` (every table); no per-table / per-field override. Unknown mode → constructor throws. `createAdapter()` = default `"strip"`; to reject, build the `DbSpace` yourself. A table built without a space strips.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 8   | Compile errors: not top-level (nested object, array element, JSON value, nested `annotate` entry `address.street`); both flags on one field ("use neither"); on `@meta.id` / `@db.column.version`; either flag on `number.timestamp.created`; `.create` on `@db.onUpdate.*` (`number.timestamp.updated`); `.update` on `@db.onUpdate.inc`; on `@db.column.derived`, a nav field, a view's own field. No bare `@db.writable`.                                                                                                                                                                                                                                                                                                                                                                                         |
| 9   | A type used nested (`address: Address`) whose field carries a flag → table build throws (`must sit on a top-level field of the table`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 10  | Not passed across field refs (`code: Order.code`). Inherited through `extends` / `annotate … as`; undo with `@annotate.reset 'db.writable.create'` in an `annotate` block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 11  | `/meta` type keeps both annotations; forms decide with `writableIn(metadata, "insert" \| "update")` (`false` → read-only, never sent). `@meta.readonly` stays display-only. `validateRows` reports `FIELD_NOT_WRITABLE` under `"reject"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 12  | Update-only + required + no default → SQL insert fails `NOT NULL`. Declare it optional or give it `@db.default*` (unless the store fills it).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Key imports

```ts
import { DbSpace, DbError } from "@atscript/db"; // DbSpace option `unwritable`
import { writableIn, WRITABLE_KEYS } from "@atscript/db/validator"; // browser-safe helpers for forms
```

## References

| Domain      | File                             | When                                                        |
| ----------- | -------------------------------- | ----------------------------------------------------------- |
| Annotations | [annotations.md](annotations.md) | Other `@db.*` field annotations, defaults, update stamps    |
| CRUD        | [crud.md](crud.md)               | Write methods, guards, `validateRows`, error codes          |
| Validation  | [validation.md](validation.md)   | Server-managed fields in the shared validator, form helpers |
| HTTP        | [moost-db.md](moost-db.md)       | Status mapping of `DbError` codes, `/meta`                  |

## See also

- https://db.atscript.dev/api/write-lifecycle

---
outline: deep
---

# Create-only and Update-only Fields

<!--@include: ../_experimental-warning.md-->

Some fields are written in one kind of write only: an order type chosen when the order is created and never changed, an approver that is set later and never at creation. Mark them, and every write path enforces it:

```atscript
@db.table 'orders'
export interface Order {
    @meta.id
    id: number.int

    @db.writable.create
    orderType: string        // set by the insert, never changed after

    @db.writable.update
    approvedBy?: string      // never set by the insert, written by updates

    title: string            // no flag: written both ways
}
```

| Annotation            | Insert      | Patch / replace                              |
| --------------------- | ----------- | -------------------------------------------- |
| `@db.writable.create` | written     | not written — the row keeps its stored value |
| `@db.writable.update` | not written | written                                      |
| neither               | written     | written                                      |

"Insert" is `insertOne`, `insertMany` and HTTP `POST`; "patch" is `updateOne`, `bulkUpdate`, `updateMany` and HTTP `PATCH`; "replace" is `replaceOne`, `bulkReplace`, `replaceMany` and HTTP `PUT`. Nested writes follow the flags of each related table, and writes through a [writable view](/views/writable-views) follow its table's.

## Dropped or refused: `unwritable` {#unwritable}

What a write does with a field it may not set is chosen once per space:

```typescript
import { DbSpace } from "@atscript/db";

const db = new DbSpace(() => new PostgresAdapter(driver), {
  unwritable: "reject", // default: "strip"
});
```

- **`"strip"`** (default) — the field is dropped and the rest of the write proceeds. A patch left with nothing to write behaves exactly as if sent empty: without `$cas` it changes nothing; with `$cas` it is a [versioned touch](/api/versioning#versioned-touch), refused with `NOT_SUPPORTED` on a [version-token](/api/versioning#version-token) table.
- **`"reject"`** — the write is refused before anything is written (a nested patch or replace of a related row refuses inside the write's transaction): `DbError("FIELD_NOT_WRITABLE")`, HTTP 400 in moost-db. There is one entry per field, at its path (`[i].<field>` in a batch), with `params: { field, write }` (`write` is `"insert"` or `"update"`):

```json
{
  "statusCode": 400,
  "code": "FIELD_NOT_WRITABLE",
  "message": "Field \"orderType\" is set on create only (@db.writable.create) — an update cannot write it",
  "errors": [
    {
      "path": "orderType",
      "message": "Field \"orderType\" is set on create only (@db.writable.create) — an update cannot write it",
      "code": "FIELD_NOT_WRITABLE",
      "params": { "field": "orderType", "write": "update" }
    }
  ]
}
```

A form can show the entry at its field like a validation error. The mode applies to every table of the space; there is no per-table or per-field setting, and any other value throws. A table built without a `DbSpace` strips. `createAdapter()` builds its space with the default; to reject, build the space yourself.

## What each write does

- **Insert** — a `@db.writable.update` value is dropped (or refused); a `null` is no value and is always dropped, so a create form may send its empty fields. A `@db.default*` still fills the column. The insert validator — on the server, in [`@atscript/db-client`](/http/client#validation) and in forms — never requires the field, whatever its type says.
- **Patch** — a `@db.writable.create` value is dropped (or refused): a plain value, a field operator (`$inc`, `$mul`, …) or an array operator (`$insert`, `$remove`, …) alike.
- **Replace** — a `@db.writable.create` value is dropped (or refused), and the row keeps its stored value; a replace may leave the field out even when its type requires it. On a create-only object field every column of the object is kept.
- **The key a patch finds its row by is no write.** `updateOne({ code: "A-1", title: "x" })` on a table whose unique key `code` is create-only finds the row by `code` and writes `title`. With the primary key in the payload, `code` is a write and is dropped (or refused). A replace always finds its row by the primary key.
- **Nested writes** — a row a nested write inserts is checked before anything is written. A nested object of a `@db.rel.to` relation sets the foreign key it links by: on an insert, one linked by an update-only key is dropped (or refused at the key); on a replace, one linked by a create-only key may name only the row the stored key references (the related row sent back as read) — one naming another row is dropped (or refused at the key). The keys compare as the database compares them, as on a patch: under a case-insensitive collation an object naming `"ABC"` names the stored `"abc"`. The foreign key a nested patch or replace pins a `@db.rel.from` child to its parent by is no write. A nested insert sets it: a `@db.rel.from` relation whose foreign key is update-only takes no nested insert — `FIELD_NOT_WRITABLE` at the relation, in both modes.
- **Server code** — a value a [write guard](/api/crud#write-guards) sets for a field the write may not set is dropped in both modes, never refused: a create-only one on a patch or replace, an update-only one on an insert, a nested object on a replace that names another row than its create-only key references. The caller's values are checked before the guard runs. Values a moost-db [`onWrite`](/http/customization#onwrite) hook returns are the request's: they follow `unwritable`.
- **The SDK's own writes are not gated.** `@db.rel.onDelete 'setNull'` and `'setDefault'` set a create-only foreign key when the parent is deleted, and [`rewriteRowsStep`](/sync/programmatic#rewrite-rows) rewrites create-only fields, in both modes and on every adapter.
- **`validateRows`** checks rows as the write would: with `"reject"` a field the write may not set is reported with code `FIELD_NOT_WRITABLE`.

## Rules

The compiler checks where the flags go:

| Rule                                                                                                                                                    | Why                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| A top-level field of the table — not inside a nested object, an array element, a JSON value or a nested entry of an `annotate` block (`address.street`) | The flag is about a column the row keeps |
| Not both on one field                                                                                                                                   | No write could set it — use neither      |
| Not on the primary key or the `@db.column.version` field                                                                                                | Their lifecycle is fixed                 |
| `@db.writable.create`: not on a `@db.onUpdate.now` / `.inc` field (`number.timestamp.updated`)                                                          | The server writes it on every update     |
| Not on a `number.timestamp.created` field; `@db.writable.update` not on a `@db.onUpdate.inc` counter                                                    | The caller never writes it — use neither |
| Not on a `@db.column.derived` field, a navigation field or a view's own field                                                                           | They are never written                   |

A `@db.writable.update` field that takes no `null` and has no `@db.default*` is a compiler **warning**: the insert leaves the column out, and a SQL database refuses the row. Make the field optional or give it a default.

There is no bare `@db.writable`: a field without a flag is already written both ways. A type used as a nested object that carries a flag (an interface `Address` with a create-only field, used as `address: Address`) is refused when the table is built.

Like other `@db.*` field annotations, the flags do not travel across [field refs](/adapters/annotations#annotations-never-travel-across-field-refs): `code: Order.code` in another type does not inherit them. A field inherited through `extends` or an `annotate … as` copy keeps them; remove one there with `@annotate.reset`:

```atscript
export annotate Order as OrderImport {
    @annotate.reset 'db.writable.create'
    orderType
}
```

## Forms and `/meta`

The [`/meta`](/http/crud#get-meta) type keeps both annotations on each field. To decide per form, read them with `writableIn(metadata, write)` from `@atscript/db/validator`: `false` when the field is `@db.writable.update` and `write` is `"insert"`, or `@db.writable.create` and `write` is `"update"` — render it read-only there and leave it out of the payload. `WRITABLE_KEYS` holds the two annotation names.

```typescript
import { writableIn } from "@atscript/db/validator";
import { Order } from "./order.as";

const orderType = Order.type.props.get("orderType")!; // a `/meta` type's fields read the same way
writableIn(orderType.metadata, "insert"); // true — a create form edits it
writableIn(orderType.metadata, "update"); // false — read-only on an edit form, never sent
```

A field without either flag is writable both ways. `@meta.readonly` keeps its display-only meaning; it does not change what a write accepts.

## DOs and DON'Ts

- **Do** declare an update-only field optional, or give it a `@db.default*`: an insert never sets it, so a required column without a default fails the insert on SQL (`NOT NULL`) — unless the store fills it.
- **Do** keep the default `"strip"` when clients send whole rows back (a row read, edited and saved): the create-only values ride along and are dropped. Use `"reject"` when a client that sends one should hear about it.
- **Don't** rely on the flags for writes outside atscript-db (raw SQL, other clients).

## Next Steps

- [Defaults & Generated Values](/api/defaults) — values the database fills, timestamps the server sets on update
- [CRUD Operations](/api/crud) — the write methods and their errors
- [Annotations Reference](/adapters/annotations#write-lifecycle) — every `@db.*` annotation

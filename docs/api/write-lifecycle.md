---
description: "Fields that only the insert sets, or only a later update: ignore or refuse the value in every other write."
---

# Create-Only and Update-Only Fields

Some fields belong to one moment. The sales channel of an order is known when it is created and never changes. Who approved it is known only later:

```atscript
// src/shop.as
@db.table 'orders'
export interface Order {
    @meta.id
    @db.default.increment
    id: number

    total: number

    @db.writable.create
    channel: 'web' | 'phone'

    @db.writable.update
    approvedBy?: string
}
```

```ts
await orders.insertOne({ total: 24, channel: "web", approvedBy: "Eve" });
// { id: 1, total: 24, channel: "web", approvedBy: null }

await orders.updateOne({ id: 1, channel: "phone", approvedBy: "Eve" });
// { id: 1, total: 24, channel: "web", approvedBy: "Eve" }
```

| Annotation            | Insert                               | Update and replace                   |
| --------------------- | ------------------------------------ | ------------------------------------ |
| `@db.writable.create` | written                              | not written, the row keeps its value |
| `@db.writable.update` | not written, a default is still used | written                              |
| none                  | written                              | written                              |

The rule holds for every way to write: one row or many, [related rows](/relations/deep-operations), [writable views](/views/writable-views) and the REST API.

A replace may leave out a create-only field, although it is required.

## Ignore or refuse {#unwritable}

By default a value that may not be written is left out, and the rest is written. That is right for clients that read a row, change something and send the whole row back.

If the client should get an error instead, set `unwritable` for all tables of the database:

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db");

export const db = new DbSpace(() => new SqliteAdapter(driver), {
  unwritable: "reject", // the default is "strip"
  onClose: () => driver.close(),
});
```

Now the update above throws a `DbError` before anything is written, and [`validateRows()`](/api/validation) reports the field. Over HTTP it is a `400`:

```json
{
  "statusCode": 400,
  "code": "FIELD_NOT_WRITABLE",
  "message": "Field \"channel\" is set on create only (@db.writable.create) — an update cannot write it",
  "errors": [
    {
      "path": "channel",
      "message": "Field \"channel\" is set on create only (@db.writable.create) — an update cannot write it",
      "code": "FIELD_NOT_WRITABLE",
      "params": { "field": "channel", "write": "update" }
    }
  ]
}
```

`null` for an update-only field in an insert is never an error, because forms send their empty fields.

## Rules {#rules}

- The field stands at the top of the table, not in a nested object.
- It cannot have both annotations.
- They are not possible on fields that already have a rule of their own: the primary key, the version, `number.timestamp.created`, `@db.onUpdate.inc`, derived columns and relations. `@db.writable.create` cannot be on a `number.timestamp.updated` field.
- **Make an update-only field optional, or give it a default.** An insert never sets it, and a SQL database refuses an empty required column. The compiler warns you.

The compiler reports all of these. The annotations are kept by `extends` and by a copy with `annotate … as`. Remove one there with [`@annotate.reset`](https://atscript.dev/packages/typescript/remove-annotations):

```atscript
export annotate Order as OrderImport {
    @annotate.reset 'db.writable.create'
    channel
}
```

## Special cases

- **Nothing left to write.** If an update contains only fields that are left out, it changes nothing. With [`$cas`](/api/versioning) it still raises the version.
- **A key that finds the row** is not a write. If `code` is unique and create-only, `updateOne({ code: "A-1", total: 30 })` finds the row by its code. If the payload also has the primary key, `code` counts as a write.
- **Foreign keys.** The object of a related row sets the key. For a create-only key, `replaceOne({ id: 1, customer: { … } })` may name only the customer that the order has already. For an update-only key, an insert cannot bring the related row along.
- **Your own guard.** A value that a [write guard](/api/write-guards) sets for such a field is left out, also with `"reject"`.
- **What the library itself writes** is not limited: `@db.rel.onDelete 'setNull'` empties a create-only key, and [data steps](/sync/data-steps) of a sync may rewrite the field.
- **Other programs** and your own SQL can write the field. The database knows nothing about the rule.

## Forms {#forms-and-meta}

`writableIn()` says whether a form should offer a field. It reads the annotations of the model, on the server or from [`/meta`](/http/meta):

```ts
import { writableIn } from "@atscript/db/validator";
import { Order } from "./shop.as.js";

const channel = Order.type.props.get("channel")!;

writableIn(channel.metadata, "insert"); // true
writableIn(channel.metadata, "update"); // false: show it, but do not let the user change it
```

Forms of [Atscript UI](https://ui.atscript.dev/forms/optional-fields#read-only) do this by themselves. `@meta.readonly` is only a hint for the display. It does not change what a write accepts.

## Next steps

- [Update Time and Change Counter](/api/update-stamps): fields that no client can set
- [Replace a Row](/api/replace): keep single fields in a replace
- [Write-Only Fields](/http/write-only): fields that can be written, but not read

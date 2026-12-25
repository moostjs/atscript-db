# encryption (`@db.encrypted`)

AES-256-GCM in the core layer before the adapter sees the value, decrypted on read. Works on every adapter.

```atscript
@db.encrypted
apiToken?: string
@db.encrypted
login?: { user: string, password: string }   // any JSON type: stored as ONE encrypted text
```

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db"); // createAdapter() takes no space options
const db = new DbSpace(() => new SqliteAdapter(driver), {
  onClose: () => driver.close(),
  encryption: {
    defaultKeyId: "k2", // used for every write
    keys: { k1: process.env.DB_KEY_1!, k2: process.env.DB_KEY_2! },
  },
});
```

Keys: 32 bytes as `Uint8Array` / `Buffer`, base64, 64 hex digits or 32 characters. `resolveKey: async (keyId) => key` for KMS / Vault: asked once per key at its first use. `onUnencrypted`: `"error"` (default) or `"passthrough"`.

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | No `encryption` option → `ENC_CONFIG_MISSING` at first use and at sync. **`asc db sync` needs the keys too**: `db` as a function that returns your `DbSpace` ([schema-sync.md](schema-sync.md)).                                                                                                                                                                                             |
| 2   | A bad key in `keys` → `ENC_KEY_INVALID` when the space is created; a bad key from `resolveKey` → at its first use.                                                                                                                                                                                                                                                                           |
| 3   | No filter (`$exists`, `null` too) → `ENC_FIELD_FILTER`; no `$sort` → `ENC_FIELD_SORT`; no group / total → `ENC_FIELD_AGG`; `$inc` / list operators → `ENC_FIELD_PATCH_OP` or a validation error; a part in `$select` → `FIELD_ENCRYPTED`, select the whole field. All 400. Send the whole value to change it.                                                                                |
| 4   | Compiler refuses it with: primary / foreign keys and their targets, version, every index / search annotation / `searchable` (also inside an encrypted object and on a view field over it), `@db.default.increment` / `.now` / `.store`, `@db.onUpdate.*` (so `number.timestamp.created` / `.updated`), `@db.mongo.search.dynamic` on the collection. `@db.default 'x'` and `.uuid` are fine. |
| 5   | **HTTP returns the plain value.** Hide it with `@db.writeOnly` / `hasField`. `/meta`: `encrypted: true`, `filterable: false`, `sortable: false`.                                                                                                                                                                                                                                             |
| 6   | A view field over it is encrypted too ([tables-and-views.md § Read seals](tables-and-views.md#read-seals)).                                                                                                                                                                                                                                                                                  |
| 7   | Not decryptable (changed value, unknown key) → `ENC_DECRYPT_FAILED`, HTTP 500; table, field and key name in the server log. A value COPIED from another row or field decrypts without an error. `null` stays `NULL`; a literal `@db.default` stands in the table definition as plain text.                                                                                                   |
| 8   | Do not combine with MongoDB client-side encryption on one field.                                                                                                                                                                                                                                                                                                                             |

To find rows by such a value, store something searchable next to it (last four digits).

## Change the key

Give the new key to ALL servers first, then make it `defaultKeyId`, keep the old one. Rows get the new key at their next write; to do it now, write every row once: `updateOne({ id, apiToken: row.apiToken })`. The loop overwrites changes made meanwhile: stop the app or send `$cas`. Remove the old key only when no value uses it.

## Encrypt a field that has data

Sync does not encrypt stored values, and refuses to put `@db.encrypted` on an OBJECT (or list) that has data. For every type:

1. Add a second OPTIONAL field with `@db.encrypted`, sync (SQL refuses a required one while there are rows).
2. Copy the values row by row with `updateOne`.
3. Remove the old field, sync again.

A **text** field can keep its name: add the annotation, run with `onUnencrypted: "passthrough"`, write every row once, remove the option (a plain value is then `ENC_NOT_ENCRYPTED`).

Docs: https://db.atscript.dev/api/encryption

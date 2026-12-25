---
description: "Encrypt single fields before they reach the database: keys, key rotation, existing data, and what encrypted fields cannot do."
---

# Encrypt Fields

A field with `@db.encrypted` is stored encrypted and read decrypted. Your code sees the plain value; a dump or a backup of the database does not contain it. Use it for API keys, passwords of other services and personal data. It works on every database.

```atscript
// src/supplier.as
@db.table 'suppliers'
export interface Supplier {
    @meta.id
    id: number

    name: string

    @db.encrypted
    apiKey?: string

    @db.encrypted
    login?: {
        user: string
        password: string
    }
}
```

The keys go into the options of the `DbSpace`:

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { Supplier } from "./supplier.as.js";

const driver = new BetterSqlite3Driver("./shop.db");

export const db = new DbSpace(() => new SqliteAdapter(driver), {
  onClose: () => driver.close(),
  encryption: {
    defaultKeyId: "k1",
    keys: { k1: process.env.DB_KEY_1! },
  },
});

const suppliers = db.getTable(Supplier);
await suppliers.insertOne({ id: 1, name: "Tea Import", apiKey: "secret" });
await suppliers.findById(1); // { id: 1, name: "Tea Import", apiKey: "secret", login: null }
```

The column holds a text such as `aes1$k1$UFwP9C…`. Every write uses a new random start value, so the same plain value never looks the same twice. The method is AES-256-GCM. An object or a list is one encrypted text. An empty field stays `NULL`.

Any type that fits into JSON can be encrypted. The type still decides what a write accepts.

## Keys

Create a key of 32 bytes, for example with:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

| Option          | Meaning                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `defaultKeyId`  | the key for everything that is written now                                                                                                             |
| `keys`          | all keys by name: a `Uint8Array` or `Buffer` of 32 bytes, base64, 64 hex digits, or a text of 32 characters. Names may use letters, digits and `_ . -` |
| `resolveKey`    | a function that gets the name and returns the key, for a key service. Each key is asked for once, at its first use                                     |
| `onUnencrypted` | what a read does with a value that is not encrypted: `"error"` (default) or `"passthrough"`                                                            |

Without the `encryption` option, every use of a table with encrypted fields fails with `ENC_CONFIG_MISSING`. This includes `asc db sync`, which needs [a connection of your own](/sync/configuration#your-own-connection) with the keys. A key of the wrong size in `keys` fails when you create the `DbSpace`, with `ENC_KEY_INVALID`; a key from `resolveKey` fails at its first use.

With AWS KMS, store the key itself encrypted, and let KMS decrypt it:

```ts
import { DecryptCommand, KMSClient } from "@aws-sdk/client-kms";

const kms = new KMSClient({});

const encryption = {
  defaultKeyId: "k1",
  resolveKey: async (keyId: string) => {
    const CiphertextBlob = Buffer.from(process.env[`DB_KEY_${keyId}`]!, "base64");
    const { Plaintext } = await kms.send(new DecryptCommand({ CiphertextBlob }));
    return Plaintext!; // 32 bytes
  },
};
```

## What it protects, and what not

It protects against people who read the files, the backups or the tables of the database.

- **It does not hide the field in your REST API.** Responses contain the plain value. To hide it, see [Hide Fields](/http/field-access) or make it [write-only](/http/write-only).
- It does not help when somebody controls your app: the keys are in its memory.
- A changed value is noticed, and the read fails with `ENC_DECRYPT_FAILED`. A value that somebody **copies from another row or field** is not noticed: it decrypts without an error.
- The value of a fixed `@db.default` stands in the definition of the table as plain text.
- Do not also use the client-side encryption of MongoDB for the same field: the value would be encrypted twice.

## What you cannot do with an encrypted field {#limits}

The database sees only the encrypted text, so it cannot compare it:

| You try to                                     | Error                                      |
| ---------------------------------------------- | ------------------------------------------ |
| filter by it, also with `$exists` or `null`    | `ENC_FIELD_FILTER`                         |
| sort by it                                     | `ENC_FIELD_SORT`                           |
| group by it or calculate a total               | `ENC_FIELD_AGG`                            |
| change a part with `$inc` or an array operator | `ENC_FIELD_PATCH_OP` or a validation error |
| read a part, `$select: ["login.user"]`         | `INVALID_QUERY`: select `login`            |

All of them are a `400` over HTTP. An update always sends the whole value: `{ id: 1, login: { user, password } }`.

The compiler refuses `@db.encrypted` together with

- the primary key, foreign keys and fields they point to, the version field,
- every index, search and `@db.column.searchable`, also on a field inside an encrypted object,
- `@db.default.increment`, `.now` and `.store`, `@db.onUpdate.*`, and so the types `number.timestamp.created` and `.updated`.

To find a row by such a value, store something next to it that you can search for, for example the last four digits.

When a value cannot be decrypted, or the keys are missing, the REST API answers a `500` without details. The table, the field and the name of the key are in the log of the server.

## Change the key {#key-rotation}

Add the new key, make it the default, and **keep the old one**:

```ts
const encryption = {
  defaultKeyId: "k2",
  keys: { k1: process.env.DB_KEY_1!, k2: process.env.DB_KEY_2! },
};
```

If several servers run your app, give the new key to all of them first, and make it the default afterwards. Otherwise a server without it cannot read the new values.

Each value knows the name of its key, so old rows can still be read. They get the new key when they are written the next time. To do that now, write every row once:

```ts
const rows = await suppliers.findMany({ controls: { $select: ["id", "apiKey", "login"] } });
for (const { id, apiKey, login } of rows) {
  await suppliers.updateOne({ id, apiKey, login });
}
```

::: warning Nobody else may write these rows meanwhile
The loop writes back what it has read. If somebody changes a key or a login in between, their change is lost. Run it while the app is stopped, or read the [version](/api/versioning) of each row too and send it in `$cas`.
:::

Remove the old key only when no value uses it, otherwise these rows fail with `ENC_DECRYPT_FAILED`.

## Encrypt a field that has data {#existing-data}

Sync does not encrypt values that are stored already. This way works for every type:

1. Add a second field, for example `secretLogin?`, with `@db.encrypted`, and [sync](/sync/).
2. Copy the values: `updateOne({ id: row.id, secretLogin: row.login })` for every row. The warning above holds here too.
3. Remove the old field from the model, and sync again. This deletes the plain values.

Make the new field optional, because the rows have no value for it yet. SQL databases refuse a required one while the table has rows. On every database, sync also refuses to put `@db.encrypted` on an **object** that has data.

A **text** field can keep its name:

1. Add `@db.encrypted`, sync, and start the app with `onUnencrypted: "passthrough"`. Plain values are returned as they are.
2. Write every row once, as in the loop above.
3. Remove the option. From now on, a plain value in the column is an error, `ENC_NOT_ENCRYPTED`.

Backups from before still contain the plain values.

## Next steps

- [Write-Only Fields](/http/write-only): values that no client can read
- [Handle Errors](/api/db-errors)
- [Connect the Command](/sync/configuration#your-own-connection): keys for `asc db sync`

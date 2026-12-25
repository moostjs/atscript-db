---
description: "Support @db.column.version in your adapter: raise the counter with every write, compare it for $cas, or pass on the versions of a remote store."
---

# Row Versions

A table can have a [version](/api/versioning), a number that goes up with every write. With `$cas`, a write happens only if the version is still the one that the caller has read. Your adapter does both, in the statement that writes the row.

::: warning Nothing fails if you forget it
An adapter that ignores the version writes the row and reports success. Two users then overwrite each other's changes without a message.
:::

## The counter {#versioned-tables}

`this._table.versionColumnPhysical` is the name of the column, or `undefined` if the table has none. The column is never in `data`.

| Call                                                   | What to do                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `insertOne`, `insertMany`                              | store `0`                                                                      |
| `updateOne`, `updateMany`, `replaceOne`, `replaceMany` | add 1, in the same statement                                                   |
| `updateOne`, `replaceOne` with `expectedVersion`       | write only if the version is equal. If not, return `matchedCount: 0`           |
| `updateOne`, `updateMany` with `opts.keepVersion`      | do **not** add 1: the caller changed only [exempt fields](/api/version-exempt) |

In SQL, this is one statement:

```sql
UPDATE "orders" SET "note" = ?, "version" = "version" + 1 WHERE "id" = ? AND "version" = ?
```

`buildUpdate` writes it. `_versionColumnFor()` returns the column to raise, or `undefined` if the version must stay:

```ts
const versionColumn = this._versionColumnFor(opts, expectedVersion);
buildUpdate(dialect, table, data, where, undefined, ops, versionColumn, expectedVersion);
```

- **Never read the version first and write afterwards.** Between the two, somebody else can write.
- **`data` can be empty.** This is a [touch](/api/version-touch): the version goes up and nothing else changes. So do not skip an update without columns.
- **The `0` of an insert** comes from the database if your `ensureTable` writes a `DEFAULT`: the field has the default `"0"`. Without defaults in the database, add it to the row yourself.
- **Use `versionColumnPhysical`, not `versionColumn`.** The second one is the name in the model, and differs if the field has a `@db.column`.

## Versions of a remote store {#version-tokens}

Some services give each record a version of their own, for example an `ETag`. Then a model can declare the field as a [token](/api/version-tokens), a text. Allow it with one method:

```ts
  override supportsVersionTokens() {
    return true;
  }
```

Without it, every use of such a table fails with an error that names your adapter.

- **`this._table.versionToken` is `true`** for these tables, and `_versionColumnFor()` returns `undefined`: there is nothing to raise.
- **Your store must change the token with every write**, also with `updateMany` and `replaceMany`.
- **Return the token with every row that you read**, and fill it in after an insert.
- **`expectedVersion` is a text.** Send it with the request, for example as `If-Match`. If the store refuses it, return `{ matchedCount: 0, modifiedCount: 0 }`, not an error.
- A write without `$cas` and a delete have no token. Send what your store wants then, for example `If-Match: *`.

## Next steps

- [Writes](./writes)
- [Patches](./patches)

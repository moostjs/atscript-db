# versioning (optimistic concurrency)

```atscript
@db.table 'users'
export interface User {
    @meta.id
    id: string
    name: string
    backupCodes: string[]
    @db.column.version
    version: number.int
}
```

```ts
const result = await users.updateOne({ id, name: "Ann", $cas: { version: row.version } });
if (result.matchedCount === 0) {
  // the row is gone OR somebody changed it: read again
}
```

Use it when the next state depends on the state that was read (single-use codes, status changes, a list written whole). Pure counters: `$inc`. Last write wins: leave `$cas` out.

## The field

- One per table (inherited ones count), a required number, best `number.int`; `long` is refused. Starts at 0, also for existing rows after sync.
- Every write raises it by 1, with or without `$cas`; the exceptions are in the tables below.
- **Never write it**: leave it out of inserts (nested ones too); a set value or operator → `VERSION_COLUMN_WRITE`. Before you send back a row you read, take `version` out and put it into `$cas`.
- `$cas`, bodies and rows use the FIELD name, not a `@db.column` name.
- SQL of your own does not raise it: do it in the same statement, or add a trigger.

| Call                        | `$cas`                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `updateOne`, `replaceOne`   | yes, together with `$inc` and list operators in one statement                                    |
| `bulkUpdate`, `bulkReplace` | per row; stale rows are SKIPPED without an error: compare `matchedCount` with the number of rows |
| `updateMany`                | refused (`INVALID_QUERY`); raises each row's version                                             |
| `deleteOne`, `deleteMany`   | none: `deleteMany({ id, version })`                                                              |

## `withOptimisticRetry` — the retry helper

```ts
import { withOptimisticRetry, CasExhaustedError } from "@atscript/db";

let used = false;
await withOptimisticRetry(users, { id }, (row) => {
  used = row.backupCodes.includes(code); // set ANEW in every attempt, never `if (…) used = true`
  if (!used) return {};
  return { backupCodes: row.backupCodes.filter((c) => c !== code) };
});
return used;
```

- Reads the row by the filter, calls your function, writes with `$cas`, starts over on a mismatch. The function may run several times (no mails, no other writes) and may be async. `row` has the row type of the table.
- `undefined` / `{}` → nothing is written. A throw ends the loop and comes out.
- Options: `maxAttempts` (5), `delay(attempt)`, and the options of `updateOne` (`guard`, `check`, …; their errors are not retried). A rule over a `merge` object belongs in `check`, which sees the merged row.
- `CasExhaustedError` (`CAS_EXHAUSTED`; `attempts`, `lastSeenVersion`) after the last attempt; missing row → `NOT_FOUND`; table without a version → `INVALID_QUERY`.

## Touch: raise a version without a change

| Call                                           |                                                                                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `updateOne({ id, $cas: { version } })`         | checks and raises; inside a transaction it also keeps other writers of the row out until the end (parent of changed children)      |
| `updateOne({ id })`, `updateMany(filter, {})`  | writes nothing, raises nothing, locks nothing                                                                                      |
| `touchMany([{ id, version }, …], { require })` | `"all"` (default): `CasMismatchError` (`CAS_MISMATCH`, 409, `matched` / `expected`) and nothing raised; `"any"`: raises the others |

- `touchMany` keys = primary key + version, nothing else; a unique key, a duplicate or another field → `INVALID_QUERY`. No guard, no REST request. SQL Server: at most 419 rows per call with a key of four fields, 349 with five. On memory / MongoDB without a replica set some versions can stay raised.
- A touch sets `@db.onUpdate.*` fields too.
- Every touch makes the version of all other readers old: never submit an unchanged form with its version.

## Version-exempt fields

`@db.column.version.exempt` on counters, scores, caches that must not invalidate editors:

| Write                                                                 | Version         |
| --------------------------------------------------------------------- | --------------- |
| patch of only exempt fields, no `$cas` (also per row of `updateMany`) | stays           |
| the same with `$cas`                                                  | checked, raised |
| any other field in the patch; every replace; every touch              | raised          |

- On simple fields, foreign keys, lists, `@db.json` / `@db.encrypted`, objects (then all fields; in a `merge` object the sent fields decide, in a replaced one all must be exempt). Not on the key, the version, relations, computed fields, inside JSON or lists of objects (compile error).
- The version then does not stand for the whole row: no cache key, no `ETag`. `@db.onUpdate.inc` counts every write.
- `modifiedCount` can be 0 for an unchanged value: use `matchedCount`.

## Version tokens

`@db.column.version` + `@db.column.version.token` on a `string`: the version comes from the store behind a custom adapter with `supportsVersionTokens()` (e.g. an `ETag`). The bundled adapters refuse such a table. `$cas` takes a non-empty text; a write does not answer the new token: read again. Touches, `touchMany`, a patch that writes no column of the row (relation data only) → `NOT_SUPPORTED`. No default, no exempt fields (compile errors). Deletes cannot check it.

## HTTP

PATCH / PUT lift `version` in the body to `$cas`; stale → `409 { code, kind: "version_mismatch", currentVersion }`, missing row → 404. Contract → [moost-db.md](moost-db.md#optimistic-concurrency-over-http).

### Handling 409

```ts
import { VersionMismatchError } from "@atscript/db-client";
try {
  await users.update({ id, name: "X", version: row.version }); // or $cas: { version }
} catch (e) {
  if (!(e instanceof VersionMismatchError)) throw e;
  // read the row again, e.currentVersion is the stored version
}
```

Without the client: `status === 409 && body.kind === "version_mismatch"`.

## Limitations

- Bulk answers do not say which rows were stale: read them again or write one by one.
- No timestamp, hash or per-field versions. Holding a row instead → [locking reads](crud.md#locking-reads--isolation).

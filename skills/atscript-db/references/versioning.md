# versioning (optimistic concurrency)

First-class optimistic concurrency control (OCC) for read-modify-write workflows. Use `$cas` to make any update conditional on the row's current version; the adapter auto-bumps the version on every successful write.

**TL;DR.** Annotate a column with `@db.column.version`. Pass `$cas: { version: row.version }` in `updateOne` / `replaceOne` / `bulkUpdate` payloads. On mismatch you get `matchedCount: 0` (no throw); retry. Over HTTP, include `version` in PATCH/PUT body — controller auto-lifts it to `$cas` and returns `409` with `currentVersion` on conflict.

## When to use it

Reach for `$cas` whenever the next state depends on the current state and a concurrent writer could win the race in between:

- Single-use credentials (backup codes, magic-link tokens) — two consumers must not both succeed.
- Appending to a JSON / array column (`mfa.methods[]`, `trustedDevices[]`) — concurrent appenders must not lose each other's entries.
- State-machine transitions stored in a row column (`status: 'pending' -> 'confirmed'`).
- Inventory decrement with business rules that `$inc(-1)` alone can't enforce (no go-below-zero).

For pure counters use `$inc` ([patch.md](./patch.md#field-ops)) — it's atomic without a version. For "last write wins" (display name, profile bio) just skip `$cas` entirely.

## The annotation

```atscript
@db.table 'users'
interface User {
    @meta.id
    @db.default.uuid
    id: string
    name: string
    @db.column.version
    version: number.int      // server-managed; integer; non-optional; at most one per table
}
```

Constraints:

- Field type MUST resolve to `int` (SQL `INTEGER`, Mongo `Number`) — or a `string` WITH `@db.column.version.token` (§ Version tokens). A bare `@db.column.version` on a string = compile error naming the modifier.
- At most one version column per table (an inherited one counts; two inherited from two bases → error on the table's `@db.table`).
- Field must be non-optional. Schema sync emits `NOT NULL DEFAULT 0`; existing rows backfill to `0` automatically on `ALTER TABLE`.
- `@db.column 'row_version'` renames ONLY the stored column. `$cas` key, write bodies, rows read back, `table.versionColumn` and `/meta.versionColumn` all use the FIELD name (`version`); don't key anything on the column name.

The field appears in `findOne` / `findMany` results like any other column. Clients are expected to round-trip it back on writes.

## Version-exempt fields

`@db.column.version.exempt` marks derived / reporting fields (scores, counters, caches) so background refreshes do not invalidate versions held by editors:

```atscript
@db.column.version
version: number.int
@db.column.version.exempt
score: number
```

Rule (decided in core from the schema + the payload keys, never per call): a patch that writes ONLY exempt fields and carries no `$cas` leaves the version unchanged and adds no version predicate; any non-exempt field in it bumps as usual.

| Operation                                                      | Bump                     |
| -------------------------------------------------------------- | ------------------------ |
| `updateOne` / `bulkUpdate` item, only exempt fields, no `$cas` | no                       |
| same, WITH `$cas`                                              | yes (check + bump)       |
| `updateMany`, only exempt fields                               | no (every matched row)   |
| any non-exempt field                                           | yes                      |
| `replaceOne` / `bulkReplace` / `replaceMany` / PUT             | always                   |
| `touchMany`, PK-only `$cas` touch                              | always                   |
| empty patch, no `$cas`                                         | no statement (unchanged) |

- Field ops (`{ hits: $inc(1) }`) and array ops on an exempt array are exempt writes. Marking an object covers every nested field; an object whose fields are all exempt counts as exempt (keeps a replace-strategy write exempt). In a `merge` object only the supplied children count; a partly exempt replace-strategy object bumps (null-fill of siblings).
- Allowed on scalars, `@db.encrypted`, `@db.json` (whole column), arrays (whole array), FK columns, `@db.default*`, objects. Compile errors (mirrored at runtime): on the version field, `@meta.id`, nav fields, below `@db.json` / inside an array of objects, with `@db.column.derived`. Warnings: table without `@db.column.version` (declared or inherited), `@db.ignore` field.
- HTTP: PATCH without `version` and only exempt fields → no bump; with `version` → `$cas` (check + bump); PUT always bumps. Not exposed in `/meta`.
- The version is then NOT a whole-row change token (exempt-only refreshes keep it) — do not use it as a whole-row cache key / ETag.
- `modifiedCount` can be `0` (MySQL / Mongo) for an exempt write of unchanged values; use `matchedCount` to see whether the row was found.
- `table.versionExemptFields` lists exempt paths. Not part of the schema hash (no sync). Concurrent array ops on the generic path are read-modify-write (can lose an update without `$cas`).

## Version tokens

For a store that issues its own row version (e.g. an HTTP entity tag): the version column holds that opaque string.

```atscript
@db.column.version
@db.column.version.token
etag: string
```

| #   | Rule                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Needs an adapter with `supportsVersionTokens()` → `true`. Bundled adapters return `false` → the table throws on every use (`… is a @db.column.version.token; the … adapter does not support version tokens`).                                                                            |
| 2   | The STORE moves the token on every successful write (adapter contract). Core: no `0` default, no bump; insert leaves it out.                                                                                                                                                             |
| 3   | `$cas: { etag: '<token>' }` — non-empty string; else `INVALID_QUERY` (`must be a non-empty string (a version token)`). `bulkUpdate`, `replaceOne`, `withOptimisticRetry`, HTTP auto-lift, db-client lift all work.                                                                       |
| 4   | An INTEGER version column still refuses a string `$cas` at run time (`TDbCas` is typed `number \| string`).                                                                                                                                                                              |
| 5   | Mismatch = `matchedCount: 0`; HTTP 409 with `currentVersion` = current token (string). A write returns no new token — re-read the row.                                                                                                                                                   |
| 6   | A patch writing no column of its row (key, `$cas`, relation data only) and `touchMany` → `DbError("NOT_SUPPORTED")` (400); in `bulkUpdate` before any item is written. Send relation-only edits WITHOUT the parent `$cas` (children carry their own tokens) or replace with nested data. |
| 7   | Compile errors: modifier without `@db.column.version`, non-string field, any `@db.default*` on it, any `@db.column.version.exempt` on the table. Only the last two are also checked at table build.                                                                                      |
| 8   | Not in the schema snapshot (no hash change). No conditional delete; writes without `$cas` / deletes are the adapter's business.                                                                                                                                                          |

## SDK — `$cas` operator

`$cas` is a top-level payload operator (sibling to plain SET fields and `$inc` / `$mul`):

```ts
const row = await users.findOne({ filter: { id } });

const result = await users.updateOne({
  id,
  status: "active",
  $cas: { version: row.version }, // ← opt-in conflict detection
});

if (result.matchedCount === 0) {
  // Either the row doesn't exist OR another writer bumped the version.
  // Re-read and retry, or surface as 409 to the caller.
}
```

**Auto-bump is mandatory.** Every successful write to a versioned table bumps the version column, whether or not `$cas` was supplied. The CAS predicate is what's opt-in — the bump is not. The one exception is a CAS-free patch that writes only `@db.column.version.exempt` fields (see [Version-exempt fields](#version-exempt-fields)).

**Mismatch contract.** `matchedCount === 0` is the only signal. No exception is thrown. `updateOne` / `replaceOne` / `bulkUpdate` follow the same shape.

**`updateMany` never CAS-checks.** A single `expectedVersion` cannot sensibly match N rows. Passing `$cas` to `updateMany` throws. Use `bulkUpdate` with per-item `$cas` for the per-row case:

```ts
await users.bulkUpdate([
  { id: "u1", status: "active", $cas: { version: 7 } }, // updated if v=7
  { id: "u2", status: "active", $cas: { version: 3 } }, // skipped if stale
  { id: "u3", status: "active" }, // no $cas → always wins
]);
// modifiedCount reflects how many actually applied.
```

**Direct writes to the version column are rejected.** Plain SET, `$inc`, or `$mul` targeting the version field throws `DbError("VERSION_COLUMN_WRITE")` at the patch-decomposer layer:

```ts
await users.updateOne({ id, version: 5 }); // throws
await users.updateOne({ id, version: $inc(1) }); // throws
```

This rule applies to every write path (`updateOne`, `updateMany`, `replaceOne`, `bulkUpdate`, `bulkReplace`). Use `$cas` to read the value; let the adapter manage the write.

**Composition with field ops.** `$cas` + `$inc` apply atomically in a single statement:

```ts
await tasks.updateOne({
  id,
  counter: $inc(1),
  $cas: { version: row.version },
});
// SQL: UPDATE … SET counter = counter + 1, version = version + 1 WHERE id = ? AND version = ?
```

## `withOptimisticRetry` — the retry helper

Raw `$cas` works, but typical consumers want a read → mutate → write → retry loop. The helper covers 90% of cases:

```ts
import { withOptimisticRetry, CasExhaustedError } from "@atscript/db";

// Backup-code consumption — must be single-use under concurrency.
try {
  await withOptimisticRetry(
    users,
    { id: userId },
    async (row) => {
      const hashed = await hash(submittedCode);
      if (!row.backupCodes.includes(hashed)) {
        throw new Error("invalid code");
      }
      return {
        backupCodes: row.backupCodes.filter((h) => h !== hashed),
      };
    },
    { maxAttempts: 5 },
  );
} catch (e) {
  if (e instanceof CasExhaustedError) {
    // Contention exceeded maxAttempts — surface as 503 or backoff externally.
  }
  throw e;
}
```

Mechanics:

1. `findOne(filter)` reads the current row (must return a row, else helper throws).
2. Mutator receives the row, returns a patch object.
3. `updateOne` with `$cas: { [versionColumn]: row[versionColumn] }` and the patch.
4. On `matchedCount === 0`, loop. Up to `maxAttempts` (default `5`).
5. Throws `CasExhaustedError` if every attempt loses the race.

The filter argument is a full `FilterExpr` (not just an id) so composite keys and non-id tables work. Mutator may return `undefined` to abort without writing.

Every option other than `maxAttempts` / `delay` is a `TWriteOptions` option (`guard`, `check`, …), passed to the `updateOne` of EVERY attempt. A `check` throw is not retried; it propagates unchanged ([crud.md § Post-write check](crud.md#post-write-check-check)). Cross-field rules on a `@db.patch.strategy 'merge'` block → a `check` (it sees the merged post-image). Do NOT validate a hand-merged `{ ...row, ...patch }` in the mutator — it misses the children a merge keeps. From an HTTP handler of your own → `@UseValidationErrorTransform()` on it, or a refused write answers 500.

For custom retry policies (exponential backoff, jitter, custom logging) just write the loop by hand — `$cas` is a 3-line primitive.

### PK-only `$cas` = versioned touch

| #   | Rule                                                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `updateOne({ ...pk, $cas: { version } })` with no other fields EXECUTES `UPDATE … SET version = version + 1 WHERE pk AND version = ?` — hit `{ 1, 1 }` + bump, stale/missing `{ 0, 0 }`. Use as a row fence inside `withTransaction` (SQL engines take the row lock). |
| 2   | `updateOne({ ...pk })` without `$cas` writes NOTHING: honest existence count `{ 1 \| 0, 0 }`, no bump. `updateMany(filter, {})` → count only, no empty `SET` (batch fence = `touchMany`, below).                                                                      |
| 3   | `withOptimisticRetry` mutator returning `undefined` OR `{}` = explicit no-write → `{ matchedCount: 1, modifiedCount: 0 }`, no bump. Want the fence? Call the touch directly.                                                                                          |
| 4   | Every touch invalidates every other holder's version — never re-submit an unchanged form with its `version`.                                                                                                                                                          |
| 5   | The version column is server-managed on insert/replace at ANY depth (shared validator skip list) — omit it in nested inserts too; a supplied value is stored as a plain number.                                                                                       |

### Batch touch — `touchMany(keys, { require })`

```ts
await orders.touchMany([
  { id: 1, version: 4 },
  { id: 2, version: 0 },
]); // { 2, 2 }, both + 1
await orders.touchMany(keys, { require: "any" }); // bump what matches, honest counts
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Each key = primary key (composite ok; a unique index does NOT identify a key) + the version column, NOTHING else (`INVALID_QUERY` at `[i].<prop>` otherwise; missing PK field → `[i].<pk>`; missing/non-number version → `[i].version`; duplicate PK → `[i]`; non-versioned table → `""`). `undefined`-valued props are ignored. `keys: []` → `{ 0, 0 }`, no statement.                                                                                               |
| 2   | `require: 'all'` (default): ONE count over the whole `$or` FIRST — short → `CasMismatchError` (`DbError`, `code "CAS_MISMATCH"`, `.matched` / `.expected`, `errors[0].path === "$cas"`, message `touchMany: <n> of <m> rows matched — stale or missing rows`) before any write. Then `updateMany({ $or: pairs }, {})` chunks of ≤ 500 inside ONE `withTransaction`; a summed `matchedCount` short of `keys.length` throws the same error — SQL rolls every bump back. |
| 3   | Memory adapter / Mongo standalone: `withTransaction` is a passthrough — the pre-count covers the common stale case; the post-count race window is accepted (documented).                                                                                                                                                                                                                                                                                              |
| 4   | `require: 'any'`: no pre-count, honest summed result.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 5   | No `guard`, no `onWrite`, NOT on the REST surface (add your own route; moost-db maps `CAS_MISMATCH` → 409).                                                                                                                                                                                                                                                                                                                                                           |
| 6   | `updateMany(orFilter, {})` is a no-op that reports the full `matchedCount` — it bumps nothing and takes NO lock. Use `touchMany` as the batch fence.                                                                                                                                                                                                                                                                                                                  |

## HTTP — moost-db auto-lift

`@atscript/moost-db` lifts a body `version` (the field `/meta.versionColumn` names) to `$cas` on PATCH / PUT and answers a stale CAS with `409 { kind: "version_mismatch", currentVersion }` (404 when the row is gone). The wire contract — `/meta.versionColumn`, auto-lift rules, 409 / 404 / 400 bodies, bulk aggregate response — lives in [moost-db.md § Optimistic concurrency over HTTP](moost-db.md#optimistic-concurrency-over-http). Client-side handling below.

### Handling 409

On a 409: re-GET the row, re-apply the change, retry with the fresh `version`.

With `@atscript/db-client`, catch the typed `VersionMismatchError` subclass — the client auto-dispatches it when the response body has `kind: "version_mismatch"`. The client also accepts the SDK shape `update({ id, $cas: { version } })` and lifts it to the wire `version` (`$cas` on `insert()` / on a non-versioned table / disagreeing with `version` → `ClientValidationError` at `$cas` before any request):

```ts
import { VersionMismatchError } from "@atscript/db-client";

try {
  await users.update({ id, name: "X", version: row.version });
} catch (e) {
  if (e instanceof VersionMismatchError) {
    // e.currentVersion is the row's now-stored version — refresh + retry
  } else {
    throw e;
  }
}
```

Without the typed client (raw `fetch`, non-JS clients), discriminate manually on the wire body:

```ts
try {
  await users.update({ id, name: "X", version: row.version });
} catch (e) {
  const err = e as { status?: number; body?: { kind?: string; currentVersion?: number } };
  if (err.status === 409 && err.body?.kind === "version_mismatch") {
    const current = err.body.currentVersion; // refresh + retry against this
  } else {
    throw e;
  }
}
```

## Migration story

OCC is opt-in per table. Tables without `@db.column.version` have no version column and no CAS.

1. Add `@db.column.version version: number.int` to the `.as` file.
2. Run schema sync — column is added with `NOT NULL DEFAULT 0`; existing rows backfill to `0`.
3. Existing call sites that don't pass `$cas` keep working (last-write-wins).
4. Adopt `$cas` / `withOptimisticRetry` at the sites that need it.

No data migration beyond the one column addition.

## Adapter notes

| Adapter                   | Mechanism                                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite / Postgres / MySQL | `UPDATE … SET col=…, version = version + 1 WHERE pk = ? AND version = ?` — single atomic statement.                                                                  |
| MongoDB                   | `updateOne({ _id, version }, { $set: …, $inc: { version: 1 } })`. `replaceOne` uses an aggregation pipeline (`$replaceWith` + `$add`) to keep replace + bump atomic. |

Behavior is identical across adapters from the consumer's perspective. No transactions required — the CAS-predicate is a single statement in every engine.

**MySQL gotcha:** the literal `version` collides with the `VERSION()` function but the SQL builder quotes the identifier with backticks. Don't write raw SQL that references `version` unquoted.

## Limitations

Documented gaps — don't rely on these features:

1. **Per-item conflict disambiguation in bulk responses.** Bulk PATCH / PUT returns aggregate `{ matchedCount, modifiedCount }`. There is no per-item 207 Multi-Status response. If you need per-row conflict reporting, do the calls one at a time.
2. **External writers bypass auto-bump.** Anything that writes to a versioned row outside the adapter (raw SQL migrations, ETL pipelines, ops scripts, replication catchup) will NOT increment the version. A subsequent `$cas`-protected caller will then succeed against a stale state. Install per-engine DB triggers if you need defense-in-depth — atscript-db does not install them.
3. **No timestamp-based, SDK-computed hash, or per-field versioning.** Integer row-version, or a store-issued token (§ Version tokens).
4. **No pessimistic locking in OCC.** `SELECT … FOR UPDATE` is a separate feature: locking reads (`findById(id, { lock: "update" })` inside `withTransaction`) → [crud.md § Locking reads + isolation](./crud.md#locking-reads--isolation).

## See also

- [annotations.md § `@db.column.version`](./annotations.md#dbcolumnversion--optimistic-concurrency) — annotation reference.
- [crud.md § Optimistic concurrency](./crud.md#optimistic-concurrency) — SDK call shapes.
- [moost-db.md § Optimistic concurrency over HTTP](./moost-db.md#optimistic-concurrency-over-http) — canonical HTTP wire contract (auto-lift, 409/404/400, bulk).
- [patch.md § Field ops](./patch.md#field-ops) — composing `$cas` with `$inc` / `$mul`.
- [validation.md § Version column](./validation.md#version-column) — direct-write rejection.
- [testing.md § Testing OCC](./testing.md#testing-occ) — CAS hit/miss test patterns.

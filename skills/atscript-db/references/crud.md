# crud

Signatures on `AtscriptDbTable`. Narrowing via `$with` / `$select` reshapes the response type.

## Return types

```ts
TDbInsertResult     = { insertedId: unknown }                               // user-supplied PK when present; else DB-generated (rowid, _id, auto-increment)
TDbInsertManyResult = { insertedCount: number; insertedIds: unknown[] }
TDbUpdateResult     = { matchedCount: number; modifiedCount: number }
TDbDeleteResult     = { deletedCount: number }
```

**Composite PK:** `insertedId` / each `insertedIds[i]` = the PK OBJECT keyed by LOGICAL field names (`{ orderId: 1, productId: 2 }`) — also for `onConflict: "ignore"` and HTTP `POST /`; pass it to `findById` / client `one()` as is. A DB-generated key part is included when the adapter knows it (PG `RETURNING`, Mongo + memory allocate increments, MySQL one-row INSERT only = every `insertOne`); otherwise FAIL CLOSED: `insertedId: undefined` (HTTP: absent / `null` in `insertedIds`), `returning` → no `row` (SQLite: always for a generated part; MySQL: rows of a multi-row batch). Parts — and a single-field id — in READ form (fromStorage formatter: MySQL DATETIME → epoch ms) = what `GET /one?…` takes; MySQL explicit `0` in an AUTO_INCREMENT part = generated. Single-field PK: scalar. Memory table with NO PK: `insertedId: undefined`.

## Inserts

```ts
await users.insertOne({ name: "Alice", email: "a@e.com" });
await users.insertMany([{ name: "A" }, { name: "B" }]);
await users.insertMany(rows, { maxDepth: 5 }); // override nested-write recursion budget
```

- Server validates with mode `'insert'` (optional + required, plus `@db.rel.FK` existence check via the application integrity layer or native DB constraint).
- `undefined` ≡ absent at every plain-object depth: pruned before defaults/validation → a defaulted column gets its DEFAULT, an optional column stays absent. `null` ≡ explicit NULL. Array elements are never dropped; class instances (`Date`, `Buffer`, `ObjectId`) untouched.
- Payload types: `DbInsert<Row>` (insert — all keys optional, optional columns accept `null`, no ops / `$cas`), `DbPatch<Row>` (update — same + typed `$inc/$dec/$mul`, array ops, `$cas`; [patch.md](patch.md#typing)), `DbRow<Row>` (replace, + `$cas`). No `Record<string, unknown>` intersection: interface values (generated model type or your own interface) fit; untyped table → any `object`; undeclared keys on a typed table = type error. Nav-prop rows in `insertOne/Many` / `replaceOne` / `bulkReplace`, and in the relation operators of `updateOne` / `bulkUpdate`, = insert payload of their own table, every depth; a TO relation in a patch = the patch payload of its table (operators below it type-check, no nested `$cas`); `replace*` may omit the version column and nav props. Hand-named: `DbInsert<Order, NavPropsOf<typeof Order>>` (`DbPatch` alike), `DbRow<Order, NavPropsOf<typeof Order>, VersionKeyOf<typeof Order>>`. Raw write without defaults / validation / encryption (raw rows in tests, data migrations): `space.getAdapter(Type).insertOne(storedRow)` (physical columns; SQL: flattened `a__b`). Tightened nested `@db.json` type → rewrite stored rows once with a data step ([schema-sync.md](schema-sync.md)), else the next write that carries an old value fails. Defaults pass before validation: static `@db.default 'x'` values on EVERY adapter (also where the DDL carries the same `DEFAULT`; guards/validators see the full row), function defaults (`now`/`uuid`/`increment`) only when not in the adapter's `nativeDefaultFns()`. No public `applyDefaults` — observe / enrich the defaulted rows through a write guard.
- Static defaults are typed per design type (string / string-literal union → raw string; boolean, number, JSON → `JSON.parse` of the literal).
- Nested writes (insert / replace / patch into `@db.rel.from` arrays, `@db.rel.via` entries that create or change a target row, over HTTP also `@db.rel.to` objects) are rejected unless `@db.depth.limit N` is set for the right depth; `@db.depth.limit 0` rejects any such nesting with HTTP 400. Linking existing VIA rows by PK is not gated — [patch.md § `@db.depth.limit N`](patch.md#dbdepthlimit-n--security-guard-on-nested-writes).
- **`opts?: { maxDepth?: number; guard?; check? }`** (`TWriteOptions`) on `insertOne/Many` / `updateOne` / `bulkUpdate` / `replaceOne` / `bulkReplace`: `maxDepth` caps recursive nested-write depth at this call (default `3`; `@db.depth.limit` is the server-side acceptance gate, `maxDepth` the in-call recursion budget). `guard(ctx)` runs EXACTLY ONCE inside the table's own transaction after `undefined`-pruning + defaults + validation, before encryption / nested phases, never for nested re-entries: `ctx.action` (`insert|insertMany|replace|replaceMany|update|updateMany`), `ctx.rows` (validated plaintext rows, nav data attached; `$cas` removed on update — mutate in place, re-validated afterwards), `ctx.expectedVersions[i]`, `ctx.current(i)` (lazy memoised pre-image read inside the tx, identified exactly like the write — [primary key first](#id-resolution--one-row-primary-key-first); `null` without an identifying key, never throws), `ctx.currentAll()` (every pre-image in ONE `findMany`, parallel to `rows`, fills the same memo — reuses indexes `current(i)` read; a later `current(i)` reads nothing), `ctx.filterFor(i)` (the exact filter the write targets row i by — PK, else its unique key, ≤ 1 row — or `null` without a key; what `current(i)` reads by; memoised per index. USING without reads: `count({ $and: [{ $or: filters }, policy] }) === distinct filters`). A throw rolls back and propagates unchanged. `deleteOne(id, { guard, scope? })` (`TDeleteOptions`): `ctx.id`, `ctx.filter` (the exact filter the delete targets, PK first), `ctx.current()`; an id that resolves to no filter → `{ deletedCount: 0 }`, guard not called. `check(ctx)` → [§ Post-write check](#post-write-check-check). moost-db's `guardWrite` / `guardRemove` / `checkWrite` overrides are these hooks.
- **Skip conflicting rows — `onConflict: "ignore"`.** `insertOne(row, { onConflict: "ignore" })` → `{ insertedId?, conflict }`; `insertMany(rows, { onConflict: "ignore" })` → `{ insertedCount, insertedIds, inserted, conflicts }` (`insertedIds` = ids of inserted rows only, dense; `inserted[k]` = input index of `insertedIds[k]`; `conflicts` = skipped input indices, ascending). Skips only uniqueness collisions (PK or any unique index) with stored rows OR an earlier row of the same batch (earlier wins; a key with a NULL/missing component never collides). Validation / NOT NULL / FK / `guard` / `check` errors still throw and roll back; `guard` sees ALL submitted rows, `check` the inserted rows only (once, empty when none). A nested `@db.rel.to` PARENT payload that would create a parent → `INVALID_QUERY` (it would be orphaned), but a TO object naming ONLY the target's key (`{ author: { id } }`) links the existing parent (becomes the FK, existence-checked; a disagreeing own FK value is `INVALID_QUERY`); a conflict reveals the unique value exists (as the default 409 does) — scope uniqueness per tenant with per-tenant unique indexes; FROM children / VIA links are written for inserted rows only; a conflict inside a nested child insert still throws. Never aborts the surrounding transaction. Sequences / increments / SDK defaults of skipped rows are consumed (gaps). Adapter without `insertManyIgnore` → `DbError("ON_CONFLICT_NOT_SUPPORTED")`. Per adapter: SQLite per-row `ON CONFLICT DO NOTHING`; PG one batched `… ON CONFLICT DO NOTHING RETURNING pk + unique cols` per chunk (mapped back by key, exact: every key the input row defines must match, and an ambiguous mapping — keyless rows, normalised NUMERIC/CHAR keys, keys that differ only in letter case (uuid, citext) and non-text keys the server may return in another form — falls back to a per-row SAVEPOINT redo); MySQL ONE optimistic multi-row INSERT per chunk (an all-new batch is one statement); on 1062/1586 one SELECT of the chunk's stored keys, then the survivors in one INSERT (bisected only on a race; a PRIMARY duplicate of a GENERATED id — an exhausted AUTO_INCREMENT — is rethrown, never skipped; with `NO_AUTO_VALUE_ON_ZERO` in the session an explicit 0 key is a value; chunks mixing explicit and generated auto-increment ids go as one statement per kind; never `INSERT IGNORE`); Mongo `ordered:false` + 11000 outside a transaction / key pre-check + ordered insert inside one; memory per-row. HTTP `POST /?$onConflict=ignore` → [moost-db.md](moost-db.md#insert-ignore-and-closing-spaces); client `insert(rows, { onConflict: "ignore" })` → [db-client.md](db-client.md).
- **Upsert by unique key = ignore, then update** (docs: [CRUD → Upsert by unique key](https://db.atscript.dev/api/crud#upsert)). There is NO single upsert call (no `onConflict: { update }`, no upsert option — table-level; `$upsert` is an ARRAY operator, unrelated). Inside `withTransaction`: `insertMany(rows, { onConflict: "ignore", lockConflicts: true })`, then update each `result.conflicts[i]` row with `updateOne` (or all of them in ONE `bulkUpdate` — on Mongo an ordered `bulkWrite`, one round trip unless a row writing nothing sits between them) — it finds the row by the PK when the payload carries the complete PK, else by a unique key (single-field, then compound); for a row that collided on a unique index while carrying its own NEW PK, leave the PK out: `updateOne({ email: rows[i].email, …patch })`. Insert arm gets defaults/stamps; the update arm stamps `updated` and never rewrites a top-level `number.timestamp.created`.
- **`lockConflicts: true` + retryable lock errors.** An ignore-insert inside a CALLER's transaction leaves no lock on the stored rows it skipped (MySQL: key `SELECT` FIRST — a non-locking consistent read — then ONE `INSERT` of the missing rows in PK order; a failed duplicate INSERT would hold InnoDB's S lock to COMMIT and "ignore-insert then update" in two transactions would deadlock S→X; standalone calls use the optimistic single INSERT). `insertMany(rows, { onConflict: "ignore", lockConflicts: true })` inside `withTransaction` also locks the STORED conflicting rows until COMMIT so you can update them next: MySQL `SELECT pk … WHERE pk IN (found) ORDER BY pk FOR UPDATE` (or by the unique key a row collided on; existing keys only → record locks, no gap locks; a row committed after the snapshot keeps only the failed INSERT's S lock); PG one `SELECT … FOR UPDATE … ORDER BY pk` before `ON CONFLICT DO NOTHING` + one after for rows a concurrent writer committed in between; SQLite / Mongo / memory accept and ignore it. Outside a caller transaction = no-op; without `onConflict: "ignore"` → `INVALID_QUERY`. Any write: MySQL 1213 / PG 40P01 → `DbError("DEADLOCK")`, MySQL 1205 / PG 55P03 → `DbError("LOCK_TIMEOUT")`, PG 40001 → `DbError("SERIALIZATION_FAILURE")`, all `retryable: true` (`isRetryableDbError(e)`; moost-db → 503) — retry the WHOLE transaction. Also on reads and at `COMMIT` (PG / MySQL); SQLite busy (a lock wait past `busy_timeout`) → `LOCK_TIMEOUT` at `BEGIN IMMEDIATE`, on every statement (in/out of a tx), in schema steps and at `COMMIT`; Mongo transaction whose driver-side transient retries ran out (`TransientTransactionError` / `UnknownTransactionCommitResult` / WriteConflict 112) → `SERIALIZATION_FAILURE`; the driver error is the `DbError`'s `cause`. `DEADLOCK` / `SERIALIZATION_FAILURE` = the engine rolled the tx back; `LOCK_TIMEOUT` = a statement waited out the lock timeout (or `NOWAIT` hit a locked row). Branch on `retryable` / the `DbError` code, never on `error.code === "40001"`.
- **`insertMany` rows may differ in shape** — each row is written like `insertOne`; a column a row omits gets its DEFAULT/NULL.

## Replaces (full-record)

```ts
await users.replaceOne({ id: 1, name: 'Alice', email: 'a@e.com', role: 'admin' })    // PK + full record
// replaceMany: filter + FULL replacement record (every non-optional non-defaulted field required)
await users.replaceMany(
  { role: 'guest' },
  { name: 'Archived User', email: 'archived@e.com', role: 'archived', active: false }
)
await users.bulkReplace([{ id: 1, ... }, { id: 2, ... }])
await users.bulkReplace(rows, { maxDepth: 5 })                    // nested-write recursion override
```

Server validates with mode `'replace'` — all non-optional non-defaulted fields must be present. `replaceOne` / `bulkReplace` are FULL — omitted optional fields end up `null` in storage on every adapter (the SQL adapters assign every column in their `UPDATE`-based replace — `NULL`, or `DEFAULT` for a column whose function default the engine owns). `replaceMany` is NOT a full replace: on every adapter it is a `$set`-style merge of the given columns on each matched row (SQL `UPDATE … SET`, Mongo `updateMany` + `$set`, memory merge) — omitted optional fields KEEP their stored values; versioned tables bump `version` per matched row. `replaceMany` validates in `replace` mode WITHOUT requiring the PK; nav fields → `INVALID_QUERY`.

`replaceOne` / `bulkReplace` `{ keep: string[] }`: fields that keep the STORED value when the row carries none (a carried value, `null` included, IS written — prune the caller's values first); a kept required field may be omitted. `"info"` = whole object, `"info.b"` = that field next to what the row sends for `info`; a row WITHOUT `info` keeps the whole object (default / required parts included) — send `info: {}` to reset the rest; a path inside an array / `@db.json` / `@db.encrypted` / union of objects = that value whole. PK, version, `@db.onUpdate.*`, create-only fields, nav names and paths below them are ignored; unknown name → `INVALID_QUERY`; adapter without `supportsReplaceKeep()` → `NOT_SUPPORTED` when any other field is named (use an update). Guards see `ctx.keptFields(i)` (without an FK a nested to-one object of the row sets).

TOP-LEVEL `number.timestamp.created` (incl. `| null`) is INSERT-ONLY (nested ones, e.g. `audit.at`, are replaced with their object): every replace (`replaceOne` / `bulkReplace` / `replaceMany` / HTTP `PUT`) keeps the stored value, and a replace or patch payload's value is DROPPED (no forging). SQL adapters leave the column out of the replace (`TDbFieldMeta.insertOnly`), Mongo maps it to `$<col>` in `$replaceWith`, memory carries it over.

## `insertOne` returning

`insertOne(row, { returning: true | ["id", "createdAt"] })` → `{ insertedId, row }` — read back by PK in the insert's transaction (defaults, stamps, version included). With `onConflict: "ignore"` a skipped row → `{ conflict: true }`, no `row`; an insert without a known id (composite key with an unreported generated part) → no `row`. `insertOne` only. Over HTTP it is `Prefer: return=representation` (opt-in, [moost-db.md](moost-db.md)).

Every write path stores `@normalize.*`-normalized values (defaults → normalize → validate, nested rows + defaults + patch operators + keys included; equality filters and ids normalize their operand too) — see [validation.md § Normalization](validation.md#normalization-normalize).

## Validate without writing — `validateRows`

`await table.validateRows(rows, mode = "insert" | "replace" | "patch", { fk? })` → `[{ index, path, message, code?, params?, custom?, details? }]` (`[]` = all valid; each entry carries what the same write's error carries: validator code + params (`custom` = annotation text, `details` = union branches), a thrown `DbError`'s code (`DEPTH_EXCEEDED`), `FK_MISSING` + `{ fields, target, values }` for the FK lookup). Over HTTP: ``throw new ValidatorError(problems.map(({ index, ...e }) => ({ ...e, path: `[${index}].${e.path}` })))`` → moost-db's 400, translated by code like a write's. Clones each row, applies the defaults/stamps of that write, normalizes (`@normalize.*`), validates with its validator + context. `fk: true` looks every non-null FK up on EVERY adapter (native-FK adapters otherwise only fail at write time). Use it for imports / dry runs — `preValidateItems` is `@internal`. `getValidator("insert" | "bulkReplace" | "bulkUpdate" | "patch")` called WITHOUT a context validates in that mode; it applies no defaults.

## Updates / patches

```ts
await users.updateOne({ id: 1, status: "active" }); // PK in payload
await users.updateMany({ status: "active" }, { points: $inc(100) });
await users.bulkUpdate([
  { id: 1, stock: $dec(2) },
  { id: 2, stock: $dec(3) },
]);
await users.bulkUpdate(rows, { maxDepth: 5 }); // nested-write recursion override
```

- Mode `'patch'`: only supplied fields validated (partial). `updateMany` too; nav fields in its payload → `INVALID_QUERY`.
- Field ops `$inc/$dec/$mul` atomic at DB level (see `patch.md`). The operand must be FINITE: `$inc(NaN)` / `$mul(Infinity)` → validation error `Field operation operand must be a finite number`.
- A payload is matched to its row by the PK, else by a unique key; `null` or a field op (`{ $inc: 1 }`) in a key field never identifies a row → `INVALID_QUERY` (`Missing primary key field …`).
- Array ops `$insert/$upsert/$update/$remove/$replace` decompose per-adapter; on a `@db.json` field or anywhere inside a `@db.json` / `@db.encrypted` one → `ARRAY_OP_ON_JSON` (send the whole value). In `updateMany` they apply to each matched row's own array (= `updateOne` per row; SQL / memory write row by row in one transaction) — rules in [patch.md](patch.md).
- `undefined` value = key not sent (never in the SET list); `null` = SET NULL (optional columns; typed — filters on optional columns accept `null` too, see `queries.md § Null values`). Non-merge nested object: undefined optional leaf ≡ omitted (null-filled); merge block: untouched.
- `@db.onUpdate.now` / `number.timestamp.updated` fields: every patch, replace and touch (`updateMany` / `replaceMany` / versioned touch / `touchMany` too) sets them to one `Date.now()` per call, overriding a payload value; `@db.onUpdate.inc` counters get `+1` on the same writes; a patch whose only other key is the PK stays empty (below). → [annotations.md § Defaults](annotations.md#defaults)
- `@db.writable.create` / `.update` fields — what each write does with them → [write-lifecycle.md](write-lifecycle.md).
- Empty patch (PK only, no `$cas`) → no statement, `{ matchedCount: 1|0, modifiedCount: 0 }`; PK + `$cas` → versioned touch (executes, bumps) — see `versioning.md`. `updateMany(filter, {})` → count only.
- `touchMany(keys, { require })` (versioned tables): batch versioned touch — each key = primary key (composite ok, not a unique index) + version, no payload; `'all'` (default) pre-counts and throws `CasMismatchError` (`CAS_MISMATCH`, 409) on a stale/missing row, bumps in ≤ 500-key `$or` chunks inside one transaction; `'any'` bumps what matches. Not on the REST surface. See `versioning.md § Batch touch`.
- Nested relation payloads (TO object, FROM/VIA operators) only ever touch rows related to the record being written, and run only for rows the main write matched — rules + error codes in [relations.md § Nested-write integrity](relations.md#nested-write-integrity). A TO patch on a missing row returns `{ matchedCount: 0, modifiedCount: 0 }`.

## Post-write check (`check`)

Row-level WITH CHECK. The guard sees rows BEFORE the write; `check` sees what was WRITTEN, with the database's own filter semantics. Option on `insertOne/Many`, `replaceOne` / `bulkReplace`, `updateOne` / `bulkUpdate` — not deletes, not `updateMany` / `replaceMany`.

```ts
import type { TDbWriteCheckContext } from "@atscript/db";

const withCheck = async (ctx: TDbWriteCheckContext) => {
  if (ctx.filters.length === 0) return;
  const inScope = await ctx.count({
    $and: [{ $or: [...ctx.filters] }, { tenant: currentTenant() }],
  });
  if (inScope !== ctx.filters.length) throw new Error("row outside your tenant"); // rolls back
};
await tasks.updateOne({ id: 1, tenant: "other" }, { check: withCheck }); // throws, nothing written
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Called ONCE per top-level call, inside the table's tx, AFTER the main write and every nested-relation phase. Never for nested re-entries.                                                                                                                                                                                                |
| 2   | `ctx.action` = the guard's enum (`bulkReplace` → `replaceMany`, `bulkUpdate` → `updateMany`). `ctx.filters` = one exact PK filter per written row, de-duplicated: inserted rows by their resulting PK (auto-increment / generated ids included), updated / replaced rows by the targeted row's PK; rows that matched nothing are absent. |
| 3   | `ctx.count(filter)` counts inside the same tx. A throw rolls back and propagates unchanged.                                                                                                                                                                                                                                              |
| 4   | `ctx.transactional === false` (pass-through tx: memory adapter, standalone Mongo) → the write is already durable; the throw rolls nothing back. Validate BEFORE the write (guard) where a hard guarantee is needed.                                                                                                                      |
| 5   | Nested re-entries on related tables get neither `guard`, `check` nor `isFieldVisible` — a permission layer rejects nested payloads up front.                                                                                                                                                                                             |

## Optimistic concurrency

Tables annotated with `@db.column.version` get first-class OCC. The adapter auto-bumps the version on every successful write (except [version-exempt](versioning.md) patches). Opt into conflict detection per call via the inline `$cas` operator on `updateOne` / `replaceOne` / `bulkUpdate`:

```ts
const row = await users.findOne({ filter: { id } });

const result = await users.updateOne({
  id,
  status: "active",
  $cas: { version: row.version }, // opt-in CAS predicate
});

if (result.matchedCount === 0) {
  // Row missing OR another writer bumped the version. Retry or surface 409.
}
```

Locked behaviors:

- **Auto-bump is mandatory.** Every write to a versioned table bumps the version column, whether or not `$cas` was supplied. The bump is not opt-in — except [version-exempt](versioning.md) patches.
- **CAS predicate is opt-in via `$cas`.** Without it, writes apply as last-write-wins.
- **`matchedCount === 0` is the stale-detection signal.** No exception is thrown on mismatch. Treat "row missing" and "version mismatch" the same in retry loops, or follow up with `findOne` to disambiguate.
- **`updateMany` never CAS-checks.** Passing `$cas` to `updateMany` throws. Use `bulkUpdate` with per-item `$cas` for per-row version locking.
- **Direct writes to the version column throw `DbError("VERSION_COLUMN_WRITE")`.** Plain SET, `$inc`, or `$mul` targeting the version field is rejected at the patch-decomposer layer on every write path.
- **Composition with `$inc` / `$mul` is atomic.** `{ counter: $inc(1), $cas: { version: N } }` runs as one statement (`SET counter = counter + 1, version = version + 1 WHERE id = ? AND version = N`).

Per-row CAS in bulk:

```ts
await users.bulkUpdate([
  { id: "u1", status: "active", $cas: { version: 7 } }, // applies if v=7
  { id: "u2", status: "active", $cas: { version: 3 } }, // skipped if stale
  { id: "u3", status: "active" }, // no $cas → wins
]);
```

`replaceOne` accepts `$cas` with identical semantics. `bulkReplace` threads `$cas` per item.

For read-modify-write loops use `withOptimisticRetry` ([versioning.md](versioning.md#withoptimisticretry--the-retry-helper)) — it handles the re-read + retry + `CasExhaustedError` story. Full reference: [versioning.md](versioning.md).

## Deletes

```ts
await users.deleteOne(42); // scalar id
await users.deleteOne({ orderId: 1, productId: 2 }); // composite PK
await users.deleteMany({ status: "archived" }); // FilterExpr
// bounded — loop until 0, NOT until < limit
while ((await sessions.deleteMany({ expiresAt: { $lt: now } }, { limit: 1000 })).deletedCount) {}
await tasks.updateMany(
  { status: "open" },
  { status: "archived" },
  { limit: 500, sort: { createdAt: 1 } },
);
```

Bounded `deleteMany` / `updateMany` (`{ limit, sort? }`): `limit` positive integer else `INVALID_QUERY` (path `limit`); `sort` defaults to PK asc, PK always appended as tie-breaker (last key's direction); `sort` without `limit` → `INVALID_QUERY`; table without PK → `INVALID_QUERY`. MySQL native `ORDER BY … LIMIT`; PG/SQLite one statement with PK/rowid subquery; Mongo/memory/custom adapters read keys then write `filter AND keys` (a round may return < limit under concurrency). Contract: `0` = nothing matched — a round that affects 0 rows while a row still matches (picked rows lost to a concurrent writer) is retried up to 3 times (not on MySQL / SQLite native, which take the next rows themselves), then throws `DbError("SERIALIZATION_FAILURE")` (`retryable`, path `limit`) — retry it; so `while ((await t.deleteMany(f, { limit })).deletedCount) {}` cannot stop early. App-level cascades pin keys first and delete them only while they still match the filter. `updateMany` with array ops always picks keys first, then patches the picked rows (no native `LIMIT` statement → the retry rule applies on every adapter). NOT exposed over HTTP. Docs: `/api/crud#bounded-writes`.

`deleteOne` triggers referential actions (cascade/setNull/restrict) via the integrity strategy.

Per-request hidden unique keys: `deleteOne(id, { isFieldVisible })`, `updateOne/bulkUpdate/replaceOne/bulkReplace(rows, { isFieldVisible })`, `resolveIdFilter(id, { isFieldVisible })`, `identificationsVisibleTo(isFieldVisible)` — a unique index over a field failing the predicate is ignored as if it did not exist (no existence oracle). PK / `preferredId` / `@meta.id` always count as visible. Writes apply it only to the top-level PK-less unique-index fallback, never to nested relation writes. moost-db passes it from `hasField` automatically.

## Id resolution — one row, primary key first

A scalar can fit several identifications (string PK next to a string unique `slug`: `"abc"` = one row's `id` AND another's `slug`). Every id addresses exactly ONE row.

| API                                                                                                 | Resolves to                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveRowFilter(id, { scope?, isFieldVisible? })`                                                 | `Promise<FilterExpr \| null>` — PK tried first, then each unique index; the first that matches a row wins, returned as that row's exact PK filter. Object id with the complete PK → PK alone (no read). Nothing matches → the first identification (matches nothing). `null` = the id fits no identification. |
| `findOneByRow(id, { scope?, controls?, isFieldVisible? })`                                          | `Promise<row \| null>` — the row `resolveRowFilter` addresses, read with `controls`, `null` when missing or outside `scope`. One step: identifications probed in order with the caller's controls (no resolve-then-read).                                                                                     |
| `resolveIdFilter(id, { isFieldVisible? })`                                                          | Sync `$or` of every compatible identification — CAN match several rows. Never address a write or a single-row read with it.                                                                                                                                                                                   |
| `recordFilter(payload, { isFieldVisible? })` (tables)                                               | The filter `updateOne` / `replaceOne` of `payload` target (PK when complete, else a unique index) — explain a write's outcome (e.g. a CAS 0-match) against exactly the row it addressed. Throws `INVALID_QUERY` without identifying fields.                                                                   |
| `findById`, `deleteOne` (PK first, else a pin), write guard `current(i)`, remove guard `ctx.filter` | `resolveRowFilter` semantics.                                                                                                                                                                                                                                                                                 |

Key parts are read by the KEY FIELD'S column type — text a URL carries included. `T | null` = `T`. `number` and number literals (`1 | 2 | 3`) → numeric text (no hex / `Infinity`); integer (`number.int` + sizes, `number.timestamp`, `@expect.int`, `@db.default.increment` / `now` — the filter guard's rule) → whole number only (`"1.5"`, `"1e3"` refused); `boolean` → exactly `true` / `false`; `long` → canonical int64 text (`canonicalLong`: integer text or safe number; `"1.5"` / out of range → no row); string, `decimal` and the rest → text with `@normalize.*`. A part the field cannot hold → that identification matches nothing (no read; `/one` → 404 on every adapter). Numeric text reaches `prepareId` as text (Mongo + memory convert via `resolveDesignType`; SQL binds it). Mongo + memory WRITE a literal-union / `number | null` PK as a number.

PostgreSQL: an integer key part outside its column's `SMALLINT` / `INTEGER` / `BIGINT` range (unsized `number.int` = `INTEGER`; `@db.default.increment` / `now` = `BIGINT`) → matches nothing (no read; `/one` → 404; `deleteOne` → `deletedCount: 0`); a write keyed by it → `INVALID_QUERY` `Numeric value out of range` (400). Such a value in any filter or write (`?id=3000000000`) → the same `INVALID_QUERY`, grouped queries included. Views are not range-checked (their column types come from the source tables): `/one` on a view with such an id → `INVALID_QUERY` (400), not 404. Same for a native `uuid` key (`@db.pg.type 'uuid'`): text PostgreSQL can't read as a uuid (an email) → that key matches nothing (resolves via a unique key), a write keyed by it → `INVALID_QUERY` `Invalid uuid`. Any other by-id lookup (a view's key), filter (`?id=e@x`) or write with such text → PostgreSQL's 22P02 → `INVALID_QUERY` (400).

moost-db: `GET /one`, `DELETE` and action ids pass through the controller's `resolveRowIds` before this resolution — see [moost-db.md](moost-db.md#resolverowids--stale--alias-ids). `resolveRowFilter` on the controller is NOT that seam (`/one` reads through `findOneByRow`).

`scope` (`TRowResolveOptions`, a row overlay such as a tenant filter): only in-scope rows count while identifications are tried — an out-of-scope row never shadows an in-scope one. `resolveRowFilter` does NOT filter its result: AND the scope on before reading. `deleteOne(id, { scope })` also scopes the delete itself (out-of-scope row → `{ deletedCount: 0 }`, guard `current()` → `null`).

"Matches" = as the DATABASE compares: a case-insensitive key (`'nocase'`, MySQL default collation: `"ABC"` = key `"abc"`) or numeric text on SQL (`"0042"` = key `42`) beats another row's exact unique-key match. `findById`, `resolveRowFilter`, `deleteOne` ± guard, remove guard `current()` (→ moost-db `DELETE` / action ids) all pick that same row.

`deleteOne` cost: with a `guard`, an app-level cascade (Mongo / memory, a child with `@db.rel.onDelete`) or inside a caller's tx → pin + delete in one tx. Otherwise an id fitting the PK AND a unique index → ONE `DELETE` by PK (AND scope) first; nothing deleted → the pinned tx path (so by unique key / a miss = +1 statement). An id the PK field's validator rejects (an email vs a `string.uuid` key) skips that first `DELETE`.

```ts
const scope = { tenant: currentTenant() };
const row = await slugs.findOneByRow("abc", { scope, controls: { $select: ["id", "title"] } });
await slugs.deleteOne("abc", { scope });
```

moost-db passes `transformOne({})` as this scope for `/one`, `DELETE` and action ids → [moost-db.md § Hooks](moost-db.md#hooks-override-on-subclass).

## Reads

```ts
await users.findOne({ filter: { id: 1 } });
await users.findOne({ filter: { id: 1 }, controls: { $with: [{ name: "posts" }] } });
await users.findMany({
  filter: { active: true },
  controls: { $sort: { createdAt: -1 }, $limit: 20, $select: ["id", "name"] },
});
await users.count({ filter: { active: true } });
await users.findManyWithCount(q); // { data, count } — adapter may optimise to one query
```

`findOne` returns the row or `null`. Nav props are stripped from the response type unless requested via `$with`.

## Transactions

```ts
await users.getAdapter().withTransaction(async () => {
  await users.insertOne({ name: "A" });
  await posts.insertOne({ authorId: 1, body: "..." }); // same space → same tx
});
```

- Uses `AsyncLocalStorage` so peer tables in the same space participate in the outer tx automatically.
- Adapters that don't implement `_beginTransaction` run `fn` in a no-op context (memory adapter: NO rollback).
- On throw: the adapter rolls back; the original error is re-thrown.
- The tx state is branded by connection (driver / pool / client): adapters over the same connection join one transaction; a nested `withTransaction` on ANOTHER family or connection (Mongo inside SQLite, a second pool, …) opens its OWN transaction on top — the outer family's statements inside it still belong to the outer tx; bare statements of another family run autocommit. Never atomic across engines.
- The transaction ends when the callback settles. Work it started WITHOUT awaiting (fire-and-forget insert, timer, poller) runs its later statements outside any transaction — not rolled back with it. `await` everything that must be atomic.
- Schema sync is not one transaction: each step takes its own statement group (on SQLite its own gate hold), so run `syncSchema` before serving traffic.
- SQLite: transactions are serialised per driver (`BEGIN IMMEDIATE` behind a FIFO gate; plain statements wait for COMMIT). Never await external I/O inside; see `adapters-sqlite.md`.
- In `moost-db` controllers use `this.withTransaction(fn)` / override `guardWrite` — see `moost-db.md`.

### Locking reads + isolation

```ts
await adapter.withTransaction(
  async () => {
    const order = await orders.findById(id, { lock: "update" }); // SELECT … FOR UPDATE
    await orders.updateOne({ id, status: "paid" });
  },
  { isolation: "read committed" },
); // optional

// helper that must run at exactly read committed — joins only a tx whose outermost call asked for it
await adapter.withTransaction(fn, { isolation: "read committed", join: "same" });

// assert the open transaction's level (no getter): an empty nested 'same' call — guard first,
// outside a tx it would open an empty one
if (!adapter.inTransactionScope()) throw new Error("expected an open transaction");
await adapter.withTransaction(async () => {}, { isolation: "read committed", join: "same" });
```

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `{ lock: 'update' \| 'share', wait?: 'block' \| 'nowait' \| 'skipLocked' }` = 2nd arg of `findOne` / `findMany`; inside `findById` / `findOneByRow` options (`skipLocked` + held PK row → `null`, never another identification's row). `wait` without `lock` → `INVALID_QUERY`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2   | Requires a `withTransaction` scope of the table's adapter (pass-through memory scope counts) — else `INVALID_QUERY`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 3   | Tables only: views, `$groupBy`, aggregate `$select`, `$count` → `INVALID_QUERY`. `count` / `aggregate` / `findManyWithCount` / search take no lock.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 4   | Locks ROOT rows only; `$with` relations load unlocked; `$some`/`$none` don't lock related rows. Rows passed over by `$skip` ARE locked (PG/MySQL). Held until the outermost tx ends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 5   | PG / MySQL 8: native `FOR UPDATE` / `FOR SHARE` [`NOWAIT` / `SKIP LOCKED`]. NOWAIT failure → `LOCK_TIMEOUT` (retryable); PG RR/serializable lock of a changed row → `SERIALIZATION_FAILURE`. MySQL locking read = current read (sees latest commit under RR).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 6   | SQLite: no-op (`BEGIN IMMEDIATE` holds the db write lock). Memory: ignored. Mongo: `LOCK_NOT_SUPPORTED` (moost-db 501) — use `$cas` / `withOptimisticRetry`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 7   | Server-side only — never a query control, unreachable from HTTP (`?$lock=` → 400). In moost-db use it inside `this.withTransaction(fn, opts)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | `isolation` = "at least this level", applied on the OUTERMOST call (PG `BEGIN ISOLATION LEVEL`, MySQL `SET TRANSACTION` before `START TRANSACTION`). Nested call may name the same or a weaker level; stricter (or any, under the engine default) → `INVALID_QUERY`. Unknown level → `INVALID_QUERY`.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 8a  | `join` (nested calls only, requires `isolation`): `'atLeast'` (default) = rule 8, inherent levels count (SQLite / memory serializable accept anything); `'same'` = the OUTERMOST call must have REQUESTED exactly `isolation` — inherent levels ignored, so SQLite / memory tests fail like PG / MySQL on a caller that opened at another level or none. Outermost call never refused. Mismatch → `INVALID_QUERY`, entry `{ path: "isolation", code: "ISOLATION_MISMATCH", params: { requested, open, join } }` (`open` = compared level or `null`; the `'atLeast'` failure carries it too); moost-db answers it 500 `code: "ISOLATION_MISMATCH"`. `join` without `isolation` / unknown value → `INVALID_QUERY`. Mongo checks nested levels only with `'same'`. |
| 9   | SQLite / memory satisfy every level; Mongo satisfies RC/RR, `serializable` or a standalone server → `ISOLATION_NOT_SUPPORTED` (501).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 10  | Want fresh data before writing? Use a locking read, not isolation (isolation takes no lock). Keep locked tx short (no external I/O), lock by PK, `$sort` by PK when locking many rows; retry `DEADLOCK`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## DbError

Thrown for integrity and query failures. Validation failures throw `ValidatorError` from `@atscript/typescript` — see `validation.md`.

```ts
import { DbError } from "@atscript/db";

try {
  await users.insertOne({ authorId: 999 });
} catch (e) {
  if (e instanceof DbError) {
    e.code; // 'CONFLICT' | 'FK_VIOLATION' | 'NOT_FOUND' | 'CASCADE_CYCLE' | 'INVALID_QUERY' | 'DEPTH_EXCEEDED' | …
    e.errors; // Array<{ path, message, code?, params?, details? }>
  }
}
```

Constraint violations — one entry PER FIELD of the violated constraint; match on `entry.code`, never on message text (engine text is in `details`, never sent over HTTP):

| Entry `code`  | `DbError.code`             | `params`                                                        | Notes                                                                                           |
| ------------- | -------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `UNIQUE`      | `CONFLICT`                 | `{ index, fields }` — `index` = declared name or `"primaryKey"` | compound key → one entry per field                                                              |
| `FK_MISSING`  | `FK_VIOLATION`             | `{ fields, target }` (+ `ambiguous: true`)                      | only the failing key (SQLite probes it)                                                         |
| `FK_RESTRICT` | `CONFLICT`, `FK_VIOLATION` | `{ table, referencedBy?, fields? }`                             | blocked delete (`CONFLICT`) or change of a referenced key (`FK_VIOLATION`); `path` = table name |

Custom adapters: throw `constraintViolation(code, { columns?, name?, referencedBy?, primaryKey? }, rawText)` (from `@atscript/db`, physical names) and let the table layer normalize.

Other codes: `SCHEMA_MISMATCH` (something else is stored under the table's name — a Mongo time series whose name holds an ordinary collection or another series; reads and writes; run schema sync; moost-db 500), `SPACE_CLOSED` (the `DbSpace` was closed, see [getting-started.md](getting-started.md#closing-a-space); moost-db 503), `ON_CONFLICT_NOT_SUPPORTED` (400), `NOT_SUPPORTED` (400 — the adapter cannot perform it and no specific code applies; message names the capability, no `params`; e.g. `vectorSearch()` / `aggregate()` on an adapter that implements neither). `CONFLICT` = unique violation OR a nested write naming a related row outside the record's relation — see [relations.md § Nested-write integrity](relations.md#nested-write-integrity). Store failures (thrown by adapters over a remote store): `STORE_FAILED` (moost-db 502), `STORE_TIMEOUT` (504 — a timed-out write may have applied), `STORE_THROTTLED` (429, `errors[0].params.retryAfter` seconds when named) — `cause` = the store's error, NOT `retryable`. moost-db maps codes to statuses (`CONFLICT → 409`, contention → 503, …, default 400): full table [moost-db.md § Errors](moost-db.md#errors). `ValidatorError → 400`. Body shape: `{ statusCode, message, code, errors }` — `code` = the `DbError` code, entries carry `code` / `params`.

## Search

```ts
await users.search('alice', { filter: { active: true } }, 'main_idx')
await users.vectorSearch([0.1, 0.2, ...], { controls: { $limit: 10 } })
await users.searchWithCount(text, q, indexName)         // { data, count }
await users.vectorSearchWithCount(vector, q)            // { data, count } — count: PG all matches; Mongo ≤ $skip + $limit; SQLite its candidates
```

Guard with `users.isSearchable()` / `users.isVectorSearchable()` — adapters without override throw.

Fulltext: the 3rd arg / `$index` is the DECLARED `@db.index.fulltext` name on every adapter; the physical index names (`atscript__fulltext__<name>` on PG/MySQL, `DEFAULT` on Mongo) also resolve and are listed in `getSearchIndexes()[i].aliases`. Unknown → `Search index "<n>" not found`. No `$sort` → relevance order on every adapter (PG `ts_rank` + weights, SQLite `bm25` + weights, MySQL `MATCH` — weights IGNORED, FULLTEXT has none, Mongo `textScore` + the text index's `weights`; Atlas Search indexes take no `@db.index.fulltext` weight), integer-member hits first (exact number or `'prefix'` ranges; not on Atlas — its own score order), PK tie-break (Mongo classic `_id`; Atlas `$search` has none); `$sort` replaces it. Text search rows carry NO score field on any adapter (a stored `_score` is an ordinary field, returned and sorted as stored). `controls.$rank: false` → no score computed anywhere (no `ts_rank`/`bm25`/`MATCH` order/`textScore`), `$sort` else PK order (`_id` on Mongo, Atlas included — there an extra blocking sort over all hits, can be slower than ranked); `vectorSearch`/`geoSearch` reject it (`INVALID_QUERY`, path `$rank`) — similarity/distance IS their order.

### Snippets — `controls.$snippet` {#snippets}

`search(text, { controls: { $snippet: "body" } })` (or `"body:32"`, size in words 1–64, default 20; HTTP `?$search=cough&$snippet=body:32`) → EVERY returned row gets `$snippet: TDbSnippetPart[]` (`{ text: string; hit?: true }`, exported by `@atscript/db` + `@atscript/db-client`), the field need not be in `$select`. Rules:

- Field = ONE text (string) member of the fulltext index the search uses (`$index` / 3rd arg, else the default) — another index's field, an integer member, a non-member, a field inside a list of objects or an `@db.encrypted` field → `INVALID_QUERY` path `$snippet`; unknown → the `$select` answer (`UNKNOWN_FIELD`).
- Hits come from the ENGINE (tokenizer, stemming, language): SQLite FTS5 `snippet()`, PG `ts_headline` (index config + the match's own tsquery), Mongo Atlas Search `highlight` (best passage). A `|`-grouped term → the highlighter reads the same grouped query → marks the alternatives the row matched. NO JS fallback: MySQL, Mongo classic text index (`@db.index.fulltext` → `$text`), db-memory / the `@db.column.searchable` fallback / value-help → `NOT_SUPPORTED` path `$snippet`.
- Excerpt = window of `size` words with the most hits, some text on each side (PG / Atlas: the shared window; SQLite: FTS5's own choice, which prefers a window starting at a sentence — the excerpts can differ by engine; Atlas: inside its best passage, so it can be shorter). Never assert one engine's exact window for another. Cut text → first plain part starts with `…` (`{ text: "…" }` alone when the excerpt starts at a hit), last plain part ends with `…`; sentence punctuation at the cut gives way. Whole text → no `…`, edge whitespace trimmed. No hit in the field (empty, `null`, matched via another field or an integer member — exact number or prefix range) → `[]`.
- Parts carry the stored text AS IS (markup included): render with text interpolation (`<mark v-if="p.hit">{{ p.text }}</mark>`), NEVER `v-html`.
- Page only on SQLite / PG: excerpts are computed for the returned rows. Atlas highlights in its `$search` stage — every doc it passes on: any filter (incl. a `transformFilter` scope), any `$sort`, `$rank: false`, a `$skip` → more docs than the page ([adapters-mongo.md](adapters-mongo.md)).
- Refused (`INVALID_QUERY` path `$snippet`): `findMany`/`count`/`aggregate`/`vectorSearch`/`geoSearch` with it, a search with `$groupBy` / aggregate `$select` / `$count`, a bad value or size.
- HTTP: the field must be one the caller could `$select` — `hasField`-hidden or `transformProjection`-stripped → `UNKNOWN_FIELD` (same answer as a missing field), `@db.writeOnly` → `FIELD_WRITE_ONLY` (`op: "snippet"`); `/one`, `/geo`, `$with` controls don't take it → [moost-db.md](moost-db.md).
- `/meta` `crud.query` / `crud.pages` list `snippet` only while a text index the caller can see returns excerpts (`table.supportsSearchSnippets(indexName)`).
- Types: `search()` / `searchWithCount()` rows `& { $snippet: TDbSnippetPart[] }` when the controls hold a literal `$snippet`; db-client `$snippet` takes a field of `T` or `` `${field}:${number}` `` (misspelled field = compile error).

Several languages: one language per fulltext index (no multi-language annotation). PG: one config per index — a custom config (via `textSearchConfigs`) can route token types to different dictionaries. Mongo: one text index per collection; MongoDB itself takes a document field named `language` as that doc's language (unsupported value → write fails), queries stem with the index language; a custom `language_override` field is NOT supported by the adapter. SQLite: one tokenizer per index via `ftsTokenizers`. MySQL: no stemming at all. Per-language stemming on PG/SQLite → one field + index per language, pick with `$index`. PG cost: `to_tsvector` recomputed per matched row before LIMIT — narrow broad terms with a filter.

`controls.$select` on `vectorSearch*` / `geoSearch*` projects exactly like `findMany` (inclusion + exclusion, nested paths) on every adapter.

Vector `$score` — portable, on EVERY row of `vectorSearch*` and HTTP `$vector` reads (`/query`, `/pages`), every adapter with vector search; typed `& { $score: number }` (table methods; db-client `query`/`pages` when controls hold `$search` + `$vector`):

| #   | Rule                                                                                                                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Higher = closer, Atlas `vectorSearchScore` scale: cosine `(1 + cos) / 2`; euclidean `1 / (1 + d)`; dotProduct `(1 + dot) / 2` (use normalized vectors; others can leave 0–1). SQLite runs dotProduct as cosine.                                                                                                                                    |
| 2   | Threshold (`$threshold` > `@db.search.vector.threshold`) is a minimum `$score` on every adapter + metric → every returned row's `$score` reaches it (up to float rounding). Euclidean cap `d <= 1/s − 1` (`s <= 0` = no cap, `s > 1` = none); dotProduct `dot >= 2s − 1`. Non-finite `$threshold` → `INVALID_QUERY` (HTTP `$threshold=abc` → 400). |
| 3   | Kept under any `$select` (inclusion + exclusion); naming it → `Unknown field "$score"` (also 400 over HTTP). Not in `/meta` fields.                                                                                                                                                                                                                |
| 4   | `$score` is the ONLY added field: no SQL `_distance`, no Mongo `_score`. Engine distance from `$score`: cosine (SQLite dotProduct too) `2(1 − s)`, euclidean `1/s − 1`, PG dotProduct `<#>` `1 − 2s`. A stored field named `_distance` / `_score` is an ordinary field.                                                                            |
| 5   | MySQL `dotProduct` index → refused, `INVALID_QUERY` (400), before any SQL. MySQL vector search does not run on any current server (`adapters-mysql.md` Known limits). Rows with no stored vector are never returned/counted. No `$sort` → closest first; Mongo applies a `$sort`, SQL adapters ignore it.                                          |
| 6   | memory: no vector search.                                                                                                                                                                                                                                                                                                                          |

Cut-off → `$threshold`, never filter rows on `$score` yourself (threshold applies before paging + count). HTTP `$threshold=0` is the threshold `0`, not the schema default. Docs: `/search/vector-search#result-fields`.

`isSearchable()` answers for TEXT search only. `getSearchIndexes()` lists vector indexes alongside text ones (it feeds the index picker), but a vector index answers `vectorSearch()` and nothing else, so a table whose only search declaration is `@db.search.vector` reports `isSearchable() === false` and rejects `search()` / `searchWithCount()` / a grouped `$search` with `DbError("INVALID_QUERY", [{ path: "$search" }])`.. `vectorSearch()` never took this gate and is unaffected.

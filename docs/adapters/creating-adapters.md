---
outline: deep
---

# Creating Custom Adapters

<!--@include: ../_experimental-warning.md-->

::: warning Advanced / contributor reference
This page is for authors writing a **new** Atscript DB adapter for a database that does not have one yet. If you are building an application on top of an existing adapter (PostgreSQL, SQLite, MongoDB, MySQL), **you do not need this page** — start with the relevant adapter page and the [CRUD docs](/api/crud) instead.

The interfaces and hooks documented below are not part of the consumer-facing public API: they are stable enough to write adapters against, but they describe how to extend the generic layer, not how to use it.
:::

You can create adapters for any database by extending `BaseDbAdapter` from `@atscript/db`. This guide covers the full interface — every abstract method you must implement, every optional hook you can override, and how your adapter plugs into the rest of the system.

## Architecture

Your adapter sits between the table API and the database:

```
AtscriptDbTable → BaseDbAdapter (your adapter) → Database
```

The table handles query translation, field flattening, relation orchestration, validation, and default values. Your adapter handles raw CRUD operations and DDL — it receives pre-processed data and query objects, and returns results in a standard format.

When an `AtscriptDbTable` is created with your adapter, it registers itself via `registerReadable()`. From that point, you can access all computed table metadata through `this._table`.

#### `registerSpace(space)` {#register-space}

A `DbSpace` calls it on every adapter its factory builds — the administrative adapter it drops tables through included — before `registerReadable()`. The default does nothing. Override it to share state across a space's adapters when there is no driver to share it through: the memory adapter keeps one store per space, keyed by the `space` object.

## Getting Started

Extend `BaseDbAdapter` and implement the abstract methods:

```typescript
import { BaseDbAdapter } from "@atscript/db";

export class PostgresAdapter extends BaseDbAdapter {
  constructor(private pool: Pool) {
    super();
  }

  // implement abstract methods (see below)
}
```

Each adapter instance is bound to a single table or view. The `DbSpace` factory creates one instance per table, keeping adapter state (cached queries, table metadata) isolated.

## Required Methods

These are abstract — every adapter must implement all of them.

### Insert

- **`insertOne(data)`** — Insert a single record. Returns `TDbInsertResult` with `{ insertedId }`.
- **`insertMany(data)`** — Insert multiple records. Returns `TDbInsertManyResult` with `{ insertedCount, insertedIds }`.

Data is already validated, defaults applied, and columns mapped by the table layer. Your adapter only needs to translate to the database's native insert syntax.

### Conflict-ignoring insert (optional) {#insert-ignore}

`insertMany(rows, { onConflict: "ignore" })` calls `insertManyIgnore(rows)` instead of `insertMany`, and `supportsInsertIgnore()` advertises it (moost-db lists the control in `/meta.crud.insert`).

```typescript
insertManyIgnore(
  data: Array<Record<string, unknown>>,
  opts?: TDbInsertIgnoreOptions,
): Promise<TDbInsertIgnoreSlot[]>
supportsInsertIgnore(): boolean // default false
```

`opts`: `inCallerTransaction` is `true` when the call joins a transaction its caller opened, so more statements follow in it — avoid leaving locks behind then (MySQL looks the stored keys up before inserting instead of letting a duplicate `INSERT` fail). `lockConflicts` asks to lock the stored rows the batch collides with until the transaction ends (sent only inside a caller's transaction); an engine without row locks ignores it. Map your engine's deadlock / lock-timeout errors to `DbError("DEADLOCK")` / `DbError("LOCK_TIMEOUT")` so callers can retry.

`TDbInsertIgnoreSlot` (exported from `@atscript/db`) is `{ insertedId: unknown } | null`.

- Return **one slot per input row**, in order: `{ insertedId }` for an inserted row, `null` for a row skipped because it collided with a **stored** row on the primary key or a unique index. The core already removed duplicates inside the batch and defaults/validation/guards ran, so you only see the survivors.
- Skip uniqueness collisions only. `NOT NULL`, foreign-key, check and every other error must still throw — do not use `INSERT IGNORE`, `INSERT OR IGNORE` or any construct that downgrades them.
- A skipped row must never abort the surrounding transaction. Use `ON CONFLICT DO NOTHING` where the engine has it, or catch a duplicate-key error only where the engine rolls back just that statement.
- The default implementation throws `DbError("ON_CONFLICT_NOT_SUPPORTED")` (moost-db: 400), so an adapter that does not override it fails closed.

## Disposing resources {#dispose}

`DbSpace.close()` calls the optional `dispose?(): void | Promise<void>` of every adapter the space created — release timers, caches or change streams there. Do **not** close the shared driver in `dispose()`: it is shared by every adapter of the space; the owner passes `onClose` to the `DbSpace` instead ([Closing the space](/guide/setup#closing)).

::: warning Constraint errors must be `DbError`s
Wrap every write (insert, update, replace, patch, delete) so that a native constraint error is rethrown as `DbError` from `@atscript/db`: a duplicate primary or unique key as `DbError("CONFLICT")`, a foreign-key violation as `DbError("FK_VIOLATION")`. moost-db maps them to 409 / 400, and schema sync relies on `CONFLICT` to recognise a lock held by another pod — a raw driver error there makes `run()` reject when two pods start together.

Throw them with `constraintViolation(code, hint, rawText)` from `@atscript/db`. The `hint` is what the engine told you, in physical names — `columns` (the violated columns), `name` (the constraint or index name), `primaryKey: true`, or, when referencing rows block a delete or the change of a key, `referencedBy` (the child table), or `restrict: true` if the engine does not name that table. The table layer resolves it into one entry per logical field with a `code` (`UNIQUE`, `FK_MISSING`, `FK_RESTRICT`) and `params`, and keeps `rawText` in `details` — see [Constraint violations](/api/crud#constraint-errors). Give whatever the engine reports; an empty hint still works (an FK violation then lists every foreign key with `params.ambiguous`). A `DbError` built by hand passes through unchanged.
:::

::: tip
Use `this._resolveInsertedId(data, dbGeneratedId, generated?)` in your insert methods to return the correct inserted ID. It prefers the user-supplied primary key value from the data over the DB-generated fallback (e.g., `RETURNING id`, `lastInsertRowid`). On a composite primary key:

- it returns the primary-key object keyed by logical field names, each part in read form (your `formatValue` `fromStorage` applied);
- each part comes from `data`, else from `generated` — the server-assigned column values you know exactly for that row (a `RETURNING` row), by physical column name;
- a part found in neither yields `undefined` for the whole id; `dbGeneratedId` is never used for a composite key.
:::

### Read

- **`findOne(query)`** — Find a single record matching the query. Returns the record or `null`. The `query` object contains `filter` (WHERE conditions) and `controls` (sort, limit, skip, select).
- **`findMany(query)`** — Find all records matching the query. Returns an array of records.
- **`count(query)`** — Count records matching the query filter. Returns a number.

### Update

- **`updateOne(filter, data)`** — Update a single record matching the filter. Returns `TDbUpdateResult` with `{ matchedCount, modifiedCount }`.
- **`updateMany(filter, data)`** — Update all records matching the filter.
- **`replaceOne(filter, data, expectedVersion?, opts?)`** — Full replacement of a single record (all columns overwritten, except those in [`opts.keep`](#kept-columns)).
- **`replaceMany(filter, data)`** — Full replacement of all matching records.

#### Versioned tables {#versioned-tables}

When the table declares [`@db.column.version`](/api/versioning), `this._table.versionColumnPhysical` names its stored column (`undefined` otherwise). The table layer has already removed `$cas` from the payload and rejected direct writes to the version field, so `data` never contains it. The adapter:

- **bumps** it by 1 in every `updateOne`, `updateMany`, `replaceOne` and `replaceMany`, in the same statement as the write — except when `opts.keepVersion` is set (below);
- **compares** it when `updateOne(filter, data, ops, expectedVersion)` or `replaceOne(filter, data, expectedVersion)` receives an `expectedVersion`: add `<column> = expectedVersion` to the match, so a stale version matches nothing and returns `{ matchedCount: 0, modifiedCount: 0 }`;
- **skips the bump** when the trailing `opts` argument of `updateOne(filter, data, ops, expectedVersion, opts)`, `updateMany(filter, data, ops, opts)` or `nativePatch(filter, patch, ops, expectedVersion, opts)` has `keepVersion: true` (`TDbUpdateOptions`). The table layer sets it when the patch writes only [`@db.column.version.exempt`](/api/versioning#version-exempt) fields, and never together with `expectedVersion` — throw if both arrive. `replaceOne`, `replaceMany` and inserts have no such option and always behave as above. An adapter that ignores `opts` keeps bumping, which is safe but does not honour the exemption. A hit without a bump can report `modifiedCount < matchedCount` when the values did not change; count rows by `matchedCount`;
- **defaults** it to `0` on insert when the engine has no DDL `DEFAULT` for it (document stores).

Use `versionColumnPhysical`, not `versionColumn`: `versionColumn` is the field name clients use in `$cas` and write bodies, and it differs from the stored column under a `@db.column` rename. SQL adapters get the bump and the comparison from `buildUpdate` in `@atscript/db-sql-tools` (pass it `versionColumnPhysical` and `expectedVersion`; for a `keepVersion` update pass `versionColumn: undefined`, which drops both the bump and the version predicate), the insert default from the `DEFAULT 0` that schema sync declares, and should pass `versionColumnPhysical` to `fillReplacePayload` so a full replace never resets the column.

**Version tokens.** An adapter whose store issues its own row version returns `true` from [`supportsVersionTokens()`](#supports-version-tokens); a table may then declare a string version field with [`@db.column.version.token`](/api/versioning#version-token), and `this._table.versionToken` is `true` (an adapter-facing getter, like `versionColumnPhysical`). The contract differs from the counter:

- **The store moves the token on every successful write** — `updateOne`, `updateMany`, `replaceOne`, `replaceMany`, `nativePatch` — and fills it on insert. The core never sends a bump: `_versionColumnFor()` returns `undefined`, and `data` never carries the column.
- **`expectedVersion` is a string** in `replaceOne`, `updateOne` and `nativePatch`: compare it by equality (for example send it as the store's precondition) and report a mismatch as `{ matchedCount: 0, modifiedCount: 0 }`.
- **Return the token with the row** on every read; a write returns no new token.
- A write without `expectedVersion`, and a delete, are yours to send as the store requires (for example unconditionally). The core refuses a versioned touch and `touchMany` on such a table (`NOT_SUPPORTED`).

The `expectedVersion` parameters are typed `TDbVersion` (`number | string`); an override typed `number` compiles too.

#### Change counters (`@db.onUpdate.inc`) {#change-counters}

`this._table.onUpdateIncPhysical` lists the stored columns of the table's [`@db.onUpdate.inc`](/api/defaults#on-update-inc) fields (empty when there are none). On patches the core hands you the increment as a regular field op (`ops.inc[col] = 1`), and fills `0` on insert — nothing to do. On **`replaceOne` and `replaceMany`** the core leaves these columns out of `data`, and the adapter must increment them in the same statement: `this._onUpdateIncOps(ops?)` returns `ops` with `inc: { <col>: 1 }` merged in for `buildUpdate`, and SQL adapters pass `onUpdateIncPhysical` as the fourth argument of `fillReplacePayload` so a full replace does not null the column. A document store rebuilding the row (`$replaceWith`) sets each counter to its stored value + 1.

#### Insert-only columns {#insert-only-columns}

A top-level [`number.timestamp.created`](/api/crud#replace-one) field is written by the insert only. On **`replaceOne` and `replaceMany`** the core leaves these columns out of `data`, and a full replace must keep the stored value. SQL adapters that take the replace column list from `replaceColumnsFor` (`@atscript/db-sql-tools`) already skip them (`TDbFieldMeta.insertOnly`). A document store that rebuilds the row copies the columns in `this._table.insertOnlyPhysical` from the stored row (on MongoDB, `$<col>` in the `$replaceWith` document). [`@db.writable.create`](/api/write-lifecycle) fields — every column of a create-only object included — are in `TDbFieldMeta.insertOnly` and `insertOnlyPhysical` too, so an adapter that keeps the columns above keeps them as well.

#### Kept columns {#kept-columns}

A `replaceOne` whose caller passed [`keep`](/api/crud#keep-fields) receives the columns to leave as stored in the trailing `opts` argument (`TDbReplaceOptions.keep`). `data` never carries them. They are stored column names, or dot paths into a nested object on an adapter whose `supportsNestedObjects()` is `true`. SQL adapters add them to the columns `fillReplacePayload` skips; a document store copies them from the stored row, creating the object around one only when the stored row has a value there. Return `true` from [`supportsReplaceKeep()`](#supports-replace-keep) once `replaceOne` honours the option.

### Delete

- **`deleteOne(filter)`** — Delete a single record matching the filter. Returns `TDbDeleteResult` with `{ deletedCount }`.
- **`deleteMany(filter, opts?)`** — Delete all records matching the filter. `opts.limit` (`TDbWriteLimit`) arrives only when `supportsWriteLimit()` returns `true` — see [Bounded writes](#supports-write-limit).

### Schema

- **`ensureTable(opts?)`** — Create the table/collection if it does not exist. Use `this._table.tableName`, `this._table.fieldDescriptors`, and `this._table.foreignKeys` to build the DDL — name FK columns by each FK's `physicalFields` / `physicalTargetFields` (`fields` / `targetFields` are the logical names and differ under `@db.column`). Branch on **`this._table.isView`** (or the exported `isAtscriptDbView()` guard) to create a view — never `instanceof AtscriptDbView`: a bundle can carry two copies of `@atscript/db`, and a false `instanceof` would create an empty physical table under the view's name. If your engine emits inline `FOREIGN KEY` constraints, omit those whose target is in `opts.deferForeignKeysTo` (schema sync creates a foreign-key cycle that way and adds the constraints through `syncForeignKeys()` once every member exists).
- **`syncIndexes(opts?)`** — Synchronize indexes between Atscript definitions and the database. Use `this._table.indexes` for the desired index state. In safe mode schema sync passes `TSyncIndexesOptions` naming indexes to leave as they are because the change they depend on was skipped: `keepPrimaryKey` (a skipped key rebuild — for an adapter whose primary key is an index, like MongoDB's `__pk`) and `keepColumns` (columns whose type change is pending — for index definitions that depend on the column type). Ignore it if neither applies.

::: tip
Data passed to insert/update/replace methods is **already processed** by the table layer — defaults applied, `@db.ignore` fields stripped, column names mapped. Your adapter only needs to translate to the database's native query language.
:::

## Capability Flags

Override these methods to declare what your database supports. All return `false` by default. The generic DB layer reads these flags and adapts its behavior automatically.

When a request asks for something your engine cannot do and neither a flag nor a more specific code covers it, throw `new DbError("NOT_SUPPORTED", [{ path, message }])` with a message naming the capability; moost-db answers it 400. The specific codes (`AGG_FN_NOT_SUPPORTED`, `REL_FILTER_NOT_SUPPORTED`, `GEO_NOT_SUPPORTED`, …) stay the answer where they apply. A plain `Error` is a server fault (500).

### `supportsNativePatch()`

Return `true` if your database handles array patch operators natively (e.g., MongoDB's `$push`, `$pull`). When `false`, the table layer decomposes patch operations into read-modify-write cycles using standard `updateOne`.

A native implementation must give the array that the documented [array patch operators](/api/update-patch) give: the same order of operators, the same handling of key props, `@expect.array.uniqueItems` and `@db.patch.strategy`. The built-in adapters all do, so an app can move between them without its patches changing meaning.

In that cycle the table reads the row with your `findOne` — with `lock: { mode: "update", wait: "block" }` when [`supportsReadLocks()`](#locking-reads) is `true`, so render it, or ignore it if your transactions already serialise writers — and decodes each patched column with your [`formatValue`](#formatvalue-field) `fromStorage`, as a read does. It uses the decoded value when it is an array; otherwise it takes the stored value, parsing JSON text, and throws `Cannot apply array patch operators to "<column>": its stored value is not an array` when that is no array either. The resulting array reaches `updateOne` as a plain array, not passed through `toStorage`, so your `updateOne` must be able to store a plain array in that column. See [Read-modify-write](/api/update-patch#read-modify-write). With `supportsNestedObjects()`, a patched array inside a nested object arrives as a dot-path key (`"box.labels"`), and the table reads its stored value from your nested row by that path; a merge-strategy object arrives field by field (`"stats.views": 5`), and a replace-strategy object that holds an array operator or a merge-strategy object arrives leaf by leaf, its omitted optional children as `null` (`"box.caption": null`, `"outer.inner.x": "9"`), so your `updateOne` / `updateMany` must set dot-path keys into the stored document.

[`updateMany` with array operators](/api/update-patch#array-ops-update-many) runs that cycle row by row inside your `withTransaction`: the table reads the primary keys of the matched rows with `findMany` (sorted by the key — a bounded call picks its first `limit` rows in its `sort` order), then their patched columns by key, in batches — both reads with `lock: { mode: "update", wait: "block" }` when [`supportsReadLocks()`](#locking-reads) is `true` — and calls your `updateMany(<primary-key filter>, data, ops, opts)` once per row with the resolved plain arrays. `opts.limit` never arrives on these calls, also not for a bounded `updateMany`. Nothing to implement beyond the methods above.

#### `nativePatchMany()` {#native-patch-many}

For an adapter whose `supportsNativePatch()` is `true`, an `updateMany` whose patch carries `$insert`, `$upsert`, `$update` or `$remove`, or writes a field inside an embedded object (a merge-strategy object, a `$replace` inside a nested object, a field operator in a merge-strategy object), calls the optional `nativePatchMany(filter, patch, ops?, opts?)`. Every other `updateMany` reaches your `updateMany` with the decomposed patch. `patch` and `ops` are what `nativePatch` receives, `filter` uses physical names, and every matching record must end as `nativePatch` would leave it — in one statement where your engine allows (MongoDB: `updateMany` with the update pipeline of `nativePatch`). There is no CAS: bump the version of every written record unless `opts.keepVersion` is set. `opts.limit` never arrives: a bounded `updateMany` reads the keys of its rows first and calls you once per batch with a filter holding them. Return the summed `{ matchedCount, modifiedCount }`; when the patch sets nothing (an operator with an empty item list on a table without a version column), count the matching records instead of writing.

Without `nativePatchMany`, the table reads the primary keys of the matched rows and calls your `nativePatch` once per row, by primary key, inside one `withTransaction` — correct, but one statement per row.

#### `nativePatchBatch()` {#native-patch-batch}

For an adapter whose `supportsNativePatch()` is `true`, a `bulkUpdate` of several rows passes the patches of its rows, in input order, to the optional `nativePatchBatch(items)` when the call needs no per-row result: no row carries nested relation data and there is no `check`. A row whose patch writes nothing and carries no `$cas` is not patched: the table counts it with your `count`, so the rows before it go in one call and the rows after it in the next. Each item (`TDbNativePatchItem`) holds what `nativePatch` receives for its row: `filter`, `patch`, `ops?`, `expectedVersion?` and `opts?`. Apply the items in input order, each as `nativePatch` would and each with its own CAS check (a stale `expectedVersion` matches nothing), so a later item sees what an earlier one wrote — in one round trip where your engine allows (MongoDB: one ordered `bulkWrite` of `updateOne`s with the update pipeline of `nativePatch`; an item whose pipeline sets nothing is counted between two of them). Stop at the first error and throw it as `nativePatch` would (a unique-index violation is `CONFLICT`): the items before it stay written unless the caller's transaction rolls back. Return `{ matchedCount, modifiedCount }` summed over the items.

Without `nativePatchBatch`, `bulkUpdate` calls your `nativePatch` once per row.

### `supportsReplaceKeep()` {#supports-replace-keep}

Return `true` when `replaceOne` leaves the columns in [`opts.keep`](#kept-columns) as stored. When `false`, a call whose `keep` names a field a replace could reset is refused with `NOT_SUPPORTED` before anything is written, also when every row carries a value for it. A `keep` naming only fields with their own rules (the key, the version, stamped and create-only fields, relations) is a plain replace. That includes an HTTP `PUT` of a controller whose [`keptOnReplace`](/http/customization#keptonreplace) names fields.

### `supportsNestedObjects()`

Return `true` if your database stores nested objects natively (e.g., MongoDB embedded documents). When `true`, the table layer skips flattening and passes nested objects as-is. When `false`, nested objects are flattened to `__`-separated column names (e.g., `address__city`).

### `supportsNativeForeignKeys()`

Return `true` if your database enforces FK constraints at the engine level (e.g., SQLite with `PRAGMA foreign_keys = ON`, PostgreSQL). When `true`, the table layer skips application-level cascade/setNull logic on delete. When `false`, the table layer handles cascade by finding and deleting/nullifying child records before the parent.

### `supportsNativeRelations()`

Return `true` to handle `$with` relation loading natively via database features like SQL JOINs or MongoDB `$lookup`. When `false`, the table layer uses application-level batch loading — issuing separate queries per relation and stitching results together.

### `supportsNativeViews()` {#supports-native-views}

Return `false` when your store has no views of its own — nothing like a SQL `VIEW` or a MongoDB view. `DbSpace` then reads a managed view through its entry table's adapter: only a [projection view](/views/view-types#read-through-on-backends-without-native-views) qualifies (rules T1–T6), any other is refused by `getView()` and the sync pre-flight, and schema sync creates nothing for it. Your adapter receives the entry table's reads with the view's filter AND-ed in and a `$select` of the view's columns — honour `query.controls.$select`, or an entry-only column reaches the view's rows. External views are unaffected. Default `true`; the memory adapter returns `false`.

### `supportsWithInRead()` {#supports-with-in-read}

Return `true` when your store returns related rows in the same response as the rows themselves — for example a remote service that embeds them. See [Relations Read in the Same Read](#with-in-read).

### `supportsVersionTokens()` {#supports-version-tokens}

Return `true` when your store issues the row version itself, so a table may declare a [version token](/api/versioning#version-token). Your contract: the token moves on every successful write — see [Versioned tables](#versioned-tables). Default `false`: a table with `@db.column.version.token` refuses every use.

### `supportsRelationFilters(mode)` {#supports-relation-filters}

Return `true` to receive [relational predicates](/api/queries#relational-filters) (`$some` / `$none`) in `mode`: `'read'` for the filters of find, count, search and `aggregate()`, `'write'` for mutation filters (`updateMany`, `replaceMany`, `deleteMany`, row scopes). Default `false`: the core rejects such a filter with `REL_FILTER_NOT_SUPPORTED` (`… in mutation filters` for writes) before your adapter sees it. All bundled adapters return `true` for both modes. What you receive is described in [Relational Predicates](#relational-predicates).

### `supportsNullsPlacement()` {#nulls-placement}

Return `true` when your reads honour a requested [NULL placement](/api/queries#nulls). Default `false`: the core then rejects an explicit `$nulls` with `INVALID_QUERY` before your adapter sees it, and drops `@db.sort.nulls` defaults. moost-db advertises the flag as `/meta.nullsPlacement`.

When `true`, the core hands you only entries that matter:

- **Reads taking a `DbQuery`** (`findMany`, `findOne`, `findManyWithCount`, `search`, `vectorSearch`, a native `$with` load): `controls.$nulls` maps a key of `controls.$sort` (physical name, like the `$sort` key) to `'first'` or `'last'`. It is present only for keys that can be `null`. Put `null` (and a missing value) before or after every value, in both directions; a `$sort` key without an entry keeps your engine's native order.
- **`aggregate()`**: `controls.$nulls` keys are `$sort` keys (group columns or computed aliases), and `controls.$select.rowOrder[i].nulls` places the `first` / `last` row order. A key without an entry keeps the "NULL is the smallest value" order.
- The primary-key tie-breaker the core appends never has an entry.

SQL adapters get the rendering from `db-sql-tools` (`orderKeySql` with a placement, driven by the dialect's `nullsSortLargest` / `nullsPlacementSyntax`).

### `supportsWriteLimit()` {#supports-write-limit}

Return `true` when `updateMany` / `deleteMany` can apply a [row bound](/api/crud#bounded-writes) in one statement. The bound arrives as `opts.limit` (`TDbUpdateOptions.limit` on `updateMany`, `TDbDeleteManyOptions.limit` on `deleteMany`): `{ limit, sort, nulls? }` with physical column names, the primary key already appended to `sort` as the tie-breaker. Write at most `limit` matching rows, the first ones in `sort` order (`orderByList` and `writeLimitWhere` in `@atscript/db-sql-tools` render the order and a key-subquery predicate). Default `false`: the core reads the first `limit` keys with `findMany` and calls your unbounded `updateMany` / `deleteMany` with `{ $and: [filter, keys] }`, so a bound works on every adapter without code. MySQL, PostgreSQL and SQLite return `true`.

A bounded write that affects no rows is followed by a one-row probe of the filter; if a row still matches (a concurrent writer took the picked rows), the core runs the write again, up to three more times, then throws a retryable `SERIALIZATION_FAILURE`. Override **`writeLimitIsAtomic()`** to return `true` when your native bounded statement passes over rows that vanish under it and takes the next matches itself (MySQL's `ORDER BY … LIMIT` scan, SQLite's single writer); the core then skips the probe. Default `false`.

### `supportsNativeValueDefaults()` (deprecated)

Deprecated and not consulted by the generic layer: static `@db.default "value"` values are filled SDK-side on every adapter before validation (so validators and write guards see the full row), and the SQL adapters emit their DDL `DEFAULT` clauses regardless of this flag. The built-in SQL adapters return `true` as a capability hint for tooling; a new adapter can leave the default `false`.

### `nativeDefaultFns()`

Return a `ReadonlySet<TDbDefaultFn>` of default function names that the database handles natively. Fields with these defaults are omitted from INSERT when no value is provided, letting the DB apply its own DEFAULT expression (e.g., `CURRENT_TIMESTAMP`, `gen_random_uuid()`).

```typescript
nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
  return new Set(['now', 'uuid'])  // DB handles NOW() and UUID() natively
}
```

The generic layer checks this in its defaults pass to decide whether to generate the value client-side or leave it for the DB.

A field descriptor carries its default as `defaultValue`: `{ kind: "value", value }` for `@db.default`, with the literal always as text (`@db.default 0` → `"0"`, the same as `@db.default '0'`), or `{ kind: "fn", fn, start? }` for a generated default. `parseDefaultLiteral(designType, literal)` from `@atscript/db` returns the value an insert fills: the text for a `string`, `decimal` or `long` field, else the parsed JSON. Use it to backfill existing documents.

`"store"` admits [`@db.default.store`](/api/defaults#default-store) fields: your store fills such a value when the insert leaves it out, and the SDK never does. Return a store-filled primary key in `insertedId` / `insertedIds`, as for an auto-increment key — `returning`, write checks and nested children read it there. A value the caller sends reaches you: the store decides. Without `"store"` in the set, a table with such a field refuses every use.

### `supportsColumnModify`

This is a **property** (not a method). Set to `true` if the adapter can handle column type changes in-place via `ALTER TABLE MODIFY COLUMN` (e.g., MySQL, PostgreSQL) without requiring table recreation. The generic sync layer will delegate type changes to `syncColumns()` instead of requiring `@db.sync.method "recreate"` or `"drop"`.

```typescript
supportsColumnModify = true;
```

### `canFilterField(fd)` / `canSortField(fd)`

Per-field vetoes consulted by the core query guard (every read, `aggregate()`, `updateMany` / `deleteMany`) and by moost-db's `/meta.fields` + request gate — a `false` rejects the path with `INVALID_QUERY` before your translator runs. Defaults: `canFilterField` returns `false` for JSON-stored columns (`fd.storage === 'json'`) and encrypted fields; `canSortField` also vetoes `@db.json` / array design types and `geoPoint`. Override `canFilterField` when your engine can compare inside JSON storage (MongoDB and the memory adapter return `!fd.encrypted`).

`canFilterField` vetoes **value comparison** only. An entry whose sole operator is `$exists: <boolean>` is accepted on any stored, non-encrypted column regardless of it, so your filter translator must handle `$exists` on JSON columns too, with the portable ["holds a value"](/api/queries#existence) meaning: `null` and missing are both absent (SQL `IS [NOT] NULL`; for a document store, `$ne: null` / `null` rather than key presence). A `$geoWithin` entry likewise bypasses it and is validated against `isGeoSearchable()` instead.

`@atscript/db` exports the same rule for custom gates and tooling: `canFilterLeaf(fd, predicate, adapter, ops?)` answers whether a leaf accepts a filter entry of class `predicate` (`TFilterPredicate`: `'compare' | 'exists' | 'geo'`) — `adapter` is anything with `canFilterField(fd)` and `isGeoSearchable()` (an adapter or a readable), plus an optional [`filterOps(fd)`](#filter-ops); `geo` needs a `db.geoPoint` leaf on a geo-searchable adapter. Given `ops`, the entry's operators, each must also be in the adapter's `filterOps(fd)` list when it defines one. `narrowerFilterOps(fd, adapter)` lists the operators of the non-compare classes a leaf accepts (what `/meta` reports as `filterOps` without a list), `listedFilterOps(fd, adapter)` the operators of the adapter's list the leaf's type accepts (`undefined` without a list), and `acceptedOperatorsHint(ops)` renders the ` (accepted operators: …)` suffix used in rejections. `collectQueryPaths(query)` returns `filter` as `{ path, predicate, ops }` entries, one per occurrence (`ops`: the entry's operators, `$eq` for a bare value).

### `filterOps(fd)` {#filter-ops}

```typescript
filterOps(fd: TDbFieldMeta): readonly (ComparisonOp | "$geoWithin")[] | undefined
```

The filter operators your adapter executes on a field, when that is fewer than its type takes — for example an adapter for a remote service whose fields each accept a few operators. The default `undefined` means no restriction. `ComparisonOp` is `@uniqu/core`'s operator union (`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$regex`, `$exists`).

- **The list only narrows.** What a field accepts is the type's rule above (`canFilterField`, the `$exists` and `$geoWithin` rules, `@db.encrypted`) intersected with the list. An entry passes only when every one of its operators is listed: a bare value counts as `$eq`, a RegExp — bare or as the operand of `$eq` / `$ne` — as `$regex`, and a sole `$exists` is checked too. An empty list refuses every filter, `$exists` included.
- **Refusals.** The core guard and moost-db's request gate refuse an unlisted operator with `INVALID_QUERY` (HTTP 400), entry code `FIELD_NOT_PERMITTED`: `Cannot filter on "name" — the adapter does not accept $ne on this field (accepted operators: $eq, $in)`. The list applies wherever a filter reads the field: the root filter, `$or` / `$not`, mutation filters, a conditional aggregate's `$where`, a relational predicate's operand (checked against the related table's adapter).
- **`/meta`.** `fields[P].filterOps` lists the operators of your list the field accepts, also on a filterable field; `filterable` is `false` when no comparison operator remains. See [GET /meta](/http/crud#get-meta).
- **Keys.** The core's own reads use the guard too — relation loads, nested writes, foreign-key checks, cascades — and they read a primary-key or foreign-key field with `$eq` and `$in`. A list on such a field without both makes the table refuse every use: `Table "<name>": filterOps of key field "<path>" must include $eq and $in — …`. The version column is read by no core filter, so it may have any list, `[]` included.

An object-null filter (`{ address: null }` on a stored object) is not checked against the lists of the object's fields; your adapter answers it.

## Reporting store failures {#store-failures}

An adapter over a remote store (a service behind HTTP, a hosted database) reports a failure of the store itself with one of three `DbError` codes. A plain `Error` is a fault of the server's code (HTTP 500); these codes say that the store behind the adapter failed:

| Code              | When                                                                                                                                                             | moost-db |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `STORE_FAILED`    | The store failed to answer the call, could not be reached, or refused the adapter's own access (its credentials or session).                                     | 502      |
| `STORE_TIMEOUT`   | The store did not answer in time. A timed-out write may still have been applied.                                                                                 | 504      |
| `STORE_THROTTLED` | The store refused the call for its rate limits. Put the wait in `params.retryAfter` (seconds, a positive number): moost-db then sends `Retry-After`, rounded up. | 429      |

```typescript
import { DbError, type DbErrorCode } from "@atscript/db";

function storeError(code: DbErrorCode, message: string, cause: unknown, retryAfter?: number) {
  const params = retryAfter ? { retryAfter } : undefined;
  return new DbError(code, [{ path: "", message, params }], undefined, { cause });
}

async function send(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    const code = (error as Error).name === "TimeoutError" ? "STORE_TIMEOUT" : "STORE_FAILED";
    throw storeError(code, "The data store did not answer", error);
  }
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after"));
    throw storeError(
      "STORE_THROTTLED",
      "The data store is busy",
      await res.text(),
      wait > 0 ? wait : undefined,
    );
  }
  if (res.status >= 500 || res.status === 401 || res.status === 403) {
    throw storeError("STORE_FAILED", "The data store failed to answer", await res.text());
  }
  return res;
}
```

- **Keep `message` generic.** It reaches HTTP clients as the error's message. The store's own error — its text, URL, status — belongs in `cause`: moost-db logs every 5xx `DbError` with its `cause` and never sends it.
- **Answers about the data keep their codes.** A duplicate key is still `CONFLICT` ([constraint errors](/api/crud#constraint-errors)), an operation the store does not offer `NOT_SUPPORTED`. The store codes are for the store failing, not for what it says about the request.
- **Not `retryable`.** `DbError.retryable` promises that re-running the whole transaction may succeed (lock contention); a store failure makes no such promise. A caller that retries decides itself, and waits `retryAfter` first.

## Transaction Support

Override three protected methods to enable transactions:

```typescript
protected async _beginTransaction(): Promise<unknown> {
  // Start a transaction, return opaque state (e.g., a session or client object)
  const client = await this.pool.connect()
  await client.query('BEGIN')
  return client
}

protected async _commitTransaction(state: unknown): Promise<void> {
  const client = state as PoolClient
  await client.query('COMMIT')
  client.release()
}

protected async _rollbackTransaction(state: unknown): Promise<void> {
  const client = state as PoolClient
  await client.query('ROLLBACK')
  client.release()
}
```

The `state` value you return from `_beginTransaction` is passed to commit and rollback. Use it to carry database-specific context (e.g., a MongoDB `ClientSession`, a dedicated connection from a pool).

Transaction context is tracked via `AsyncLocalStorage` — nested `withTransaction()` calls within the same async chain automatically reuse the existing transaction. Inside any method, call `this._getTransactionState()` to retrieve the current transaction state.

Map your engine's contention errors to the retryable `DbError` codes on every statement and in `_commitTransaction`, since a serialization failure or a deadlock can surface at `COMMIT` too: a deadlock victim as `DEADLOCK`, a lock not granted in time as `LOCK_TIMEOUT`, a transaction that could not be serialized as `SERIALIZATION_FAILURE`. Keep the driver error as `cause` (`new DbError(code, [{ path: "", message }], undefined, { cause: error })`). Callers retry on `retryable`; see [Retrying](/api/transactions#retrying). A `COMMIT` that fails on the client (a timeout, a lost socket) leaves the transaction in an unknown state: discard that connection instead of returning it to a pool. The bundled SQLite adapter follows the same contract for `SQLITE_BUSY`, at `BEGIN IMMEDIATE` and in schema statements too.

A single-row write that is one statement — one row, no `guard` / `check`, no nested navigation data, and foreign keys enforced by the database (or none) — calls your adapter **outside** any transaction: `insertMany([row])`, `insertManyIgnore([row])` (with `opts.inCallerTransaction: false`), `replaceOne`, `updateOne` / `nativePatch` (or `count` for an empty patch). A batch, a guarded or checked write, a nested write, an array-operator read-modify-write and an application-level FK check still run inside `withTransaction`. If your `insertMany` or `insertManyIgnore` opens its own transaction, a one-row call reached this way can skip it when that row is a single atomic statement.

### Locking reads and isolation levels {#locking-reads}

These two capabilities default to off, so a third-party adapter fails closed:

- **`supportsReadLocks()`** defaults to `false`, and a [locking read](/api/transactions#locking-reads) throws `LOCK_NOT_SUPPORTED`. Return `true` to receive the lock on `DbQuery.lock` (`{ mode: 'update' | 'share', wait: 'block' | 'nowait' | 'skipLocked' }`) in `findOne` / `findMany`. The core sets it only on a table read inside your owner's `withTransaction` scope. A SQL adapter can append `readLockSql(query.lock)` from `@atscript/db-sql-tools`, or pass the lock as `buildSelect`'s last argument. An engine whose transactions already serialise writers may return `true` and ignore the lock. Map the engine's NOWAIT / lock-timeout / deadlock errors on the **read** path to `LOCK_TIMEOUT` / `DEADLOCK`.
- **`isolationLevels()`** defaults to empty, and `withTransaction(fn, { isolation })` throws `ISOLATION_NOT_SUPPORTED`. Return the levels you support (`ALL_ISOLATION_LEVELS` for all three), then apply `opts.isolation` in `_beginTransaction(opts)`. The core validates the level before it calls you. If every transaction already runs at a fixed level (SQLite: serializable), override `_inherentIsolation()` so nested requests join under the default `join: 'atLeast'`. A nested [`join: 'same'`](/api/transactions#join) ignores the inherent level and compares the level the outermost call asked for.

### Advanced: Custom Transaction Flow

If your database has a specialized transaction API (e.g., MongoDB's `session.withTransaction()`), override `withTransaction()` directly and use `_runInTransactionContext(state, fn, isolation)` to set up the shared context. This ensures that nested adapters within the same async chain see the same transaction state. If a context already exists (nesting), it is reused.

An override keeps `isolation` and `join` working with three calls:

```typescript
override async withTransaction<T>(fn: () => Promise<T>, opts?: TTransactionOptions): Promise<T> {
  // 1. validate: unknown level or `join`, `join` without `isolation`, a level isolationLevels() lacks
  const isolation = this._checkIsolation(opts)
  if (this._getTransactionState() !== undefined) {
    // 2. nested: apply the `join` rule to the open transaction (INVALID_QUERY, ISOLATION_MISMATCH)
    this._checkJoin(isolation, opts?.join)
    return fn()
  }
  // 3. outermost: open the transaction with your engine's API, record the requested level
  return this.client.transaction((session) => this._runInTransactionContext(session, fn, isolation))
}
```

`_checkJoin(requested, join)` does nothing when no level is requested or no transaction of this adapter is open. The third argument of `_runInTransactionContext` is the level the outermost call asked for, which a nested `join: 'same'` compares with. The `'atLeast'` check uses `_inherentIsolation() ?? isolation`, as the built-in `withTransaction` does. Without that argument, a nested call that names a level always fails `'same'`, and fails `'atLeast'` unless your adapter has an inherent level.

## Adapter Hooks

These optional methods are called during table initialization when the table scans its type metadata.

### `onBeforeFlatten(type)`

Called before field scanning begins. Use this to extract table-level adapter-specific annotations.

```typescript
onBeforeFlatten(type: TAtscriptAnnotatedType): void {
  // Example: read a table-level annotation
  const engine = type.metadata?.get('db.mysql.engine')
  if (engine) this.tableEngine = engine as string
}
```

### `onFieldScanned(field, type, metadata)`

Called for each field during the scanning process. Fields nested under navigation relations (`@db.rel.to/from/via`) are never delivered to this callback — adapters do not need to filter them.

A field a [thin view](/views/#thin-views) inherits from its entry table arrives without its index and search-index annotations (`db.index.*`, `db.search.*`, and an adapter's own `db.<adapter>.index.*` / `db.<adapter>.search.*`): those indexes are the table's.

```typescript
onFieldScanned(
  field: string,
  type: TAtscriptAnnotatedType,
  metadata: TMetadataMap
): void {
  // Example: register vector search fields
  const vector = metadata.get('db.search.vector')
  if (vector) this.vectorFields.set(field, vector)
}
```

### `onAfterFlatten()`

Called after all fields are scanned. Finalize any computed state here. You can access the fully populated `this._table` at this point.

```typescript
onAfterFlatten(): void {
  // Example: build search index configuration from collected fields
  this.searchConfig = buildSearchConfig(this.textFields, this.vectorFields)
}
```

### `getAdapterTableName(type)`

Return an adapter-specific table name, or `undefined` to fall back to `@db.table` or the interface name.

```typescript
getAdapterTableName(type: TAtscriptAnnotatedType): string | undefined {
  // Example: read from a custom annotation
  return type.metadata?.get('db.postgres.table') as string | undefined
}
```

### `getMetadataOverrides()`

Return metadata overrides applied during the build pipeline. Called after field scanning/classification, before field descriptors are built. Use this to adjust primary keys, inject synthetic fields, or register unique constraints — instead of mutating metadata via back-references.

```typescript
getMetadataOverrides(meta: TableMetadata): TMetadataOverrides | undefined {
  // Example: MongoDB always uses _id as primary key
  return {
    primaryKeys: new Set(['_id']),
  }
}
```

## ID Preparation

Override `prepareId(id, fieldType)` to transform primary key values before they are used in queries. This is called when building filters for `findById`, relation loading, and other ID-based lookups.

```typescript
prepareId(id: unknown, fieldType: TAtscriptAnnotatedType): unknown {
  // Example: convert string IDs to MongoDB ObjectId
  return new ObjectId(id as string)
}
```

The default implementation returns `id` unchanged.

A key part reaches `prepareId` checked against the key field's type: a value the field cannot hold never reaches it (the lookup matches no row), a boolean part arrives as a boolean, and a number part may arrive as numeric text (`"7"`, what a URL carries) — an engine that binds query parameters converts it; a store that compares values strictly converts it here. Read the field's column type with `resolveDesignType(fieldType)` (exported by `@atscript/db`): it reads `T | null` as `T` and number literals (`1 | 2 | 3`) as `"number"`. The primary key of a row is prepared the same way on insert, so a key is written and looked up as one type.

Throw when `id` cannot be a value of the column — MongoDB does for text that is no `ObjectId`, PostgreSQL for an integer outside its `SMALLINT` / `INTEGER` / `BIGINT` range. A by-id lookup (`findById`, `GET /one`, `deleteOne` by id) then matches no row without a read, and a write keyed by that value (an insert, `updateOne` / `replaceOne` by the key fields) fails with the error you threw.

## Native Operations

### Native Patch

If `supportsNativePatch()` returns `true`, implement `nativePatch(filter, patch)`. Convert patch operators (e.g., `{ $push: { tags: 'new' } }`) to your database's native update operations and return `TDbUpdateResult` with `{ matchedCount, modifiedCount }`. When `supportsNativePatch()` returns `false` (the default), the table layer decomposes patch operations into read-modify-write cycles.

Nested objects in `patch` follow the [patch strategy](/api/update-patch#embedded-object-patches): merge an object only at the paths `mergeStrategyPaths(type)` from `@atscript/db/validator` returns — the merge-strategy objects a patch reaches by their own path. Any other object a patch reaches by its own path is replaced: its omitted optional children become `null`, except the paths `writeOnlyPaths(type)` from `@atscript/db/validator` returns, which stay as stored when the patch omits them ([write-only fields](/api/update-patch#write-only-fields)); a `$update` or `$upsert` item keeps the same paths of the element it matches (`writeOnlyPaths` of the element type). `storedObjectType(type)` from `@atscript/db` returns the object type stored behind a field — the object itself, or the `T` of a field typed `T | null` — and `undefined` for anything else, so a walker treats a nullable object like the object.

### Native Relation Loading

If `supportsNativeRelations()` returns `true`, implement `loadRelations(rows, withRelations, relations, foreignKeys, tableResolver?)`. Enrich the provided rows in place with related data using your database's native features (e.g., MongoDB `$lookup`, SQL JOINs). When `supportsNativeRelations()` returns `false` (the default), the table layer handles relation loading by issuing separate queries per relation.

The relation's `$sort`, `$skip` and `$limit` apply to the related rows of each parent row. The generic loader reads a paged `to` / `from` relation for all parent rows at once with `findManyPerPartition(query, partitionBy)`: `findMany`, except that `$skip` / `$limit` apply to each group of rows sharing the values of the `partitionBy` columns (physical names), the rows of a group in `$sort` order. The default reads `findMany` without `$skip` / `$limit` and pages each group in memory; override it to page in the database (the SQL adapters use `buildPartitionedSelect` from `@atscript/db-sql-tools`, a `ROW_NUMBER()` window). A native loader applies the controls per parent row too.

A native loader must apply the relation's [`@db.rel.filter`](/relations/navigation#db-rel-filter) (the generic loader does): `relationStaticFilter(relation)` from `@atscript/db` returns it as logical filters split by side, `{ target?, junction? }` — AND `target` into the related rows and, on a `via` relation, `junction` into the junction rows. A `null` foreign key loads nothing (`null` / `[]`), even where the engine considers `null` equal to `null`. A `$with` entry that names no relation of the table throws `unknownWithRelation(name)` from `@atscript/db`: a `DbError("INVALID_QUERY")` whose entry (path `$with`) has code `UNKNOWN_RELATION`, the same error the generic loader throws.

A `from` / `via` relation finds its foreign key by the name the related table's foreign key gives the source rows: the source readable's `relationTableName` — its own table name, or, for a managed view that inherits relations from its entry ([thin views](/views/#thin-views)), the entry table's. Use it instead of `tableName` when you look the foreign key up.

## Relations Read in the Same Read {#with-in-read}

When [`supportsWithInRead()`](#supports-with-in-read) returns `true`, the core never loads relations for your tables. Instead each row read — `findOne`, `findMany`, `findManyWithCount`, `search` / `searchWithCount`, `vectorSearch` / `vectorSearchWithCount`, `geoSearch` / `geoSearchWithCount` — receives the request's `$with` tree in `query.controls.$with`, as resolved entries (`TResolvedWith` from `@atscript/db`):

| Member    | Content                                                                                                                                                                                                                                  |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`    | `'to'`, `'from'` or `'store'` (a [`@db.rel.store`](/relations/navigation#db-rel-store) relation)                                                                                                                                         |
| `nav`     | The navigation field: put the related row(s) under this name                                                                                                                                                                             |
| `isArray` | `true`: an array of related rows; `false`: one row or `null`                                                                                                                                                                             |
| `target`  | `{ table, name, adapter }` of the related table, as in [`ResolvedRelationFilter`](#relational-predicates)                                                                                                                                |
| `query`   | The related table's query, as its own `findMany` would receive it: physical names, the entry's filter AND the relation's [`@db.rel.filter`](/relations/navigation#db-rel-filter), `$sort`, `$select`; nested entries in `controls.$with` |

Return every row with each requested relation under its navigation name — `null` or `[]` when there is none. The core then converts the related rows through their own table (field mapping, value formatters, decryption) at every depth. A row without a requested relation fails the read with an `Error` naming your adapter: it is a defect of the adapter.

The entries carry no join keys: you correlate the rows yourself, by `nav`. They never carry `$skip` / `$limit` — the core refuses a request that pages a relation with `NOT_SUPPORTED` (HTTP 400). Apply `$sort` in your request, or refuse the read.

**Authorization contract.** An entry's `query.filter` and `query.controls.$select` may carry server authorization: a controller's [`validateControls`](/http/customization#validatecontrols) conjoins row scopes into a `$with` entry, and a permission layer may narrow its fields. Apply every entry as given, at every depth, or refuse the whole read with `NOT_SUPPORTED`. Never drop a filter or a `$select`: the core does not check the related rows you return.

A table on such an adapter refuses every use (an `Error` at the first use) when:

- the adapter's `supportsNativeRelations()` is `true` as well;
- it has a `@db.rel.via` relation — a junction table is read on its own;
- a navigation field is named like a stored column (`@db.column 'author'` on another field next to an `author` navigation) — the related rows travel in the row under the navigation name.

A related table on another store ([`sharesStoreWith`](#relational-predicates) false) is refused with `NOT_SUPPORTED`. `table.loadRelations()` refuses too (`NOT_SUPPORTED`): request relations with `$with` on the read.

## Relational Predicates {#relational-predicates}

When [`supportsRelationFilters(mode)`](#supports-relation-filters) returns `true`, a filter reaching your adapter may hold `{ <nav>: { $some | $none: <operand> } }`. The core has already guarded it (limits, the related table's field rules) and resolved it: the operand is a `ResolvedRelationFilter` with physical names on every side. Your adapter only renders it.

`walkFilter` from `@uniqu/core` hands such an entry to the visitor's `relation(field, op, operand)` callback and does not recurse into the operand. A visitor without `relation` throws when it meets one, so **every `walkFilter` visitor that can see a translated filter must implement it** — the WHERE renderer, but also any visitor you use for counts, deletes or search filters.

| `ResolvedRelationFilter` member | Content                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`                          | `'to'`, `'from'`, `'via'` or `'store'` (a [`@db.rel.store`](/relations/navigation#db-rel-store) relation, correlated by your store — no `pairs`, no `junction`)                            |
| `nav`                           | The logical navigation field (for error paths)                                                                                                                                             |
| `source`, `target`              | `{ table, name, adapter }` — `table` is the adapter's `resolveTableName()` (schema-qualified), `name` the bare table / collection name                                                     |
| `pairs`                         | `to` / `from`: `[{ source, target }]` physical columns, one per key part — a related row has `target.<pair.target> = source.<pair.source>`. Empty for `via`; absent for `store`            |
| `junction`                      | `via` only: `{ table, name, adapter, toSource: [{ junction, source }], toTarget: [{ junction, target }], filter? }` — `filter` is the junction part of `@db.rel.filter`                    |
| `filter`                        | The operand on the target: physical names, value formatters applied, nested predicates resolved the same way, the target part of `@db.rel.filter` ANDed in. `{}` matches every related row |

`ResolvedRelationFilter` is a union on `kind`: narrow on `kind` before reading `pairs` (TypeScript refuses `pairs` on the union; the type of each member is `ResolvedKeyRelationFilter` / `ResolvedStoreRelationFilter`). Only an adapter whose [`supportsWithInRead()`](#supports-with-in-read) is `true` can receive a `store` node — a table with a `@db.rel.store` relation is refused on any other adapter.

Render `$some` as "a related row exists" and `$none` as "none exists". A `null` component of the source key relates to nothing — `$some` false, `$none` true — even where the engine compares `null` equal to `null` (MongoDB's aggregation `$eq` does). Render nested predicates inside the operand against the related row, not the outer one.

Helpers exported from `@atscript/db`:

- `isResolvedRelationFilter(value)` — the operand type guard (a `Symbol.for` brand, so it holds across two loaded copies of `@atscript/db`, ESM and CJS).
- `containsRelationFilter(filter)` — a cheap pre-scan; keep predicate-free filters on your existing fast path.
- `forEachResolvedRelation(filter, visit, nested?)` — visits every resolved predicate of a translated filter (operands and junction filters included), e.g. to load related data before evaluating, or to detect a predicate that reads the table being written.
- `relationStaticFilter(relation)`, `andFilters(...parts)`, `isRelationOp`, `RELATION_OPS`, `REL_FILTER_MAX_DEPTH`, `REL_FILTER_MAX_NODES` (core limits, server predicates included).

**Same store.** The core renders a predicate only when the related (and junction) table's adapter `sharesStoreWith` the source's: by default the same adapter class and the same transaction owner (`_transactionOwner()` — see [Transaction Support](#transaction-support); the driver, pool or client) — two connections of one class are different stores. Override it when one owner serves several databases (the MongoDB adapter also compares the database name). Otherwise the predicate is a `REL_FILTER_NOT_SUPPORTED`.

**SQL adapters on `@atscript/db-sql-tools`** get the rendering from `createFilterVisitor` / `buildWhere`: a correlated `EXISTS (SELECT 1 FROM <target> AS "_rf1" WHERE "_rf1"."<col>" = <outer>."<col>" …)`, `NOT EXISTS` for `$none`, a junction `JOIN` for `via`; parameters keep their textual order, so `finalizeParams` numbering is unaffected. The outer columns are qualified with the source table's name, which is right whenever the statement's FROM is the bare table. **A statement that aliases its FROM must pass the quoted alias** as `qualifier` in `TFilterVisitorOptions`; an unqualified or wrongly qualified outer column would bind to the subquery's table:

```typescript
// SELECT … FROM "items" AS "t" WHERE …
const where = buildWhere(dialect, filter, {
  columnRef: (column) => `"t".${dialect.quoteIdentifier(column)}`,
  qualifier: '"t"',
});
```

A write whose predicate reads the table being written may need engine-specific handling (MySQL rejects it with error 1093 — see [MySQL § Relational predicates](./mysql#relational-predicates)). A document store without correlated subqueries can resolve the matching ids first and write by id, as the [MongoDB adapter](./mongodb#relational-predicates) does.

## Schema Sync Methods

These optional methods enable the schema sync system (`asc db sync`) to introspect, diff, and apply changes to your database. Implement them if you want automatic schema migration support.

### Introspection

#### `getExistingColumns()`

Return the current table structure as an array of `TExistingColumn` (name, type, nullability, default, PK status). The sync system diffs these against the current Atscript field descriptors to determine what has changed. Query `information_schema.columns` or your database's equivalent to build the result. Flag a generated column with `generated: true` — see [Derived columns](#derived-columns).

Report each default as your database stores it. Schema sync compares defaults by value (`1` = `true`, `1.0` = `1`, key order of JSON ignored). If your database cannot report some defaults exactly, implement the optional `reportedDefault(desired, field)`. It returns the form in which a model default comes back. A live default equal to that form counts as unchanged. For example, MySQL reports a 4-byte character of a literal default as `?`:

```typescript
reportedDefault(desired: string): string {
  return desired.replace(/[\u{10000}-\u{10FFFF}]/gu, '?')
}
```

Nullability and default changes need DDL only on an adapter that has `supportsColumnModify` with `syncColumns`, or that implements both `recreateTable` and `getExistingColumns`. An adapter without `getExistingColumns` is snapshot-based: schema sync only records such a change in its stored snapshot and issues no DDL, even when the adapter implements `recreateTable`.

#### `getExistingColumnsForTable(tableName)`

Same as `getExistingColumns()` but for an arbitrary table name (not the adapter's own table). Used by schema sync's `plan()` to inspect a table under its old name before a rename operation.

#### `tableExists()`

Return whether the table/collection exists in the database. Used by schema-less adapters (e.g., MongoDB) that skip column introspection. The sync system uses this to determine create vs. in-sync status.

#### `getExistingTableOptions(tableName?)`

Return the current table-level options from the live database. This is the primary source for option diffing (DB-first strategy). Returns an array of `TExistingTableOption` (key-value pairs) or `undefined` if the adapter cannot introspect table options. `tableName` is the OLD name of a table about to be renamed — schema sync introspects a pending `@db.table.renamed` table under that name, as it does with `getExistingColumnsForTable()`; default to the adapter's own table when it is omitted.

#### `getDesiredTableOptions()`

Return table-level options as declared by Atscript annotations. Called after `onBeforeFlatten`/`onAfterFlatten`, so adapter-specific state (e.g., engine, charset, capped options) is already populated. Values are stringified for consistent comparison against existing options.

#### `destructiveOptionKeys(changed)`

Return a `ReadonlySet<string>` of option keys where a value change requires full table recreation (drop + recreate). Option keys not in this set are treated as non-destructive changes and handled by `applyTableOptions()`. `changed` lists the options that differ (`{ key, oldValue, newValue }`), for an option that can be changed in place in one direction only.

```typescript
destructiveOptionKeys(): ReadonlySet<string> {
  // Changing the engine requires recreation
  return new Set(['engine'])
}
```

#### `rowLosingOptions(changed)`

Optional. For the changes in `changed` after which the database deletes rows by itself (a shorter expiry), return a map from the option key to a sentence that names the rows. Schema sync still applies such a change with `applyTableOptions()`, warns with the sentence in the plan and the run, and leaves the change out in safe mode.

#### `isTableDrifted(safe)`

Optional. Whether the stored table is no longer what was synced: nothing, or something else, stands under its name, or one of its options differs. Schema sync asks it on every run and does not report `up-to-date` then, although the schema hash matches. In a `safe` run, a difference that safe mode leaves out does not count. Implement it only for a kind of table that the database replaces by an ordinary one when a write comes first.

#### `syncRefusals(changes)`

Optional. Return one text for each reason why the changes schema sync found cannot be made to this table. `plan()` and `run()` then report them as the table's errors and issue no DDL for it. Called for every table that exists, with `{ diff, options, renamedFrom, syncMethod, safe }`.

#### `hasRows(tableName?)`

Whether the table has at least one row (`SELECT EXISTS`/`LIMIT 1`, not a count). Schema sync uses it in its pre-flight phase to check a primary-key change on a populated table (see `countKeyViolations`); `tableName` is the OLD name of a table about to be renamed. The base class provides a default — `count() > 0` for the adapter's own table, a full scan on some engines — that returns `undefined` ("cannot tell") for any other `tableName`, which schema sync turns into a refusal asking for an override. Override it with a probe that accepts a table name.

#### `countKeyViolations(columns, tableName?)`

Optional. How many rows of the live table the given columns cannot hold as a primary key: rows with a `NULL` (or missing value) in one of them, plus every row sharing its values with another — one query (`buildKeyViolationCount(dialect, quotedTable, columns)` from `@atscript/db-sql-tools` renders it for SQL engines). Schema sync calls it before rebuilding the primary key of a populated table: `0` → `rebuildPrimaryKey` (or `recreateTable`) runs with the rows in place; more → the run is refused with the count. Without it, a key change on a populated table is refused. `tableName` is the OLD name of a table about to be renamed.

#### `getReferencingForeignKeys(tableName, schema?)`

Live foreign keys that **reference** `tableName` from any table in the database, as `{ table, fields, targetFields }[]` — including tables whose models are no longer in the inventory. Schema sync uses it to drop removed tables children-first, to refuse dropping a table an unmanaged table still references, and to refuse a primary-key change a live constraint depends on. `schema` is the table's `@db.schema`, passed for a removed table that declared one; otherwise use the bound table's. Omit it on engines without physical foreign keys.

#### `getObjectKind(name, schema?)` {#getobjectkind-name}

`'table' | 'view' | 'materialized' | undefined` for the object stored under `name`. Schema sync refuses a run when a physical table sits where a managed view is declared (or a view where a table is declared), and uses it to check whether an FK target or a view source outside the inventory exists at all. `schema` is that object's `@db.schema`; otherwise use the bound table's. Adapters without it skip the check.

### Applying Changes

#### `syncColumns(diff)`

Apply column-level changes from a computed diff. The diff object contains `added`, `renamed`, and `typeChanged` arrays. Execute `ALTER TABLE ADD COLUMN`, `RENAME COLUMN`, and `ALTER COLUMN TYPE` statements (or equivalent DDL) for each entry. Returns a `TSyncColumnResult` indicating what was applied.

When stored values must move between column layouts (an object field losing `@db.json`, or a text column becoming a JSON column of a union with a string member — see [Values moving between column layouts](/sync/what-gets-synced#json-column-copy)), schema sync calls two optional primitives: `copyFromJsonColumn(source, targets: TJsonCopyTarget[])` and `jsonifyTextColumn(column)`. Without them it refuses such a table. Dialects on `@atscript/db-sql-tools` implement `jsonExtractText`, `jsonExtractValue` and `jsonFromText` and run `buildJsonColumnCopy` / `buildJsonifyText`.

#### `recreateTable()`

Full table recreation with data migration. Used when structural changes cannot be handled by `ALTER TABLE` (e.g., column drops in SQLite, or when `@db.sync.method "recreate"` is specified). Typical pattern: create a temporary table with the new schema, copy data (only columns of `this._table.storedDescriptors` that exist in both old and new — never a generated column), drop the old table, rename the temp table to the original name. Run it in a transaction where the engine's DDL is transactional. Where DDL auto-commits (MySQL), drop the temp table when a step fails before the original is gone; after that the temp table holds the only copy of the rows, so keep it and name it in the error.

#### `renameTable(oldName)`

Rename the table from `oldName` to the adapter's current table name. Used when `@db.table.renamed` is present. Make it a no-op when `oldName` no longer exists and the new name does (the built-in adapters do): a run that renamed the table and then stopped — a failing data step, a crash — retries the rename on the next sync.

#### `afterSyncTable()`

Post-sync hook called after all table operations (columns, indexes, FKs) are complete. Adapters can use this for finalization work such as resetting auto-increment sequences to match existing data.

#### `applyTableOptions(changes)`

Apply non-destructive table option changes. Called for each changed option that is not in `destructiveOptionKeys()`. Destructive changes go through `dropTable()` + `ensureTable()` or `recreateTable()` instead.

#### `rebuildPrimaryKey(change)`

Rewrite the table's primary key from `change.from` to `change.to` (physical column names). Called on an **empty** table, or a populated one whose rows already satisfy the new key (`countKeyViolations` answered `0`) — keep the rows; after new columns were added and before stale ones are dropped, so both column sets exist. Adapters without it fall back to `recreateTable()`. Keep it to one atomic statement where the engine allows (MySQL `ALTER TABLE … DROP PRIMARY KEY, ADD PRIMARY KEY (…)`, PostgreSQL `DROP CONSTRAINT …, ADD PRIMARY KEY (…)`).

### Destructive Operations

Sync-owned drops must **never cascade**: if something outside the inventory depends on the table, fail — schema sync turns the failure into an `error` entry and keeps the table tracked.

#### `dropTable()`

Drop the adapter's own table. Used by `@db.sync.method "drop"` for tables with ephemeral data.

#### `dropTableByName(name, schema?)` {#droptablebyname-name}

Drop a table by name, without needing a registered readable. Used by schema sync to remove tables that are no longer present in the schema. A missing table is not an error. `schema` is the table's `@db.schema` when it declared one — drop it there; an engine without schemas ignores it. The base class throws `… is not supported by this adapter`; schema sync then reports every removed table as an `error` entry and keeps it tracked.

#### `dropTablesByName(names, schemas?)`

Drop a group of mutually referencing tables (a foreign-key cycle whose members are all being removed) as one operation. `schemas[i]` is the `@db.schema` of `names[i]`. The base class loops over `dropTableByName()`; override when your engine needs the group in one statement (PostgreSQL `DROP TABLE a, b`) or FK enforcement toggled around it (SQLite `PRAGMA foreign_keys`).

#### `dropColumns(columns)`

Drop specific columns from the table. Used by schema sync to remove stale columns no longer in the Atscript definitions.

#### `dropIndexesForColumns(columns)`

Drop managed (`atscript__`-prefixed) indexes that reference any of the given columns. Called by schema sync **before** `dropColumns` — engines like SQLite refuse to drop a column while an index still references it, and a composite index that survives by name must be rebuilt without the removed column (`syncIndexes` recreates it afterwards). Implement this if your engine does not cascade index drops on `DROP COLUMN`, or if an index can make the drop fail — MongoDB implements it because a unique index on a required field indexes an unset field as `null`, so `$unset` collides on the second document.

### Views

#### `ensureView(view)`

Create or update a database view. Called when the adapter's readable is a view — detect that structurally with `this._table.isView` / `isAtscriptDbView(this._table)`, never with `instanceof AtscriptDbView` (see [Schema](#schema)). The `view` parameter contains the view definition, including the source table, joins, and filter expressions; `view.getViewColumnMappings()` already excludes `@db.ignore` fields.

On an adapter that stores nested objects, a mapping carries `pick` when the view field declares only part of the object it reads: `{ city: true, address: { zip: true } }` names the keys to return, at every level. Project those keys, never the object whole (the rest, `@db.writeOnly` fields included, is no part of the view), and keep a `null` or missing object `null`.

An entry or join source may be another view (render it like a table), and a join is addressed by its `scope`: the physical `targetTable`, or the alias name of a [`@db.alias` join](/views/#join-aliases-and-self-joins). When the two differ, alias the physical source under the scope name (`LEFT JOIN "employees" AS "Manager"`) — conditions, filters and `resolveRefSource(ref).table` use the scope name. The `@atscript/db-sql-tools` view builder does this for you.

`viewPlan.entrySchema` and each join's `targetSchema` carry the source's `@db.schema`. An engine with schemas renders such a source qualified and keeps column references bare: `"schema"."table" AS "table"`. The view builder does this when the dialect sets `schemaQualified: true` (the PostgreSQL and MySQL dialects do). A materialized view (`viewPlan.materialized`) is yours to render natively or as a plain view — see [`refreshView()`](#refresh-view).

#### `dropViewByName(name, schema?)`

Drop a view by name. Used by schema sync to remove views that are no longer present in the schema, and to drop a managed view before recreating it. A missing view is not an error. `schema` is the view's `@db.schema` when it declares one. Drop whatever kind lives under the name — PostgreSQL issues `DROP MATERIALIZED VIEW` for a materialized one. The base class throws, like `dropTableByName()`, and sync reports the view as an `error` entry.

#### `refreshView()` {#refresh-view}

```typescript
refreshView?(): Promise<void>
```

Optional. Re-run the query of the bound `@db.view.materialized` view, so its stored rows reflect its sources again (PostgreSQL: `REFRESH MATERIALIZED VIEW`). [`AtscriptDbView.refresh()`](/views/querying-views#refreshing-materialized-views) calls it for a materialized managed view only. Leave it out when your engine has no materialized views and you render them as plain, always-live views — `refresh()` is then a no-op.

#### `viewRenderRevision()` {#view-render-revision}

```typescript
viewRenderRevision(): string | undefined
```

Schema sync recreates a managed view only when its definition changes, so a fix to how your adapter renders views would never reach views created before it. Return a revision string and bump it in the release that changes what an existing view returns: the revision is part of every managed view's sync snapshot, so each managed view of your adapter is recreated once (`plan()` reports it as `alter`) on the first sync that sees the new revision. External views are never affected. The default `undefined` adds nothing to the snapshot. The method runs on the adapter bound to each view, so it may answer per view: the PostgreSQL adapter returns `"1"` for materialized views only and `undefined` for the rest.

```typescript
class MyAdapter extends BaseDbAdapter {
  // Bump when ensureView() renders an unchanged view differently
  override viewRenderRevision(): string {
    return "2";
  }
}
```

#### `viewCapabilities()` {#view-capabilities}

```typescript
viewCapabilities(): ReadonlySet<"compute" | "firstJoin">
```

The managed-view features `ensureView()` renders: `compute` — [computed columns](/views/computed-columns) (`TViewColumnMapping.expr`); `firstJoin` — [first-row joins](/views/#first-row-joins) (`TViewJoin.first`). Schema sync refuses a view that uses a feature missing from the set (`… is not supported by this adapter (viewCapabilities())`). A direct `ensureTable()` call for such a view throws the same message before your `ensureTable()` runs: `BaseDbAdapter` wraps it when it is bound to a managed view, so you do not need your own check. The default is **empty** — fail-closed, so an adapter never receives a view it would render wrong (a renderer that ignored `TViewJoin.first` would produce a plain, row-multiplying join). Return `ALL_VIEW_CAPABILITIES` (from `@atscript/db`) once you render both:

- **Computed column** — a mapping with `expr` reads no source column (`sourceColumn` is `""`); its leaves name other columns of the same view by `viewPath` (computed leaves included — inline them). Evaluate in IEEE double, `NULL` for a `NULL` operand, `NULL` for division by zero. A renderer of your own calls `assertExprArity(node, path)` on each operation node, or `assertExprTreeArity(expr, path)` once per tree, both from `@atscript/db`: a node with more arguments than its operator takes throws `INVALID_QUERY` instead of losing a term (`renderArith` from `@atscript/db-sql-tools` already does). Keep computed columns out of `GROUP BY`. A `@db.view.having` ref may name one: render its expression there, not the SELECT alias, because MySQL binds a bare HAVING name that matches a `GROUP BY` column to that column.
- **First-row join** — of the target rows matching `condition`, join only the first by `first.order` (keys qualified with the target, the primary key `first.key` already appended). `NULL` is the smallest value (first in `asc`).

SQL adapters on `@atscript/db-sql-tools` get both from the view builder once the dialect implements `castDouble` ([below](#calendar-buckets)).

```typescript
import { ALL_VIEW_CAPABILITIES, BaseDbAdapter } from "@atscript/db";

class MyAdapter extends BaseDbAdapter {
  override viewCapabilities() {
    return ALL_VIEW_CAPABILITIES;
  }
}
```

#### `viewJoinPruning` {#view-join-pruning}

```typescript
viewJoinPruning: boolean; // default false
```

A read of a managed view may [skip the `left` joins it does not need](/views/querying-views#performance-unused-joins-are-skipped). The core only plans the skip; your read path applies it. Set `viewJoinPruning` from your adapter option once your reads honour it. The bundled MySQL, SQLite and MongoDB adapters default it to `true`, and `db.getAdapter(View).viewJoinPruning = false` turns it off for one view. When it is on and the bound readable is a managed view:

- `queryReadColumns(query, kind, partitionBy?)` from `@atscript/db` returns the physical columns the read uses (`kind`: `'rows' | 'count' | 'aggregate'`). `undefined` means every column.
- `this._table.readPlan(columns)` (`AtscriptDbView.readPlan`) returns `undefined` when no join can be skipped. Otherwise it returns a variant with `plan` (the view plan without the skipped joins) and `columns` (the column mappings that remain). Read through that definition instead of the stored view. An external view always returns `undefined`.

SQL adapters on `@atscript/db-sql-tools` call `viewReadSource(dialect, readable, tableName, query, kind, partitionBy?)`. It returns the table name unchanged, or the pruned definition as a derived table aliased under the view's name (a `TSqlFromSource`). The read builders (`buildSelect`, `buildAggregateSelect`, `buildAggregateCount`, …) accept that value in place of a table name. The optional `SqlDialect.derivedMergeHint(alias)` adds an optimizer hint to the SELECT that reads it (MySQL: `/*+ MERGE(…) */`).

### Derived columns {#derived-columns}

A [`@db.column.derived`](/api/storage#derived-columns) field (`field.derived` set on its descriptor) needs work only on SQL adapters. On an adapter whose `supportsNestedObjects()` is `true` the core maps the field to its source path and leaves it out of `columnDescriptors`, so nothing reaches the adapter.

- **DDL** — in `ensureTable()` and for the `added` entries of `syncColumns()`, render the field as a generated column over `derivedColumnExpr(dialect, field)` (from `@atscript/db-sql-tools`), without `NOT NULL` or `DEFAULT`. The expression calls your dialect's `jsonExtract` hook ([below](#calendar-buckets)), which becomes required.
- **Introspection** — `getExistingColumns()` returns `generated: true` for generated columns.
- **Changes** — a derived column never appears in `typeChanged`, `nullableChanged` or `defaultChanged`. Any drift is a `derivedChanged` entry that schema sync applies itself as `dropIndexesForColumns()` → `dropColumns()` → `syncColumns({ added })`.
- **Writes** — the core drops derived values from every write payload; `recreateTable()` copies `storedDescriptors`, which leave them out.

### Foreign Keys

#### `syncForeignKeys()`

Synchronize foreign key constraints between Atscript definitions and the database. Uses `this._table.foreignKeys` for the full FK definitions; compare and create constraints on the physical columns (`physicalFields` / `physicalTargetFields`). Without this method, schema sync recreates the table to change its foreign keys (when the adapter implements `recreateTable()`). See [Foreign key sync helper](#foreign-key-sync-helper).

#### `dropForeignKeys(fkFieldKeys)`

Drop FK constraints identified by their canonical local column key (sorted physical local column names, comma-joined). Called by the sync executor before column operations to remove stale FKs that would otherwise block `ALTER COLUMN`.

### Type Mapping

#### `typeMapper(field)`

Map a field's metadata to the adapter's native column type string. Receives the full field descriptor (`TDbFieldMeta` with design type, annotations, PK status, etc.) for context-aware type decisions — e.g., `VARCHAR(255)` from `maxLength`, `SERIAL` for numeric PKs, `JSONB` for `@db.json` fields. Used by schema sync to detect column type changes (comparing the desired type from `typeMapper` against the existing type from `getExistingColumns`).

A type that depends on other tables — the MySQL adapter maps a string column a foreign key references to `VARCHAR` — can ask the space: keep it in [`registerSpace`](#register-space) and call `space.getReferencedFields(table.tableName, table.schema)`, the fields of that table a `@db.rel.FK` of a registered table points at. Schema sync registers every type it syncs before it calls `typeMapper`.

A `T | null` field's descriptor carries `T` as its `type` (with the field's own annotations), so the mapper sees `T`'s tags. On adapters that flatten objects, `field.optional` is `true` for every column that can hold `NULL`: an optional or `T | null` field, a field inside an optional or `| null` object, or a leaf that only some members of a union of objects declare. `this._table.getMetadata()` answers the same per logical path: `presence(path)` (`"required"` / `"nullable"` / `"partial"`) and `isNullable(path)`. A null test on a whole object reaches your filter translator already rewritten to `$exists` on the fields `objectLeaves(path)` lists.

#### `prepareTypeMapper()`

Resolve any runtime state `typeMapper` depends on — e.g. detecting whether a vector extension is installed. Schema sync calls this **before** hashing the desired schema. The contract: `typeMapper` must return the same string at hash time and at DDL time; if its output can change based on lazily-detected capabilities, perform that detection here, or the stored hash will never match and sync will re-run on every boot.

#### `formatValue(field)`

Return a value formatter for a field, or `undefined` if no formatting is needed. Called once per field during the build phase. The returned formatter(s) are cached and applied during write preparation, filter translation, and read reconstruction.

Can return:

- A bare function: used as `toStorage` only (write + filter paths)
- A `TValueFormatterPair` with `toStorage` and `fromStorage`: bidirectional formatting (`toStorage` may be left out — a read-only pair)
- `undefined`: no formatting needed

```typescript
formatValue(field: TDbFieldMeta): TValueFormatterPair | undefined {
  // Example: MySQL TIMESTAMP stored as datetime string, exposed as epoch ms
  if (field.designType === 'date') {
    return {
      toStorage: (v: unknown) => new Date(v as number).toISOString(),
      fromStorage: (v: unknown) => new Date(v as string).getTime(),
    }
  }
  return undefined
}
```

This avoids per-value method dispatch — only fields that need formatting get a formatter function, and the generic layer skips fields without one.

**View columns.** On a view column that holds a table field's values — the column it reads, or the `min` / `max` over it, through views over views — `field.viewSourceField` is that table field's descriptor (its `type` carries the table field's annotations, `defaultValue` its default). Decide storage-dependent conversions (a native temporal column, a DECIMAL read as text) from `field.viewSourceField ?? field`, never from the view field's own annotations. Other view columns (`count`, `sum`, `avg`, `@db.compute`, an external view's) have none.

**Exact kinds.** On a `decimal` / `long` column (scalar storage, not encrypted, not inside a JSON value) the core composes its own step around yours:

| Path                                     | Order                     | What your formatter sees / returns                                                                                                                                                                                        |
| ---------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Write and filter comparand (`toStorage`) | core step, then yours     | a `long` arrives as its canonical integer text (`5`, `5n`, `" +05"` → `"5"`); a `decimal` number as its text, a decimal string as written. Return the engine's value (a BigInt, a `Decimal128`, an exact numeric literal) |
| Read (`fromStorage`)                     | yours, then the core step | return the engine's value or text; the core makes a number / bigint / engine object (`Long`, `Decimal128`) its text and passes a string through untouched — never canonicalized                                           |

Every read path gets the core step — rows, grouped rows and the inserted id (`_resolveInsertedId`). On a nested-object adapter (`supportsNestedObjects()`), formatters of nested document paths (`"price.amount"`) are applied to writes, patches and reads by walking plain nested objects — never an array or a `@db.json` value — and the caller's objects are copied, not changed. `TableMetadata.longFields` lists the physical columns of `long` fields on relational adapters — use it to read 64-bit integers exactly (a driver's bigint mode) on the statements of a table that has one. `TableMetadata.exactFields` maps every column the core treats as a `decimal` / `long` to its kind (scalar, not encrypted, not inside a JSON value) — `uniqueKeyTuple(row, fields, meta.exactFields)` keys such columns by value, as a unique index has them; a view column mapping's `exact` names the kind of a column over such a source. A numeric-string comparand of a `number` column reaches your filter renderer as a JS number.

`@atscript/db` exports the steps (`readDecimal`, `readLong`, `writeDecimal`, `writeLong`) and `canonicalLong`, `compareExact`, `exactKey` for engines that compare text and must compare exact values by value (the memory adapter does). `numericToNumber(value)` (`@atscript/db`) turns numeric text or a bigint read for a `number` column into a JS number. `@atscript/db-sql-tools` exports `longParam(value)` (canonical long text → `bigint`, for engines that bind a long as an integer) and `viewNumberReadsText(field, readsText)` (whether a view's `number` column may read as engine text and needs `numericToNumber`).

#### `exactComparand(kind, text)` {#exact-comparand}

Optional. A `$having` comparand of an exact-kind alias — a `sum` / `avg` / `min` / `max` / `first` / `last` holding a `decimal` or `long` (an `avg` of a long holds a decimal), or such an inner column at the outer level of a [two-level aggregate](/api/two-level-aggregates) — reaches your renderer as `exactComparand(kind, text)`'s result, `text` being the comparand as the kind's text (a number written out, a long canonical; `$in` / `$nin` elements one by one). Without the hook the text is used. Implement it when your engine cannot compare a computed exact value with text by value:

```typescript
override exactComparand(kind: TExactKind, text: string): unknown {
  // SQLite: an aggregate has no column affinity — compare a REAL / INTEGER
  return kind === "long" ? BigInt(text) : Number(text);
}
```

A `$having` comparand of a `number` alias (counts, sums of numbers, expressions) still arrives as a JS number. Row filters on columns go through `formatValue`, not this hook.

## Index Sync Helper

`BaseDbAdapter` provides `syncIndexesWithDiff()` — a template method that handles the diff algorithm for index synchronization. `BaseDbAdapter` implements `syncIndexes()` and `planIndexes()` over one protected method, `_syncIndexes(dryRun, opts?)`. Implement that method with the helper and pass `dryRun` through. You provide the three database-specific primitives:

```typescript
protected override async _syncIndexes(dryRun: boolean): Promise<TIndexChange[]> {
  return this.syncIndexesWithDiff({
    dryRun,
    listExisting: async () => {
      // Return existing indexes as [{ name: string, columns?: string[] }].
      // Include the ordered column list so the helper can detect definition
      // drift (e.g. a composite index that gained a member keeps its name).
      return this.pool.query(
        'SELECT indexname AS name FROM pg_indexes WHERE tablename = $1',
        [this._table.tableName]
      )
    },
    // Only where index names are shared by a whole schema or database
    indexName: (index) => tableIndexName(this._table.tableName, index.key),
    createIndex: async (index, name) => {
      // Create a single index under `name` — index has fields, type ('plain'|'unique')
      const cols = index.fields.map(f => `"${f.name}" ${f.sort}`).join(', ')
      await this.pool.query(
        `CREATE ${index.type === 'unique' ? 'UNIQUE ' : ''}INDEX "${name}"
         ON ${this.resolveTableName()} (${cols})`
      )
    },
    dropIndex: async (name) => {
      await this.pool.query(`DROP INDEX "${name}"`)
    },
    // Optional: index types this helper should not build (null = skip silently)
    skipIndex: (index) => (index.type === 'fulltext' ? null : undefined),
  })
}
```

The helper:

1. Lists existing indexes via `listExisting`
2. Filters to managed ones (those with the `atscript__` prefix)
3. Creates missing indexes via `createIndex`
4. Rebuilds plain/unique indexes whose column list no longer matches the model (only when `listExisting` provides `columns`)
5. Drops stale indexes via `dropIndex`

You can override the prefix via the `prefix` option (defaults to `'atscript__'`).

A failing `createIndex` / `dropIndex`, such as a unique index over duplicate rows, does not stop the rest. The helper collects the failures and throws them together after the pass, and schema sync reports them on the table's entry. A retryable `DbError` (`DEADLOCK`, `LOCK_TIMEOUT`, `SERIALIZATION_FAILURE`) is the exception: the helper rethrows it at once, because the remaining indexes would meet the same lock. With no failure collected before it, the error is rethrown as it is. After collected failures the helper throws a new `DbError` with the same code, message and `cause`, whose `errors` are the original entries followed by one `{ path: "", message: "<label> failed", details: "<the failure's message>" }` per collected failure, so schema sync can report them too. Branch on `code` or `retryable`, not on the error's identity. Map your engine's contention errors inside `createIndex` / `dropIndex` like any statement ([Transaction Support](#transaction-support)), or the helper collects them as ordinary failures. `createFailureCollector(what)` from `@atscript/db` is the same collector for batches of your own: run each operation through `attempt(label, op)`, then call `throwIfAny()`.

The helper returns the changes it made as `TIndexChange[]` (`{ name, action: 'add' | 'drop' | 'rebuild' | 'rename' }`). With `dryRun: true` it computes the changes and issues no DDL. `syncIndexes()` reports the work on the run entry and `planIndexes()` on the plan entry, both marked `alter`. An adapter that overrides `syncIndexes()` itself instead plans no index work, and a `syncIndexes()` that returns `void` reports none.

**Physical names.** An index is created, compared and dropped by its physical name: `index.key` (`atscript__<type>__<name>`, unique within the table), or what `indexName(index)` returns. When your engine's index names are unique per database or schema instead of per table (SQLite, PostgreSQL), return `tableIndexName(tableName, index.key)` from `@atscript/db`: it adds the table and stays within 63 bytes. Without it, two tables that index a field of the same name clash. Do not create indexes with `IF NOT EXISTS`: the helper only creates what is missing, and a name that is taken must fail instead of being skipped. An index missing under its name is looked up under `formerIndexNames(index)` (default: its `key`; add the name under the table's `renamedFrom`). When one exists, `renameIndex(from, to)` renames it in place. Implement it where a foreign key depends on the unique index it references, because such an index cannot be dropped. Without `renameIndex` the index is rebuilt under the new name, created before the old one is dropped.

Two more options keep a converged schema free of false index work:

- `skipIndex(index)` names an index this helper does not build. Return a warning string for an index this database cannot build, such as a geo index without its extension; the warning is logged on a real sync. Return `null` to skip silently, for example an index type your adapter builds itself. Return `undefined` to build the index. A skipped index is neither created nor reported as missing.
- `isUnmanaged(name)` excludes prefixed indexes your adapter maintains itself, which are never dropped as stale.

`renderDesiredDefinition(index)` compares what a column list does not show. Return the part of the definition you care about, rendered the way `listExisting` reports it in an entry's `definition` (for example the text search configuration of a fulltext index); when both are defined and differ, the helper drops and recreates the index. Return `undefined` to skip the comparison.

Any artifacts you sync outside the helper, such as FTS shadow tables, should be added to the returned list. `createChangeRecorder(dryRun, attempt?)` (from `@atscript/db`) records such changes: its `apply(change, label, op)` runs `op` unless `dryRun` is set, then records `change`. Given a collector's `attempt`, a failed `op` is collected and its change not recorded. A retryable `DbError` is rethrown instead.

### Foreign key sync helper

Relational adapters can report foreign-key work too. `syncForeignKeys()` returns `TForeignKeyChange[]` (`{ fields, targetTable?, action: 'add' | 'drop' }`) with the constraints it added or dropped against the live table. The optional `planForeignKeys()` computes the same list without DDL. `targetTable` may be left out on a dropped constraint.

`syncForeignKeysWithDiff()` does the diff. It drops live constraints the model does not declare and adds declared ones the table lacks, matched by their sorted local columns. A failing statement throws.

```typescript
async syncForeignKeys() { return this.fkSync(false) }
async planForeignKeys() { return this.fkSync(true) }

private fkSync(dryRun: boolean) {
  return this.syncForeignKeysWithDiff({
    dryRun,
    // Map of constraint name → local column names
    listExisting: () => this.readForeignKeyConstraints(),
    dropConstraint: (name) => this.exec(`ALTER TABLE … DROP CONSTRAINT "${name}"`),
    addConstraint: (fk) => this.exec(`ALTER TABLE … ADD ${foreignKeySql(qi, fk)}`),
  })
}
```

## Grouped Queries {#grouped-queries}

### `aggregate(query)`

```typescript
aggregate(query: DbQuery): Promise<Array<Record<string, unknown>>>
```

Override to support [grouped queries](/api/aggregation); the default throws `DbError("NOT_SUPPORTED")` (HTTP 400). The table validates the query, maps logical names to physical ones, and hands you a `DbQuery` whose `controls.$groupBy` is a `string[]` and whose `controls.$select` is a `UniquSelect`: `asArray` lists the plain grouped fields, `aggregates` the `{ $fn, $field, $as? }` entries, `buckets` the calendar buckets. `UniquSelect` rejects any other `$select` entry when it is constructed (`INVALID_QUERY`, `Unsupported $select entry at index i`), so your translator only ever sees those three kinds.

Return one row per group, with physical names for grouped fields and each computed entry under its output key — `resolveAlias(expr)` from `@atscript/db/agg` (`$as`, else `{fn}_{field}`; `count(*)` → `count_star`). The table reverse-maps the rows. Match the portable semantics: `null` and missing values form one group, `count(field)` counts non-null values, `sum` / `avg` ignore nulls. `$count: true` returns `[{ count: N }]`, the number of groups that survive `$having`. SQL adapters get all of this from `buildAggregateSelect` / `buildAggregateCount` in `@atscript/db-sql-tools`. Before rendering a `$fn`, re-assert it with `assertAggregateFn(fn)` from `@atscript/db/agg`.

### Aggregate functions {#aggregate-functions}

```typescript
aggregateFns(): ReadonlySet<AggregateFn> // 'sum' | 'count' | 'avg' | 'min' | 'max' | 'countDistinct' | 'first' | 'last'
```

The aggregate functions your `aggregate()` renders. The default is `sum`, `count`, `avg`, `min` and `max`. The core rejects any other known function [with `AGG_FN_NOT_SUPPORTED`](/api/aggregation#validation-and-errors) before it calls `aggregate()`, so your adapter never receives a function it did not list. moost-db's [`/meta`](/http/crud#get-meta) advertises the set as `aggregateFns`. The same set gates managed views: schema sync refuses a view whose `@db.agg.*` field uses a function missing from it. Conditional aggregates (the `@db.agg.*` second argument) are not a separate capability — an adapter that renders views renders them.

`first` and `last` are not in the default set either: they read a representative row ordered by `controls.$select.rowOrder` — see [Aggregate expressions](#aggregate-expressions).

To support `countDistinct` too, return `ALL_AGGREGATE_FNS` (exported from `@atscript/db`) and follow its semantics: count the **distinct non-null** values of `$field` in each group. `null` and missing values are never counted, a group of only nulls counts `0`, and `'*'` never reaches you (the core rejects `countDistinct(*)`). Distinctness may follow the engine's collation. The value must be a number by the time `$having` and `$sort` see it. For example, MongoDB collects a set with `$addToSet` and turns it into its non-null size before `$having`. SQL adapters built on `buildAggregateSelect` / `buildAggregateCount` render `COUNT(DISTINCT col)` already, in `SELECT` and `HAVING`, and only need to return the set.

```typescript
import { ALL_AGGREGATE_FNS, BaseDbAdapter, type AggregateFn } from "@atscript/db";

class MyAdapter extends BaseDbAdapter {
  override aggregateFns(): ReadonlySet<AggregateFn> {
    return ALL_AGGREGATE_FNS;
  }
}
```

`assertAggregateFn` accepts every known function, `countDistinct` included; its type `TDbAggregateFn` is uniqu's full `AggregateFn`. `AGG_FN_SQL` from `@atscript/db-sql-tools` maps only the single-name functions — `countDistinct` renders as `COUNT(DISTINCT x)`.

### Conditions, field lists and two-level aggregates {#nested-aggregates}

```typescript
supportsConditionalAggregates(): boolean // default false
supportsDistinctFieldLists(): boolean // default false
supportsNestedAggregates(): boolean // default false
```

Each opts in to one shape. Without it the core rejects the query before `aggregate()` is called — `AGG_WHERE_NOT_SUPPORTED`, `AGG_FIELD_LIST_NOT_SUPPORTED`, `AGG_NESTED_NOT_SUPPORTED` — and moost-db advertises the flags as `/meta.conditionalAggregates`, `distinctFieldLists` and `nestedAggregates`. SQL adapters built on `buildAggregateSelect` / `buildAggregateCount` get all three by setting the dialect's `conditionalAggregate` (`"filter"` or `"case"`) and `countDistinctColumns`.

- **Conditions.** `controls.$select.aggregates[i].$where` and `exprAggregates[i].where` are filters translated like the query filter (physical names, storage values; never `$some` / `$none` or `$geoWithin`, never on `first` / `last`). Aggregate exactly the rows your adapter's filter returns for the same condition (`aggregate(f, x | w)` must equal `aggregate(f ∧ w, x)`, NULL handling included); a `sum` over no matching value is `null`, a count `0`. Keep an always-false condition (`$in: []`, `$or: []`) a condition — never drop it. Use `aggregateColumns(expr)` (from `@atscript/db`) to read an aggregate's columns.
- **Field lists.** A `countDistinct` `$field` may be a `string[]` of physical columns: count distinct combinations, skipping a row with any `NULL` column.
- **Two-level aggregates.** `controls.$from` is the inner level's `DbControls` — its `$select` lists every inner column (each `$groupBy` key, then the computed entries); run it over the query's filter and the root `$search`. The root controls aggregate its rows and read inner columns: a key by its physical name, a computed column by its alias. Outer calendar buckets read an inner column (`bucket.fd` is the timestamp field it holds), and an outer `rowOrder` ends with the inner `$groupBy` columns.

### Aggregate expressions {#aggregate-expressions}

```typescript
supportsAggregateExpressions(): boolean // default false
```

Return `true` when `aggregate()` renders [arithmetic](/api/aggregation#arithmetic-expressions) and, if `aggregateFns()` lists them, `first` / `last`. The default is `false`: a query with an expression entry then fails with `AGG_EXPR_NOT_SUPPORTED` before `aggregate()` is called, and a function missing from `aggregateFns()` with `AGG_FN_NOT_SUPPORTED`. moost-db advertises the flag as `/meta.aggregateExpressions`.

For an adapter that returns `true`, `controls.$select` (a `UniquSelect`, physical names throughout) additionally carries:

- `exprAggregates` — `{ fn: 'sum' | 'avg' | 'min' | 'max', alias, expr, names }`: aggregate `fn` over the per-row expression `expr` (`names`: the columns it reads);
- `exprs` — `{ alias, expr, names }` in dependency order: expressions evaluated after grouping, whose field leaves name an alias defined earlier (an aggregate, `first` / `last`, another expression) or a grouped column;
- `firstLast` — `{ fn: 'first' | 'last', column, alias }`, kept out of `aggregates`, with `rowOrder` — `{ column, desc, nulls? }[]` with the primary key already appended (`nulls`: see [`supportsNullsPlacement()`](#nulls-placement)) — giving the order of the rows within each group;
- `computedAliases` — every output alias but the calendar buckets', in emit order (aggregates, `exprAggregates`, `firstLast`, `exprs`), and `sources` — the field descriptors of the columns every single-field aggregate reads (`sum`, `avg`, `min`, `max`, `first`, `last`, …), for an engine that cannot aggregate a type as stored (a `sum` of a decimal kept as text). `sources` is filled on every grouped query, not only for an adapter that returns `true`.

`expr` is the `@db.compute` tree (`AtscriptExprNode`: a number, `{ field }`, or `{ op, args }` with `+ - * /`, `neg`, `coalesce`). Keep its semantics: IEEE double, a `null` operand gives `null`, division by zero is `null`. `NULL` order keys sort smallest, and the pick is deterministic because `rowOrder` ends with the primary key. A `sum` over no non-null value is `null`, and an ungrouped query is [one group](/api/aggregation#representative-row-first-last) even over no rows. SQL adapters get all of it from `buildAggregateSelect` / `buildAggregateCount` (`renderArith` is the shared expression renderer, `orderKeySql` the NULL-smallest order key); a dialect opts into `booleanAggregates` (the stand-ins for `MIN` / `MAX` over a boolean) and `mapQueryError` (a driver error → `DbError`, run by `mapQueryErrors`, e.g. `arithOverflowError()` for a double overflow). In process, `evaluateExpr(expr, leaf)` from `@atscript/db` evaluates a tree with the shared semantics.

### Calendar buckets {#calendar-buckets}

```typescript
calendarBucketUnits(): ReadonlySet<BucketUnit> // 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year'
```

The [calendar-bucket](/api/calendar-buckets) units your adapter can group by. Return `ALL_BUCKET_UNITS` (exported from `@atscript/db`) when you implement all six. The default is an empty set: the core then rejects every bucket source with `BUCKET_NOT_SUPPORTED` ([errors](/api/calendar-buckets#errors)) before calling `aggregate()`, and moost-db's `/meta` advertises no `bucketUnits` and no `bucketable` field. moost-db re-reads this method (and `isGeoSearchable()`) when building its capability index, so the answer may change after construction or schema sync.

::: warning Returning `ALL_BUCKET_UNITS`
`ALL_BUCKET_UNITS` includes `hour`. An adapter that returns it advertises hourly buckets, so it must render hour labels — or return an explicit set without `hour` (`new Set(BUCKET_UNITS.filter((u) => u !== "hour"))`, `BUCKET_UNITS` from `@uniqu/core`) until it does. `ALL_BUCKET_UNITS` may grow: return it only if your adapter renders every unit the core knows.
:::

Returning a unit commits `aggregate()` to handle it:

- **Read the buckets from `controls.$select.buckets`** — `TResolvedBucket` entries (exported from `@atscript/db`) carrying `alias`, `field` (the physical column or document path), `unit`, `tz` (a canonical IANA name, already validated), `weekStart` / `weekStartIso` (1 = Monday … 7 = Sunday), and `fd`, the source field's descriptor.
- **Resolve keys by alias.** A `$groupBy`, `$sort` or `$having` key that equals a bucket's alias means that bucket: `controls.$select.bucketByAlias(key)` returns it. Aliases never collide with column names.
- **Produce the label contract.** The value is the `YYYY-MM-DD` local date of the bucket's first day in `tz` — for `hour`, the local wall-clock hour `YYYY-MM-DDTHH:00`, read from the zone's local time (truncating the UTC instant to the hour is wrong for +05:30 or +05:45 zones); `null` for a `null`, missing or non-numeric source and for instants outside `[BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT)` (exported by `@uniqu/core`). For an in-process implementation, `bucketer(unit, tz, weekStart)` from `@uniqu/core` returns a labelling function — the memory adapter and the SQLite function use it.
- **Never fall back silently.** When the engine cannot resolve a zone, throw `bucketTimeZoneUnavailable(message)` from `@atscript/db` — a `DbError("BUCKET_TZ_UNAVAILABLE")` on path `$select`, HTTP 501 — rather than returning `null` or UTC labels.

For SQL adapters built on `@atscript/db-sql-tools`, implement two optional `SqlDialect` members instead:

- **`calendarBucket?(quotedCol: string, b: TResolvedBucket): string`** — the label expression over one column. It must be **parameter-free**: the builders render it in `SELECT`, `GROUP BY` and `HAVING`, and PostgreSQL matches `GROUP BY` expressions structurally. Inline the zone with `sqlTimeZoneLiteral(b.tz)`, which re-checks the name's charset before quoting it. Handle each unit explicitly and throw on any other — never a catch-all default branch, which would silently mislabel a unit added later. Without this hook the builders throw `BUCKET_NOT_SUPPORTED`.
- **`bucketAliasInHaving?: boolean`** — render a bucket in `HAVING` by its `SELECT` alias instead of repeating the expression. MySQL needs it (it rejects the raw column there but resolves aliases); PostgreSQL needs the default expression form.
- **`jsonExtract?(quotedCol: string, path: readonly string[], type: "string" | "number" | "boolean"): string`** — the typed read of one primitive leaf inside a JSON column, used by [view fields that read a JSON leaf](/views/#reading-json-leaves) and, through `derivedColumnExpr`, by [derived columns](#derived-columns). It must be **parameter-free**, because it runs in `CREATE VIEW` and in column DDL. Return the declared type, or `NULL` when the path is missing, the value is JSON `null`, or the value has another JSON type. Never coerce: the JSON string `"5"` is `NULL` for a `number` leaf. Build the path literal from `quotedJsonPathSegments(path)` (exported from `@atscript/db-sql-tools`), which quotes each segment and rejects segments that can't be quoted portably. Without this hook, syncing a view with a JSON-leaf field fails with `JSON extraction is not supported by this adapter`, and so does syncing a table with a derived column.

- **`castDouble?(expr: string): string`** — `expr` as an IEEE double (SQLite `CAST(x AS REAL)`, MySQL `CAST(x AS DOUBLE)`, PostgreSQL `CAST(x AS DOUBLE PRECISION)`), parameter-free. The view builder casts every operand of a [computed column](/views/computed-columns) with it; without it, syncing a view with a computed column fails with `computed view columns are not supported by this adapter`.
- **`nullsSortLargest?: boolean`** — set when the database sorts `NULL` as the largest value (PostgreSQL): first-row join order keys then render `ASC NULLS FIRST` / `DESC NULLS LAST`, keeping `NULL` the smallest value everywhere.

`groupKeySql(dialect, controls, key)` renders a `$groupBy` key — the bucket expression for a bucket alias, the quoted column otherwise.

`@atscript/db` also exports the rules the core and moost-db apply, for custom gates and tooling:

- `normalizeComputedSelect(controls, fields, aggregate?)` validates and normalizes the computed `$select` entries of a query — aggregate names and the `'*'` rule, calendar buckets — and returns the buckets (throws `INVALID_QUERY`). `resolveCalendarBuckets` is a deprecated alias.
- `bucketSourceVerdict(fd, table, adapter)` decides whether a field can be a bucket source. It applies every rule from [which fields can be bucketed](/api/calendar-buckets#which-fields-can-be-bucketed) except the HTTP-only `@db.writeOnly` veto, which your gate adds itself. The core guard and moost-db's `/meta` and gate all call it. It returns `{ ok: true }` or `{ ok: false, code, reason }`:
  - `code` is one of `"encrypted"`, `"jsonDescendant"`, `"notTimestamp"`, `"notFilterable"`, `"notDimension"` or `"noBuckets"` — the first rule the field fails.
  - `reason` is the clause the built-in [messages](/api/calendar-buckets#errors) print after the dash, without a trailing period.
  - `table` is the table's `TableMetadata` (`table.getMetadata()`), or any `TBucketSourceTable` with `jsonValueParents`, `dimensions` and `measures`.
  - `adapter` is the adapter, or a readable proxying it (anything with `canFilterField` and `calendarBucketUnits`).
- `isBucketableField(fd)` is deprecated — use `bucketSourceVerdict`.
- `isJsonValueField(fd)` tells whether a descriptor holds a JSON value (JSON storage, or a `json` / `array` design type), and `jsonValueAncestor(path, jsonValueParents)` returns the outermost such ancestor (from a set of their paths) that disqualifies a nested path.

For multi-row inserts, `buildInsertMany(dialect, table, rows, columns?)` in `@atscript/db-sql-tools` renders one `INSERT … VALUES (…), (…)` over the union of the rows' columns (`insertManyColumns(rows)`), with `DEFAULT` for a column a row lacks — so a heterogeneous batch stores what the same rows inserted one by one would (pass `columns` to keep one column list across your own batches).

## Search and Vector Search

Override these methods to add text search and vector similarity search capabilities to your adapter.

### Text Search

#### `search(text, query, indexName?)`

Full-text search. Receives the search text, a standard `DbQuery` for additional filtering/pagination, and an optional index name to target a specific search index. Build a search query using your database's text search capabilities (e.g., PostgreSQL `ts_query`, MongoDB `$text`, MySQL `MATCH...AGAINST`).

**Fulltext language and match.** A fulltext `TDbIndex` may carry `language` (one of `DB_FULLTEXT_LANGUAGES`, from `@db.index.fulltext.language`) and `match` (`"all"` | `"any"`, from `@db.index.fulltext.match`). Unset means your engine's default — keep it, so existing indexes are not rebuilt. Apply `language` where your engine has a per-index or per-query language, rebuild the index when it changes (the language is part of the schema snapshot, so a change re-runs schema sync), and log a warning on sync when you cannot honour it. Apply `match` to the predicate of every search entry point. See [Language and term matching](/search/#language-and-match) for what the built-in adapters do.

**Integer fulltext members.** A fulltext `TDbIndex` may carry fields with `integer: true` (`TDbIndexField.integer`) — integer columns matched by number, never part of your engine's text index. A member whose field also carries `@db.column.searchable 'prefix'` has `prefix` set as well (`TDbIndexField.prefix`, a `TDbIntegerRange` `{ min, max }`: the field's value bounds). Keep the members out of text DDL (`splitFulltextFields(index)` returns `{ text, integer }`) and keep them in the index's `fields` (and `getSearchIndexes()[].fields`) so visibility gating works. For each member, `searchTermIntegerRanges(text, member.prefix)` from `@atscript/db` returns the inclusive ranges the term matches: `[{ min: n, max: n }]` for an exact member and a whole-number term, the [decimal-prefix ranges](/search/#integer-prefix) for a prefix member, `[]` when the term matches no value. OR one arm per range (`member = n`, or `member BETWEEN min AND max`) into the predicate you build for `search()`, `searchWithCount()` and the grouped `$search` aggregate alike (the same predicate everywhere keeps counts and rows in agreement); each arm must be served by the member's index, which the core requires to exist. SQL adapters build the arms with `integerSearchArms(members, text, column, placeholder?)` from `@atscript/db-sql-tools`: `column(name)` renders a member's column (`"ref_no"`, `t."ref_no"`), `placeholder(field, value)` each bound (default `?`). An index with no text member must create no physical artifact (the base `syncIndexesWithDiff` already skips it) and, for a term that gives no arm, must match nothing. For `getSearchIndexes()[].description`, `describeFulltext(index, textLabel)` from `@atscript/db` puts your label of the text members first and appends `exact number on <column>` / `number prefix on <column>` per integer member. SQL adapters also get `$regex` on integer columns for free: the core rewrites it to the internal `INTEGER_REGEX_OP` (`"$integerRegex"`), which `createFilterVisitor` renders through the optional `SqlDialect.integerText(quotedExpr)` (the canonical decimal text of the column; default `CAST(<col> AS TEXT)`). Non-SQL adapters must handle `INTEGER_REGEX_OP` in their filter visitor: a regex over the decimal text of an integral number.

**Index names and result order.** `indexName` is the name declared with `@db.index.fulltext 'name'`. Resolve it with `resolveFulltextIndex(indexes, indexName)` from `@atscript/db`, which also accepts the index's internal key (`atscript__fulltext__<name>`, a deprecated alias), and throw `searchIndexNotFoundMessage(indexName)` when it returns `undefined`; with no name, use `defaultFulltextIndex(indexes)`. In `getSearchIndexes()` list each index under its declared name and put any other name that resolves to it in the entry's `aliases`. Without a `$sort`, return rows in relevance order: the rows an integer arm matched first, then your engine's text rank, then the primary key. SQL adapters get that `ORDER BY` from `searchRankOrder(dialect, { integerArms, textRank, pkColumns, prefix? })` in `@atscript/db-sql-tools`: `integerArms` are the arms `integerSearchArms` built for the predicate, `prefix` is prepended to each quoted primary-key column (`t.`). An explicit `$sort` replaces it. Under `controls.$rank === false` compute no score at all: order by `$sort`, else the primary key (with `searchRankOrder`, pass no `textRank` — the integer-arm ordering drops with it).

**Term grammar.** A `$search` term may hold [groups of alternatives](/search/#alternatives) (`a|b c`). Parse it with `searchTermGroups(text)` from `@atscript/db`, which returns the raw tokens of each group (`[["a", "b"], ["c"]]`; a phrase token keeps its quotes, and `searchTermPhrase(token)` returns the text inside them, `undefined` for a word). Render each token as your engine reads one word or phrase, OR the tokens of a group, and combine the groups by the index's `match` mode as you combine words; a term without `|` gives one group per token. An engine that ORs every word anyway can take `searchTermFlat(text)`, which turns each `|` of the grammar into a space. When your engine cannot express a group, refuse it with `DbError("NOT_SUPPORTED", [{ path: "$search", message }])` (HTTP 400) rather than dropping alternatives. Feed the same rendered query to the match, the relevance order and the `$snippet` highlighter, so ranking and excerpts follow the grouped match.

**Engine settings from adapter options.** When an adapter option changes how a fulltext index is built (SQLite's `ftsTokenizers` and `ftsPrefix`, PostgreSQL's `textSearchConfigs`), return it from `fulltextEngineConfig(index)` — `undefined` when the option does not apply to the index. Schema sync puts the value in the table's snapshot, so changing the option re-runs sync and your `syncIndexes` can rebuild the index.

#### `searchWithCount(text, query, indexName?)`

Same as `search()` but also returns the total count (for paginated search results). Returns `{ data, count }`.

### Vector Search

#### `vectorSearch(vector, query, indexName?)`

Vector similarity search. Receives a pre-computed embedding vector (`number[]`), a standard `DbQuery`, and an optional index name for multi-vector documents. Build a similarity query using your database's vector capabilities (e.g., pgvector `<->` operator, MongoDB `$vectorSearch`).

Each returned row carries a `$score` field (as each geo search row carries `$distance`): higher = closer, on the MongoDB Atlas `vectorSearchScore` scale — `cosine` `(1 + cosine similarity) / 2`, `euclidean` `1 / (1 + distance)`, `dotProduct` `(1 + dot product) / 2`. The threshold (`controls.$threshold`, else `@db.search.vector.threshold`) is a minimum `$score`: return a row only when its `$score` reaches it. Never return a row that has no stored vector, and keep `$score` under any `controls.$select`. `$score` is the only field a vector search adds to a row: return no engine-specific distance or score field. A SQL adapter gets this from `@atscript/db-sql-tools`: `vectorDistanceSource()` leaves out rows without a distance, `vectorMaxDistance(metric, threshold)` gives the distance cap for `buildVectorSearchSelect` (`undefined` = no cap), and `addVectorScore(row, metric)` replaces the row's distance column with `$score`. That column is named by `VECTOR_DISTANCE_ALIAS` (`"__atscript_distance"`) — an engine-specific row source, such as a vector-index join, must select its distance under that name. Their distances are `1 − cosine similarity`, the straight-line distance, and the negative dot product; convert an engine's raw value to these first.

#### `vectorSearchWithCount(vector, query, indexName?)`

Same as `vectorSearch()` but also returns the total count. Returns `{ data, count }`; the `data` rows carry `$score` as above.

Without an override, both throw `DbError("NOT_SUPPORTED")` (HTTP 400).

### Geo Search

#### `geoSearch(point, query, indexName?)` / `geoSearchWithCount(...)`

Distance-ranked geospatial search. Receives a `[lng, lat]` query point; must return rows sorted by distance ascending, each carrying a `$distance` field in meters. `$maxDistance`/`$minDistance` arrive in `query.controls`. The default implementations throw `GEO_NOT_SUPPORTED`. SQL adapters can build the query with the shared helpers from `@atscript/db-sql-tools` (`buildGeoSearchSelect`, `buildGeoSearchCount`, `renameGeoDistance`) plus a dialect-specific distance expression; `_resolveGeoColumn(indexName?)` (protected, on `BaseDbAdapter`) resolves the geo index to its physical column.

#### `isGeoSearchable()`

Whether the adapter supports `geoSearch()` and the `$geoWithin` filter operator. Defaults to `false`. The core query guards consult this before translating `$geoWithin`, so a dialect without a `geoWithin` hook never sees the operator.

#### `SqlDialect.geoWithin(quotedCol, circle)` (db-sql-tools)

Optional dialect hook translating `$geoWithin: { center, radius }` into a SQL predicate fragment. Dialects without it cause the shared filter visitor to throw `GEO_NOT_SUPPORTED` — never a silent scan.

#### `SqlDialect.stringLiteral(value)` (db-sql-tools)

Optional. Renders a string as the SQL literal the builders inline into view predicates, JSON paths and column defaults. The default, `sqlStringLiteral`, doubles quotes. An engine that reads `\` as an escape in string literals (MySQL) must escape it too. `unquoteSqlStringLiteral(literal)` reads a quoted default back.

### Search Metadata

#### `isSearchable()`

Whether the adapter can run **text** search. Defaults to `true` when `getSearchIndexes()` returns at least one non-vector entry — see the tagging contract below. Override for custom logic.

#### `supportsSearchSnippets(indexName)`

Whether a text search on the index listed as `indexName` (see `getSearchIndexes()`) can return [`$snippet`](/search/snippets) excerpts. Default `false`: the core then refuses `$snippet` with `NOT_SUPPORTED` before your `search()` runs. Return `true` only when your engine has a highlighter of its own, so that its tokenizer and stemming decide the hits.

When it is `true`, `search()` and `searchWithCount()` receive the checked control as `query.controls.$snippet`: `{ field, size }`, with `field` the physical name of a text member of the searched index and `size` from 1 to 64 words. On each row you return, and only on those (never on rows `$skip` / `$limit` drop), set `$snippet` to the engine's excerpt of that field as a string: each hit between `SNIPPET_HIT_START` and `SNIPPET_HIT_END`, and `SNIPPET_CUT` at an end where the excerpt is cut from the text (SQLite's `snippet()` takes it as its ellipsis). An engine that returns the whole text or a passage with its hits marked: cut it with `clipSnippet(marked, size)`, which adds the cut markers (pass `{ start, end }` for a passage that already leaves text out). The core turns the excerpts into parts; a row with no excerpt (`undefined` / `null`) or no hit gets `[]`.

#### `isVectorSearchable()`

Whether the adapter supports vector similarity search. Defaults to `false`. Override in adapters that support vector search.

#### `getSearchIndexes()`

Return available search indexes for this adapter as `TSearchIndexInfo[]`. Used by UI to show an index picker and by the generic layer to validate search requests.

```typescript
getSearchIndexes(): TSearchIndexInfo[] {
  return [
    { name: 'default', type: 'text', description: 'tsvector(title, body)',
      fields: ['title', 'body'], isDefault: true },
    { name: 'embedding', type: 'vector', description: 'vector(1536), cosine',
      fields: ['embedding'], isDefault: true },
  ]
}
```

Each entry also says which **logical** fields the index reads (`fields`) and whether it is the one of its type that answers a request naming no index (`isDefault`, at most one per type). HTTP layers gate indexes over hidden fields with them — an index whose fields you cannot tell (a dynamic document mapping) leaves `fields` out, which callers treat as "every field". Index definitions carry physical column names; the protected `this._indexLogicalPaths(index)` maps a `TDbIndex` back to logical paths.

Word "index not found" errors with the exported builders — `searchIndexNotFoundMessage(name?)`, `vectorIndexNotFoundMessage(name?)`, `geoIndexNotFoundMessage(table, name?)` — so a request naming a hidden index reads exactly like one naming a nonexistent index.

**Tag every vector entry `type: 'vector'`.** `isSearchable()` is derived from this list, so a vector index left untagged makes a vector-only table claim text search it cannot run — `$search` then reaches your adapter, which has no index to answer it with. `type` is optional: an entry that omits it is taken as text.

## Optimized Pagination

### `findManyWithCount(query)`

Fetches records and total count in one call. The default implementation issues two calls (`findMany` + `count`): in parallel, or one after another inside a transaction, which is one connection. Override for single-query optimization if your database supports it (e.g., `COUNT(*) OVER()` window function in PostgreSQL). Returns `{ data, count }`.

## Validation Plugins

Override `getValidatorPlugins()` to return adapter-specific `TValidatorPlugin[]` rules that are merged with the built-in Atscript validators. Each plugin has a `name` and a `validate(value, type, path)` function that can transform values (e.g., auto-generate MongoDB `ObjectId` for `_id` fields) or reject invalid input.

## Accessing Table Metadata

Inside your adapter, `this._table` provides access to all computed metadata:

| Property                           | Description                                                                                                                                    |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `this._table.tableName`            | Resolved table/collection name                                                                                                                 |
| `this._table.schema`               | Database schema (if applicable)                                                                                                                |
| `this._table.flatMap`              | The table's fields after flattening (dot-notation paths) — a navigation field is listed, nothing below it                                      |
| `this._table.primaryKeys`          | Set of primary key field names                                                                                                                 |
| `this._table.columnMap`            | Logical field name to physical column name mappings                                                                                            |
| `this._table.indexes`              | Computed index definitions from `@db.index` annotations                                                                                        |
| `this._table.foreignKeys`          | FK definitions from `@db.rel.FK` annotations                                                                                                   |
| `this._table.defaults`             | Default value configurations from `@db.default`                                                                                                |
| `this._table.fieldDescriptors`     | Full field metadata (type, nullability, PK, storage). It includes ignored entries, navigation fields and their parts among them (`fd.ignored`) |
| `this._table.storedDescriptors`    | The stored fields: no ignored entry, no `@db.column.derived` field — read these for stored fields                                              |
| `this._table.ignoredFields`        | Fields excluded from the database via `@db.ignore`                                                                                             |
| `this._table.uniqueProps`          | Single-field unique index properties                                                                                                           |
| `this._table.isView`               | Whether this readable is a view (vs a table)                                                                                                   |
| `this._table.originalMetaIdFields` | Fields annotated with `@meta.id` (before column mapping)                                                                                       |

The `resolveTableName()` method on the adapter itself returns the full table name, optionally including the schema prefix. Override it for databases that don't support schemas:

```typescript
override resolveTableName(): string {
  return super.resolveTableName(false) // exclude schema prefix
}
```

### Logging

The adapter includes a built-in logging facility. Call `this._log(...)` to emit debug-level messages when verbose mode is enabled. Verbose mode is toggled via `setVerbose(enabled)`. When disabled, no log strings are constructed — zero overhead.

## Registration

Use your adapter with `DbSpace` to create tables:

```typescript
import { DbSpace } from "@atscript/db";

const db = new DbSpace(() => new PostgresAdapter(pool));

// Create typed tables
const users = db.getTable(UsersType);
const posts = db.getTable(PostsType);

// Tables share the adapter factory — each gets its own instance
await users.ensureTable();
await posts.ensureTable();
```

Register every table with `getTable()` before the first `ensureTable()`, or use [schema sync](../sync/): a column type may depend on the other tables of the space (see [`typeMapper`](#typemapper-field)).

`DbSpace` calls your factory function for each table, so every table gets its own adapter instance. This keeps adapter state (table metadata, cached queries) isolated per table.

## Next Steps

- [PostgreSQL](./postgresql) — reference implementation for a full-featured SQL adapter
- [MongoDB](./mongodb) — advanced implementation with native nested objects, patch operators, and search
- [Schema Sync](../sync/) — how the sync system uses adapter methods to manage migrations

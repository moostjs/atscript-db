# adapters-memory

`@atscript/db-memory` — in-memory `BaseDbAdapter` over JS `Map`s; no engine/I/O/persistence. Two modes: provider-backed read-only (primary) + stored read-write (tests).

No driver dep, no compiler plugin, no `@db.memory.*` annotations — portable `@db.*` only. Peer deps: `@atscript/core`, `@atscript/db`, `@atscript/typescript`. Install `pnpm add @atscript/db-memory`.

## Wiring

**Stored (read-write)** — full CRUD, rows in a per-table `Map`:

```ts
import { createAdapter } from "@atscript/db-memory";
import { syncSchema } from "@atscript/db/sync";
import { User } from "./user.as";

const db = createAdapter(); // DbSpace, a fresh MemoryAdapter per table
await syncSchema(db, [User]); // in-memory __atscript_control table + distributed lock
const users = db.getTable(User);
await users.insertOne({ id: "u1", name: "Ada" });
await users.findMany({ filter: { name: { $regex: "^A" } }, controls: { $sort: { name: 1 } } });
```

**Provider-backed (read-only)** — rows come from a runtime closure, observed as a read-only table:

```ts
import { createAdapter, setMemoryProvider } from "@atscript/db-memory";
import { syncSchema } from "@atscript/db/sync";
import { Job } from "./job.as";

const db = createAdapter();
await syncSchema(db, [Job]);
// Late-bind AFTER the readable exists: Job now read-only, rows recomputed per read.
setMemoryProvider(db, Job, async () => loadScheduledJobs()); // Redis/registry/computed snapshot
const jobs = db.getTable(Job);
await jobs.findMany({
  filter: { scheduled: true },
  controls: { $sort: { nextRun: 1 }, $limit: 20 },
});
// jobs.insertOne(...) → throws DbError('INVALID_QUERY') — provider tables are read-only.
```

- `setMemoryProvider` is **late-bound**: call it after `syncSchema`/`getTable` has built the adapter (it resolves the already-built `MemoryAdapter` via `space.getAdapter`). Not a constructor arg.
- The `MemoryAdapter` **constructor takes no provider**: a `DbSpace` factory builds _every_ table's adapter — including the internal `__atscript_control` sync table — so a constructor provider would leak onto the control table and break sync. Target one table via `setMemoryProvider`.
- Manual construction (what `createAdapter()` wraps): `new DbSpace(() => new MemoryAdapter())`.
- The primary use is exposing a runtime-owned surface with no datastore (Redis jobs, in-code registries, computed snapshots) as a real atscript table carrying `@DbAction`/`@InputForm`/`?$actions=true` — see [actions.md](actions.md).

## Capabilities

| Capability                                      | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Transactions                                    | No — `withTransaction` runs `fn` with NO rollback; stored batch writes non-atomic. `{ isolation }` ignored; a `lock: 'update'` (`wait: 'block'`) read takes ONE in-process exclusive lock held to the outermost scope's end (0.1.182 — also taken by array-op patches, so concurrent ones never lose a change; plain reads / writes never wait; `share` / `nowait` / `skipLocked` ignored); a lock outside still → `INVALID_QUERY` (0.1.162). Nested `join: 'same'` IS checked (0.1.177) against the level the outermost call requested (inherent serializable ignored) → tests catch wrong-level callers.                                                                                                                                                               |
| Foreign keys                                    | App-level cascade / set-null (via `updateMany`/`deleteMany`); no native constraint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Full-text / Vector / Geo search                 | No (native). HTTP `$search` falls back to the `@db.column.searchable` substring match, including integer fields (`$regex` on an integer matches its decimal text, 0.1.150).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Collation (`@db.column.collate`)                | No — JS-native code-point comparison.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `decimal` / `long` (0.1.209)                    | Stored as written (no canonical text); filters, `$sort`, `$rowOrder`, unique indexes, PKs, groups, `countDistinct`, `$having` BY VALUE (`"1.0"` = `"1.00"`, `"9"` < `"10"`). `sum` exact at any size, `avg` → decimal (15 sig. digits). Long increment → `"1"`, `"2"`. Inside arrays / `@db.json`: plain text. Numeric string on a `number` field matches (core converts).                                                                                                                                                                                                                                                                                                                                                                                               |
| JSON / nested objects (`supportsNestedObjects`) | Yes — stored nested, not flattened; nested dot-path filters + patches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Aggregation / `$groupBy`, calendar buckets      | Yes (since 0.1.132; was `INVALID_QUERY`) — in-process scan, SQL semantics. → [aggregation.md](aggregation.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Views                                           | No native views (`supportsNativeViews()` false, 0.1.205): a managed PROJECTION view (no joins / aggregates / `@db.compute` / renames / JSON leaves / materialized — rules T1–T6) is READ THROUGH its entry table, sync creates nothing; any other managed view → refused by `getView()` (every call) + sync pre-flight (≤ 0.1.204: an empty table). Test join / aggregate views on SQLite `:memory:`. External views = adapter-owned (provider-backed) objects. → `tables-and-views.md § Read-through`.                                                                                                                                                                                                                                                                  |
| Schema sync                                     | Table-level (0.1.137): `tableExists` / `dropTableByName` / `dropViewByName`. Removed model → rows + unique indexes + counter deleted; re-added → `create`, empty (≤ 0.1.136: `drop` reported, rows kept, re-add `in-sync`). No column diff/migration, `@db.sync.method` ignored, `@db.table.renamed` → new empty table (old rows not moved). `getObjectKind` (0.1.138) → pre-flight refuses table-vs-view name clashes and FKs to a table neither in the inventory nor in the space: sync FK targets together or first on the same space.                                                                                                                                                                                                                                |
| Native patch (`supportsNativePatch`)            | No — core decomposes patches into dot-path `$set`; array ops inside nested objects = the SQLite result at any depth (0.1.182; before: operator object stored / items dropped) — [patch.md](patch.md) RMW rule 5.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Native relations (`supportsNativeRelations`)    | No — `$with` resolved by core's app-level batch loading.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Relational predicates (0.1.147)                 | Yes — reads (stored + provider) and every mutation filter. Per operation: each related table / junction loaded ONCE (provider runs once) → key sets; cost ~ O(related sizes + source), no indexes; predicate-free filters cost nothing extra. Reads: one snapshot per table (shared with the outer scan for self relations). Writes: predicates evaluated against related rows as of just before the write, NOT atomic; the async related-row load precedes the state read, so concurrent writes interleave (read-committed-like; `$cas` stays synchronous). Keys type-tagged (`5n` ≠ `"5n"`, Date ≠ ISO string). App-level cascades pin matched PKs first (cascade + delete on the pin). `buildMemoryPredicate` alone throws `REL_FILTER_NOT_SUPPORTED` on a predicate. |
| Persistence                                     | No — in-process JS `Map`s; nothing persisted or shared across processes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| OCC / `$cas`                                    | Yes — `$cas`/expectedVersion; version auto-bumps on every versioned write.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Unique / PK enforcement                         | Yes — duplicate → `DbError('CONFLICT')`. A unique index stored rows already break is not recorded (0.1.168): sync `error` entry naming it, hash withheld, recorded once the rows are fixed (≤ 0.1.167: recorded over the duplicates).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Increment / defaults                            | Yes — `@db.default.increment` (per-table counter; restarts with a new space or a drop), `now`, static.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

`canFilterField` mirrors Mongo (`!fd.encrypted`) — nested/JSON fields and their dotted descendants report `filterable: true` on `/meta` and are accepted by the gate. `canSortField` keeps the conservative base default, which since 0.1.128 vetoes `designType 'json' | 'array'` too (arrays are stored inline as `column` here): `$sort=tags` → `INVALID_QUERY` / 400 and `/meta` says `sortable: false`; nested leaves (`address.zip`) sort fine. Navigation descendants are not listed in `/meta.fields` (since 0.1.128). Field ops `$inc`/`$dec`/`$mul` and `prepareId` coercion are supported — see [patch.md](patch.md), [crud.md](crud.md).

## Invariants

| #   | Invariant                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Provider-backed tables are **read-only** — every write (`insert`/`update`/`replace`/`delete`, single or batch) throws `DbError('INVALID_QUERY')` → HTTP 400.                                                                                                                                                                                                             |
| 2   | `setMemoryProvider(space, Type, fn)` is **late-bound**, not a constructor arg — call it after `syncSchema`/`getTable`. A constructor provider would leak onto `__atscript_control` and break sync.                                                                                                                                                                       |
| 3   | Provider closure is invoked **exactly once** per logical read (`findMany`/`count`/`findManyWithCount`/`findOne`) — single snapshot, so `/pages` count + data stay consistent.                                                                                                                                                                                            |
| 4   | Null model is **Mongo-like**: `$eq: null` matches null AND missing; `$ne` matches only concrete present values. `$exists` = `$ne: null` / `$eq: null` — a stored `null` is ABSENT (was key presence before 0.1.132; → [queries.md § `$exists`](queries.md)). `$gt`/`$gte`/`$lt`/`$lte` against `null` match nothing (0.1.168; was `null` as `0`).                        |
| 5   | `$regex` is **JS-native** `RegExp` (honors `/pat/flags`) — NOT SQL `LIKE`. A pattern accepted by SQLite may behave differently here.                                                                                                                                                                                                                                     |
| 6   | **No collation** — `@db.column.collate` is ignored; `$eq`/`$sort` are code-point / JS-native (case-sensitive), so results differ from SQLite/Mongo case-insensitive comparison.                                                                                                                                                                                          |
| 7   | Stored **batch writes are non-atomic** (`insertMany`/`updateMany`/`replaceMany`/`deleteMany`) — a mid-batch conflict leaves earlier items written. Single writes are safe. `updateMany` with array ops (0.1.182) writes the matched rows one by one, also without rollback.                                                                                              |
| 8   | Ties on `$sort` → PK compared by value, direction of the last `$sort` key (0.1.153; before: PK ascending as text, `10` < `9`) — also on direct adapter calls. Default order is **insertion order** (stored mode); provider order is provider-owned. Provider tables have **no cross-request pagination stability** — page 1 and page 2 are separate snapshots.           |
| 9   | Grouped queries (since 0.1.132): one in-process scan over one snapshot (provider mode too), no index; SQL semantics — `null`/missing = one group, `sum`/`avg` over none → `null`; bucket labels from Node ICU tzdata. `@db.column` renames honored in `$select`/`$sort` since 0.1.132. FTS / vector / geo / `$search` / DB views are documented non-goals — unsupported. |
| 10  | OCC stale `$cas`/expectedVersion → `matchedCount: 0` (**no throw**); the row is left unchanged. PK-only `$cas` = versioned touch (bumps); PK-only without `$cas` = no write, honest count (since 0.1.128).                                                                                                                                                               |
| 11  | The filter/sort/projection engine (`buildMemoryPredicate` + `sortRows` + `projectRow`) is **shared**: it also backs `@atscript/moost-db`'s `AsJsonValueHelpController` (static value-help). Same JS-native semantics (Mongo-like null model, `/pat/flags` regex, dot-paths) apply there — see [moost-db.md § Value-help controllers](moost-db.md).                       |
| 12  | An inclusion `$select` returns **exactly** the selected fields — like SQLite/Postgres/MySQL (since 0.1.145; earlier the primary key was always added). Select the PK when you need it.                                                                                                                                                                                   |

Also: a scalar `$eq` / `$in` / `$ne` / `$nin` against an array field matches by containment (like Mongo, `null` included), but there is no `$elemMatch` and no array-of-object dot-paths — the dot-path getter reaches scalars and nested-object paths only. Semantics are JS-native, deliberately NOT SQL-identical; not a production datastore.

## Key imports

```ts
import {
  MemoryAdapter,
  createAdapter,
  setMemoryProvider,
  // shared JS-native filter/sort/projection engine (also backs moost-db value-help — see below)
  buildMemoryPredicate,
  sortRows,
  projectRow,
} from "@atscript/db-memory";
import type { MemoryProviderFn } from "@atscript/db-memory";
import { syncSchema } from "@atscript/db/sync";
import { DbSpace } from "@atscript/db"; // only for manual `new DbSpace(() => new MemoryAdapter())`
```

## In-memory for tests

The role an in-memory SQLite serves, minus the native module and the SQL round-trip:

```ts
import { createAdapter } from "@atscript/db-memory";
import { syncSchema } from "@atscript/db/sync";
import { User, Post } from "../src/schema";

export async function makeTestDb() {
  const db = createAdapter(); // no native module, no DB process
  await syncSchema(db, [User, Post]);
  return { db, users: db.getTable(User), posts: db.getTable(Post) };
}
```

- Reads default to **insertion order** — deterministic without a `$sort`.
- One fresh `createAdapter()` per test (or `beforeEach`) is fully isolated: the space IS the database — tables keyed by name, shared by all of the space's adapters (0.1.137; before, one store per compiled type). Nothing to close.
- See [testing.md](testing.md) for the broader app-side testing patterns and [schema-sync.md](schema-sync.md) for the in-memory `__atscript_control` sync.

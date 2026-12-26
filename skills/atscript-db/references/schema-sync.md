# schema-sync

Makes the tables fit the models. No migration files, no history, no undo: back up before removing fields / tables or changing types.

```bash
npx asc db sync --dry-run      # plan only
npx asc db sync --yes --safe   # deployment
```

```ts
import { syncSchema } from "@atscript/db/sync";
import { atscriptModels } from "./atscript.models"; // generated, see § Model manifest
const result = await syncSchema(db, atscriptModels, { safe: true, onError: "throw" });
```

**The list must be complete: a table that was synced before and is missing in it is DROPPED with its rows.** (An empty list is refused: `No models given: …`.) Never copy `syncSchema(db, [One])` into an app with more tables.

## What happens to the rows I have

SQLite, PostgreSQL, MySQL; MongoDB below.

| Change                                                  | Rows that exist                                                                                                                             | With `safe`                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| new optional field                                      | `null`                                                                                                                                      | done                                                                                 |
| new field with `@db.default 'x'` / `.now` / `.uuid`     | the default / time of the sync / a UUID per row                                                                                             | done                                                                                 |
| **new required field without a default**                | **`""`, `0`, `false`, `[]`, `{}`; the plan does not say so**                                                                                | done                                                                                 |
| new required `@db.encrypted` field                      | error, nothing changes (add it optional, fill, then required)                                                                               | error                                                                                |
| new required foreign key                                | fails (add it optional, fill, then required)                                                                                                | fails                                                                                |
| new required `db.geoPoint`                              | fails on PostgreSQL / MySQL while there are rows                                                                                            | fails                                                                                |
| optional → required                                     | `null` becomes the default, else the same empty value                                                                                       | skipped                                                                              |
| required → optional, other default                      | unchanged (defaults count for new rows)                                                                                                     | skipped                                                                              |
| added / changed `@db.column.collate`                    | unchanged; equal values in a unique field now → fails, nothing changes. Removing the annotation changes nothing                             | skipped (`'nocase'` on PostgreSQL is a type change: done)                            |
| renamed with `@db.column.renamed` / `@db.table.renamed` | kept; type, default, required may change in the same sync                                                                                   | done                                                                                 |
| **renamed without it, or removed**                      | **values lost**                                                                                                                             | column kept                                                                          |
| another type                                            | PostgreSQL / MySQL convert in place; SQLite / MongoDB need `@db.sync.method`. A value that does not fit → the table fails, column unchanged | **done, values converted**                                                           |
| object with `@db.json` → columns                        | copied                                                                                                                                      | copied, old column kept                                                              |
| object in columns → `@db.json` / `@db.encrypted`        | error while there are rows                                                                                                                  | adds the empty column, keeps the old ones: move the values, then sync without `safe` |
| fields inside JSON, stricter `@expect.*`                | unchanged; noticed at the next write → `rewriteRowsStep`                                                                                    | –                                                                                    |
| other primary key                                       | kept if unique and never empty, else the run is refused                                                                                     | skipped                                                                              |
| new unique index over equal values                      | index missing, the sync fails (each run)                                                                                                    | fails                                                                                |
| foreign key on a filled field                           | must fit, else fails; **SQLite and MongoDB do not check old rows**                                                                          | done                                                                                 |
| **removed model, excluded file**                        | **table deleted**                                                                                                                           | kept, deleted by a later run without `safe`                                          |
| derived column new / changed                            | calculated for all rows                                                                                                                     | added / skipped                                                                      |
| changed view                                            | dropped and created again                                                                                                                   | done                                                                                 |

- The empty value stays the column's default on SQLite and PostgreSQL, so an older app version can go on inserting; on MySQL it cannot (`Field 'x' doesn't have a default value`).
- A `string` → `string[]` / object change fails unless every text is JSON of that form already. Use a second field.
- On PostgreSQL / MySQL a text with a default or as key is `VARCHAR(255)`: the first `@db.default` or a new `@expect.maxLength` is a type change.
- `@db.column.precision 10, 3` → `10, 1` rounds stored values without a message, in safe mode too.
- An object stored in columns cannot be renamed on SQL (its columns are created new, the old ones dropped).
- A table that exists already and has the name of a model belongs to the model from the first sync of it that succeeds: columns it does not declare are dropped, and the table is dropped with the model.
- A rebuild (SQLite: ordinary; PostgreSQL / MySQL: `'recreate'` only) and what was added by hand: SQLite and PostgreSQL make own indexes and triggers again, PostgreSQL `CHECK`s too (one that no longer fits → an error that names it); PostgreSQL refuses a table with row-level security; MySQL refuses one with triggers or `CHECK`s and loses own indexes; SQLite loses `CHECK`s. A column added by hand is dropped (kept with `safe`).
- Two models of one table name in different `@db.schema` are refused.

**MongoDB** fills only a fixed `@db.default` (and version / `@db.onUpdate.inc`): every other new required field stays MISSING, also with `.now` / `.uuid` and for optional → required. A type change needs `@db.sync.method`, and `'recreate'` copies documents as they are: nothing is converted. A removed field is deleted, also inside lists and JSON. More → [adapters-mongo.md](adapters-mongo.md).

### `@db.sync.method`

|              |                                                                                                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| absent       | SQLite / MongoDB: the table's entry is an error `Type change on t.c (TEXT → number). Add @db.sync.method …`, nothing changes                                                                       |
| `'recreate'` | builds a new table and copies the rows; a value that does not fit fails and keeps the old table                                                                                                    |
| `'drop'`     | **deletes all rows on ANY column type change** (a first `@db.default` on a text is enough on PostgreSQL / MySQL). Rows of other tables that refer to it stay and point to nothing. Only for caches |

Only type changes and options that need a new table (size of a capped collection) need it. SQLite rebuilds the table by itself for optional ↔ required, defaults, collation, foreign and primary keys.

### Renames

`@db.column.renamed 'old'` (only the field name, also inside an object), `@db.table.renamed 'old'`, `@db.view.renamed`. Keep the annotation until EVERY database was synced. Refused: old and new table both exist, a new table under the old name in the same sync. Column with both names (after a safe sync without the annotation) → error entry: copy the values yourself, remove the annotation, sync without `safe`. Not in the same sync: another field under the old name. No database change needed? Rename in code only: `mail: string` with `@db.column 'email'`.

### Removing a required field while the app runs

1. Make it optional, sync. 2. Remove it from the model, sync with `safe`. 3. Later sync without `safe`.
   Without step 1 every insert fails: the kept column is `NOT NULL`. Reads never return a kept column.

## Safe mode

Skips: dropped columns, tables, views; `'drop'` recreates; nullable / default / collation changes; primary key; changed derived columns; options that need a new table or lose rows; plus every rebuild of a table that still has a column waiting. **Does NOT skip a type change in place, which can lose precision**; the plan shows it (`! zip: TEXT → number — changed in place, values are converted`).

Skipped work on a table: next run without `safe`. A removed table: the next run without `safe` that has something else to do, or `force` → it is dropped then without a question in code. `--check` stays 1 / 2 while something waits.

## The command

`atscript.config`: `db: { adapter, connection, options?, include?, exclude? }`; `connection` = address text or a function (may be async), also for MySQL. `db` may be a function returning a `DbSpace` (needed for encryption keys). The adapter package must export `createAdapter(connection, options)`.

| Option                                  |                                                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `--dry-run`                             | plan, exit 0; 1 when the plan has an error                                                     |
| `--check`                               | plan, exit 0 / 1 = changes or errors / 2 = destructive changes. 1 also when no model was found |
| `--yes`, `--safe`, `--force`, `-c`      | no question / safe mode / also without model changes / other config                            |
| `--format json\|markdown`, `--out file` | writes the plan, applies nothing. `--out` without `--format` is refused                        |

- Every form, also `--dry-run` and `--check`, needs the right to CREATE TABLE (it keeps `__atscript_control`).
- `include` / `exclude` count from `rootDir`; an excluded file = a dropped table.
- Runs NO data steps, ignores `@db.space` (all models go into its one database: one config per database, or sync in code), stops at a plan with any error (`syncSchema()` changes the other tables).
- Models of packages: `models: () => [...]` next to `db` in the config.

## `syncSchema(space, models, options?)`

| Option                                                  | Default                   |                                                                                    |
| ------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------- |
| `safe`, `force`                                         | `false`                   |                                                                                    |
| `onError`                                               | `"warn"`                  | `"warn"` writes errors to `logger` or `console` and RETURNS; `"throw"`; `"silent"` |
| `dataSteps`                                             |                           | § below                                                                            |
| `logger`                                                | none                      | also gets the warnings about skipped work                                          |
| `waitTimeoutMs`, `lockTtlMs`, `pollIntervalMs`, `podId` | 60000, 30000, 500, random | one process syncs, the others wait                                                 |

| `result.status`            |                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `up-to-date`               | models unchanged since the last sync (one small read)                                                                |
| `synced`, `synced-by-peer` |                                                                                                                      |
| `failed`                   | some tables changed, at least one did not; removed tables and fields of the others may be gone. The next run goes on |
| `refused`                  | nothing changed                                                                                                      |

Treat `failed` and `refused` as a failed start. Thrown with every `onError`: no connection, missing right, lock timeout, a failing data step, `ENC_CONFIG_MISSING`.

- At app start: only the NEW version may sync during a rolling deployment (an old one removes what only the new one knows). Better: sync in the deployment as the owner of the tables, start the app without it.
- `force` is for changes made by hand; with several instances each runs.
- A list by hand: `Object.values(shop).filter(isDbEntityType)` (`@atscript/db`) has the tables of ONE `.as` file; the tables of the others are dropped. Prefer the manifest.

`planSchema(space, models, { safe, force, dataSteps })` → `{ status: "up-to-date" | "changes-needed", entries, pendingDataSteps }`; never `up-to-date` while an entry has an error. `entries` / `result.entries` = `SyncEntry[]`: `name`, `status` (`create`, `alter`, `drop`, `in-sync`, `error`), `destructive`, `hasChanges`, `hasErrors`, `errors`, `refused`, `pending`, `skipped` (`drop-columns`, `nullable-defaults`, `recreate`, `retype`, `pk-rebuild`, `foreign-keys`, `derived`, `table-options`), `recreated`, `cascadeFrom`, `columnsToAdd` / `ToRename` / `ToDrop`, `typeChanges`, `nullableChanges`, `defaultChanges`, `collationChanges`, `pkChange`, `fkAdded` / `fkRemoved` / `fkChanged`, `indexChanges`, `optionChanges`, `jsonCopies`; `print("plan" | "result")`.

## Refused and failed

Refused before any change (whole run): no models; new primary key over empty or duplicate rows, or a new field as key of a filled table; a live foreign key to the old key; an increment column leaving the key; dropping a table / view that a model still reads or references (usually a forgotten model); a foreign key or view over a table that exists nowhere; table and view of one name; view cycle; a writable view breaking its row rule; aggregates or view features the adapter lacks; the rename cases above.

Error of one table: type change without a method, rename conflict, object → JSON with rows, encrypted required field, `@db.rel.onDelete 'setDefault'` on MySQL, missing external view, and every DDL error of the database. In the failed table the steps before the error stay (no transaction around a table, PostgreSQL included). Correct the cause and sync again, no reset needed.

## One-time data steps

```ts
await syncSchema(db, atscriptModels, {
  dataSteps: [
    {
      id: "2026-10-customers-country",
      run: async (space) => {
        await space.getTable(Customer).updateMany({ country: "" }, { country: "DE" }); // "" = what sync filled in
      },
    },
  ],
});
```

- Once per database, by `id`; also when no model changed, and in a new empty database. After all tables, indexes, views; not after a failed / refused run. Each in its own transaction; a throw undoes it, ends the call and it is tried again. Never edit a step that ran: add a new one.
- `phase: "beforeConstraints"`: after new columns, before indexes and foreign keys (clean duplicates for a new unique index).
- `onError: "warn"` per step: logged, in `result.dataSteps.failed`, the others go on (not with `beforeConstraints`).
- `result.dataSteps = { ran, pending, notes, failed }`; a step may return `{ note }`.
- Memory / MongoDB without a replica set: writes of a throwing step stay; write steps that may run twice.

`rewriteRowsStep(Chat, { field: "messages", map: (m) => m.slice(-20) })` (`@atscript/db/sync`) rewrites stored rows after a rule became stricter. Its id holds a hash of the rules, so it runs again when they change: **`map` must be idempotent**. Options `id`, `batchSize`, `phase`, `onError`; without `field` it gets the whole row. Not for the primary key or relations.

## Model manifest (never forget a model in the sync list)

`dbPlugin({ manifest: "atscript.models.ts" })`: path relative to `rootDir`. Without a bundler `dbPlugin({ manifest: { path: "models.ts", moduleExtension: ".as.js" } })`, the same extension as in `ts()`. Written by `npx asc` / `asc -f dts` (not by `-f js`, not by `asc db sync`). Commit it, never edit it. Exports `atscriptModels`, `dbTables`, `dbViews`, `modelsBySpace` (by `@db.space`, else `default`; a view needs its own `@db.space`). Models from packages: add them by hand.

## Views

- Recreated when their definition, a view they read, or the type / table of a column they read changes. The command asks first, `--check` = 2.
- PostgreSQL: `GRANT`s are lost, a materialized view is filled again; a view of your own over it blocks the change (`other objects depend on it`): drop it first. Unchanged materialized views are not refreshed.
- External views (`@db.view` without `for`) are only checked: `asc db sync` stops at a missing one; `syncSchema()` reports `failed` once, then `up-to-date` until `force`.

## Indexes

Sync manages only indexes named `atscript__…`: never use that prefix for your own. A changed field list rebuilds the index. A foreign key dropped or added by hand is corrected on PostgreSQL / MySQL (with `force` or the next change), not noticed on SQLite.

Docs: https://db.atscript.dev/sync/what-gets-synced , https://db.atscript.dev/sync/errors

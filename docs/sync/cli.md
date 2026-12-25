---
outline: deep
---

# CLI

<!--@include: ../_experimental-warning.md-->

The `asc db sync` command compares your `.as` definitions against the live database and applies changes. It is part of the `@atscript/typescript` CLI.

## Basic Usage

```bash
npx asc db sync
```

This will:

1. Compile your `.as` files
2. Connect to the database using your [config](./configuration)
3. Show a detailed plan of what will change
4. Ask for confirmation before applying destructive changes
5. Apply changes and show the result

If the schema hash is unchanged since the last sync, the command exits after a quick hash comparison — no schema introspection, no DDL, no locking.

## Flags

| Flag           | Description                                                                                |
| -------------- | ------------------------------------------------------------------------------------------ |
| `--dry-run`    | Show the plan without applying any changes                                                 |
| `--yes`        | Skip the confirmation prompt (CI mode)                                                     |
| `--force`      | Re-sync even if the schema hash matches                                                    |
| `--safe`       | Skip destructive operations (column drops, table drops, type changes that empty the table) |
| `-c, --config` | Path to `atscript.config.mts` (auto-resolved if omitted)                                   |
| `--check`      | Show the plan only; exit `1` when changes are needed, `2` when some are destructive        |
| `-f, --format` | Write the plan as `json` or `markdown` instead of applying it                              |
| `--out`        | Write the `--format` output to this file instead of stdout                                 |

### `--dry-run`

Shows exactly what would change without touching the database. Use this to preview changes before applying:

```bash
npx asc db sync --dry-run
```

### `--yes`

Skips the interactive confirmation prompt. Non-destructive changes are always applied without prompting; `--yes` extends this to destructive changes as well:

```bash
npx asc db sync --yes
```

Without `--yes`, a destructive plan needs an answer. When stdin closes without one (a CI job), nothing is applied and the command exits with `1`.

### `--force`

Bypasses the [hash-based change detection](./#how-it-works). The command will introspect the database and diff against your `.as` definitions regardless of whether the stored hash matches:

```bash
npx asc db sync --force
```

### `--safe`

Skips the operations that lose data: column drops, table drops, `@db.sync.method 'drop'`, and a table rebuild while a removed column is pending. Everything else is applied. See [Safe Mode](./#safe-mode) for details.

```bash
npx asc db sync --safe
```

The skipped changes stay pending. Such a run lists them as `— skipped (safe mode)`, exits with `0`, and says instead of the success line:

```
Schema synced — work skipped in safe mode is still pending; a run without --safe applies it.
```

Until you run it without `--safe`, further runs with `--safe` answer `Nothing to do — work skipped in safe mode is still pending; a run without --safe applies it.`

A removed table or view that `--safe` kept is dropped by the next run that changes the schema, or by a run with `--force`. A run without `--safe` that has nothing else to do lists it and answers `Nothing to do — the tables and views to drop were kept by --safe; the next schema change drops them, or --force.`

### `--check` {#check}

Fails a CI job when the database does not match the models. It never applies anything:

```bash
npx asc db sync --check
```

| Exit code | Meaning                                                                               |
| --------- | ------------------------------------------------------------------------------------- |
| `0`       | The schema is up to date                                                              |
| `1`       | Changes are needed, or the plan has errors or [refusals](#refused-runs)               |
| `2`       | The changes needed include destructive ones (dropped columns or tables, type changes) |

`--dry-run` is the preview for people: it exits with `0` when changes are needed. `--check` is the gate for CI.

### `--format` and `--out` {#format}

Write the plan as a document and apply nothing:

```bash
# For a comment on a pull request
npx asc db sync --format markdown --out schema-plan.md

# For a script: only the JSON goes to stdout, the other messages are muted
npx asc db sync --format json

# Gate the job and keep the plan
npx asc db sync --check --format json --out plan.json
```

With `--out` the console output stays as it is. The JSON document has:

| Key                                                 | Meaning                                                                                                                                                                                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`, `schemaHash`                              | The status of the plan and the hash of the models                                                                                                                                                                                                            |
| `destructive`, `hasChanges`, `hasErrors`, `refused` | Flags over all entries                                                                                                                                                                                                                                       |
| `entries[]`                                         | One object per table or view with every field of `SyncEntry` (column, type and foreign-key changes, `pkChange`, `skipped`, `dependsOn`, `dropGroup`, `refused`), plus `kind` (`"table"` or `"view"`), `destructive`, `hasChanges`, `hasErrors` and `pending` |

## Output Format

The CLI displays a structured plan grouped by tables and views. Each entry shows a status indicator:

| Symbol | Color | Meaning                                                  |
| ------ | ----- | -------------------------------------------------------- |
| `+`    | Green | New table/column/FK will be created                      |
| `~`    | Cyan  | Existing table will be modified                          |
| `-`    | Red   | Table/column/FK will be dropped                          |
| `!`    | Red   | Type change or destructive operation                     |
| `✓`    | Green | Already in sync                                          |
| `✗`    | Red   | Error (rename conflict, missing sync method)             |
| `✖`    | Red   | `refused:` — pre-flight refusal; the run applies nothing |

Entries are printed in execution order (tables parents-first, drops children-first); `· after: …` lines show the dependencies, `! PK (id) → (code) — rebuild (table is empty)` a primary-key change (`— skipped (safe mode)` under `--safe`), `· dropped with: …` a foreign-key cycle dropped as one group.

### Example output

```
Tables:
  + users — create
      + id (number) PK — add
      + name (string) — add
      + email (string) — add

  ~ posts — alter
      + published_at (number) — add
      ~ title_text → title — rename
      - old_column — drop

  ✓ comments — in sync

Views:
  + active_users — create
  ✓ [V] user_stats — in sync
```

After applying changes, the result summary shows what was actually done:

```
Schema synced successfully. Hash: a1b2c3d4

Tables:
  + users — created
      + id — added
      + name — added
      + email — added

  ~ posts — altered
      + published_at — added
      ~ title_text — renamed
      - old_column — dropped
```

## Examples

Preview changes without applying:

```bash
npx asc db sync --dry-run
```

Auto-approve for CI/CD pipelines:

```bash
npx asc db sync --yes
```

Safe mode — only additive changes:

```bash
npx asc db sync --safe
```

Force a full re-sync, ignoring the stored hash:

```bash
npx asc db sync --force
```

Use a specific config file:

```bash
npx asc db sync -c ./config/atscript.config.mts
```

Combine flags for CI with safe mode:

```bash
npx asc db sync --yes --safe
```

## The Inventory Must Be Complete {#inventory}

A plan is the difference between your models and the live schema. A model that the CLI failed to load looks the same as a table you deleted, and the plan would propose to drop it. So the command never plans from a part of the models.

The inventory is every exported type with `@db.table`, `@db.view` or `@db.view.for`. A view declared with only `@db.view.for` is a managed view.

1. **Errors in `.as` files stop the command.** They are printed, followed by `Fix the errors above before syncing.`, and the exit code is `1`. Warnings are printed and do not stop it.
2. **A model file that cannot be loaded stops the command.** Every failed file is listed as `✖ <file>: <message>`, followed by the line below, and the exit code is `1`. No connection to the database is opened.

   ```
   Could not load N compiled model module(s); aborting before planning — a partial inventory would propose dropping tables.
   ```

3. **Folders are kept.** `models/order.as` may import `../shared/money.as`, and two `.as` files of the same name in different folders do not collide.
4. **Models may extend a type of a package.** A package that ships only its `.as` files is compiled with your models; one that offers JavaScript to Node is loaded as it is. A table declared in a compiled package is not part of the inventory until you [add it](./configuration#packaged-models). The command names the ones it leaves out.

The compiled models go into a temporary folder under the project root, so that imports of packages resolve through your `node_modules`. It is removed when the command ends, also after an error.

## Error Handling

The CLI exits with a non-zero code when:

- **No `db` config** — the `atscript.config.mts` has no `db` field
- **Schema errors** — rename conflicts, type changes without `@db.sync.method`, or external view validation failures
- **Adapter not found** — the specified adapter package is not installed

When errors are detected in the plan, the CLI prints the errors and exits without applying any changes.

### Refused runs {#refused-runs}

Pre-flight refusals (a populated table's primary key changing, a removed table still referenced by a model, a foreign key to a table that exists nowhere, a physical table under a managed view's name, …) appear in the plan as `✖ refused: <name>` with the reason below it. Such a run applies **nothing**: no DDL, no tracking, no hash. See [Pre-flight refusals](./#pre-flight-refusals) for every message.

- The plan shows the refusals before anything runs. The command, also with `--dry-run`, `--check` or `--format`, exits with `1` and `Schema sync would be refused — nothing would be applied. Fix the issues above.` In the JSON plan the entry and the document have `"refused": true`.
- When the run itself is refused, the refused entries are printed under `Schema sync refused — nothing was applied.` and the exit code is `1`.

### Failed runs {#failed-runs}

A run can be applied and still leave entries with errors, for example a statement that the database rejected. The CLI then prints every entry, the failed ones as `✗ <name> — error` with their errors, and exits with `1`:

```
Schema sync failed for 1 entry — see above; the schema hash was not stored.
```

Because the hash is not stored, the next run plans the remaining changes again. In code such a run has [`status: "failed"`](./#sync-result-statuses).

An external view that failed its check is the exception. When it is the only failure, the hash is stored and the message ends at `see above.`; the exit code is still `1`.

### Exit Codes

| Code | Meaning                                                                                                                                                                                                    |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The sync completed (with work skipped by `--safe` too), the schema was up to date, `--dry-run` or `--format` showed a plan without errors, you answered no to the question, or there are no models to sync |
| `1`  | Errors in the models or in the plan, a refused or failed run, no answer on stdin, no `db` config, an adapter that cannot be loaded, a failed connection; with `--check`: changes are needed                |
| `2`  | Only with `--check`: destructive changes are needed                                                                                                                                                        |

`asc` exposes `--help` and `--version` from the underlying `@atscript/typescript` CLI; both exit with `0`.

## Next Steps

- [Configuration](./configuration) — config file setup for schema sync
- [What Gets Synced](./what-gets-synced) — detailed change categories
- [How Sync Works](./) — architecture and internals

---
description: "asc db sync: read the plan, preview and check without changing anything, exit codes for CI, and the plan as JSON or Markdown."
---

# The Sync Command

`asc db sync` compares your models with the database, shows a plan, and carries it out. It takes the address of the database from [`atscript.config.js`](./configuration).

```bash
npx asc db sync
```

```text
Found 3 type(s)

╔══════════════════════════════════════╗
║           Schema Sync Plan           ║
╚══════════════════════════════════════╝

Tables:
  ~ customers — alter
      + phone (string) — add
      ~ email → mail — rename

  ~ orders — alter
      - product — drop
      · after: customers

Views:
  + [V] open_orders — create
      · after: orders

Apply these changes? (includes destructive operations) [y/N]
```

It compiles the `.as` files itself, so you need not run `asc` first. After the run it prints the same list again, with what it did.

## When it asks {#destructive}

It asks only before **destructive** changes: a column or a table is deleted, a type or a primary key changes, a table is built again, or a view changes. Everything else is applied at once. To look first, use [`--dry-run`](#preview).

## Read the plan

| Sign | Meaning                                                     |
| ---- | ----------------------------------------------------------- |
| `✓`  | nothing to do                                               |
| `+`  | is added                                                    |
| `~`  | is changed or renamed                                       |
| `-`  | **is deleted**                                              |
| `!`  | a type, a key or a value changes, or `--safe` leaves it out |
| `✗`  | an error: this table is not changed                         |
| `✖`  | [refused](#refused-runs): nothing at all is changed         |

`· after: customers` says that `orders` waits for another table. Views have a mark: `[V]` is a view, `[M]` a materialized one, `[E]` an [external](/views/view-types#external-views) one.

::: warning The plan does not speak of the rows
A new required field fills the rows that exist with an empty value, and the plan shows only `+ country (string) — add`. The [table of all changes](./what-gets-synced) says what happens to them.
:::

## Options

| Option         | Meaning                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `--dry-run`    | shows the plan and changes no table                                                                             |
| `--yes`        | applies destructive changes without a question                                                                  |
| `--safe`       | leaves out what deletes columns or tables: [Safe Mode](./safe-mode)                                             |
| `--force`      | runs although the models have not changed, for example to repair a [change by hand](./keys-and-indexes#by-hand) |
| `--check`      | shows the plan, and answers with the [exit code](#check)                                                        |
| `-f, --format` | writes the plan as `json` or `markdown`, and applies nothing                                                    |
| `--out`        | the file for `--format`. **Without `--format` it is ignored, and the command syncs**                            |
| `-c, --config` | another configuration file                                                                                      |

## Preview {#preview}

```bash
npx asc db sync --dry-run
```

The preview needs a connection with the right to create tables, because sync keeps its notes in a table of its own, `__atscript_control`. It is created even by a preview. The same is true for `--check` and `--format`.

## Check in CI {#check}

```bash
npx asc db sync --check
```

| Exit code | Meaning                                                              |
| --------- | -------------------------------------------------------------------- |
| `0`       | the database fits the models, **or no model was found**              |
| `1`       | changes are needed, or something is wrong                            |
| `2`       | changes are needed, and some of them are [destructive](#destructive) |

- `--check` never changes anything. `--dry-run` shows the same plan, but ends with `0`.
- After a run with `--safe`, `--check` ends with `1` or `2` as long as something is left out. `--check --safe` does too.

::: warning A check without models passes
If the patterns in the [configuration](./configuration#scoping-sync-to-specific-files) match no file, the command prints `Nothing to sync.` and ends with `0`. Make sure once that the check prints `Found … type(s)`.
:::

## The plan as a document {#format}

```bash
# for a comment on a pull request
npx asc db sync --format markdown --out schema-plan.md

# for a script: only the JSON goes to stdout
npx asc db sync --format json

# check, and keep the plan
npx asc db sync --check --format json --out plan.json
```

The JSON has these fields:

| Field                                               | Meaning                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `status`                                            | `"up-to-date"` or `"changes-needed"`                                                                                           |
| `schemaHash`                                        | a short code that changes with the models                                                                                      |
| `destructive`, `hasChanges`, `hasErrors`, `refused` | `true` if one of the entries is                                                                                                |
| `entries`                                           | one object per table and view, with the fields of a [`SyncEntry`](./programmatic#syncentry), and `kind`: `"table"` or `"view"` |

## All exit codes {#exit-codes}

| Code | When                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | done, nothing to do, a preview without errors, you answered "no", or no model was found                                                                                                 |
| `1`  | errors in the models or in the plan, a refused or failed run, no answer to the question, no `db` in the configuration, a missing adapter package, no connection; `--check` with changes |
| `2`  | only `--check`, with destructive changes                                                                                                                                                |

In a script nobody can answer. Without `--yes` a plan with destructive changes then ends with `No answer on stdin — nothing was applied. Use --yes to apply without the prompt.`

## All models or none {#inventory}

A model that the command cannot load looks like a table that you removed. So it does not plan with a part of them:

- An error in an `.as` file stops it: `Fix the errors above before syncing.`
- A model that cannot be loaded stops it too, before the database is opened: `Could not load 1 compiled model module(s); aborting before planning`.
- It takes every exported interface with `@db.table`, `@db.view` or `@db.view.for`. Models that come [from a package](./configuration#packaged-models) are named, but not synced, until you add them.

## Refused runs {#refused-runs}

```text
  ✖ refused: orders
      Primary key of "orders" changed (id → code) but 3 rows have a NULL or duplicate (code) — fix or remove them (or migrate manually) and re-run.

Schema sync would be refused — nothing would be applied. Fix the issues above.
```

Nothing has changed, in no table. Every message is in [Refused and Failed Runs](./errors#refused).

## Failed runs {#failed-runs}

```text
Schema sync failed for 1 entry — see above; the schema hash was not stored.
```

The other tables **have** changed. Correct the cause and run the command again: it goes on with what is missing. See [what stays after an error](./errors#failed).

## What the command cannot do

- **It runs no [data steps](./data-steps).** If you change rows together with the tables, sync [from your code](./at-startup).
- **It ignores [`@db.space`](./model-manifest#multi-database-apps-db-space).** All models go into its one database. For several databases see [Connect the Command](./configuration#several-databases).

## Next steps

- [Deploy](./ci-cd)
- [What Sync Changes](./what-gets-synced)
- [Connect the Command](./configuration)

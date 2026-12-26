---
description: "Sync a database that is in use: check the plan in CI, sync before the start, let an old and a new version run side by side, and go on after a failed run."
---

# Deploy

In a deployment, sync the database first and start the new version of your app after it. Then no request meets a table that does not fit.

```bash
npx asc db sync --yes --safe && ./start-new-version.sh
```

If the sync fails, it ends with exit code 1, and the old version keeps running.

- `--yes`: nobody is there to answer a question.
- `--safe`: no column and no table is deleted by accident. [Safe Mode](./safe-mode) has the details.
- The sync runs as the owner of the tables. The app itself then needs [no right to create tables](./at-startup#rights).

## Look at the plan first {#check-in-ci}

Let the pull request show what it will do to the database. `--check` ends with `1` if there are changes, and with `2` if some of them delete data:

```yaml
name: Database plan
on: pull_request

jobs:
  plan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - name: Compare the models with the database
        run: npx asc db sync --check --format markdown --out plan.md
        continue-on-error: true
        env:
          DATABASE_URL: ${{ secrets.STAGING_DATABASE_URL }}
      - run: cat plan.md >> "$GITHUB_STEP_SUMMARY"
```

`atscript.config.js` takes the address [from the environment](./configuration). Use a database with the same tables as production, not production itself: a preview needs [the right to create tables](./cli#preview). If the check should stop the job, remove `continue-on-error`.

For a rule of your own, ask for the [plan in code](./programmatic#plan).

## Two versions at once {#two-versions}

While you replace the instances one by one, the old version works on the new tables. It must be able to read and write them. So **first add, and remove later**:

| Change in the new version          | The old version meanwhile                                                                                                                                                        | Do it like this                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| new optional field                 | works                                                                                                                                                                            |                                                                                  |
| new field with `@db.default`       | works, the database fills the default. On SQLite `@db.default.now` and `.uuid` give `0` and `""`. MongoDB fills nothing                                                          | on these two make it optional, or fill the rows afterwards                       |
| **new required field without one** | **on MySQL it cannot insert**: `Field 'country' doesn't have a default value`. On SQLite, PostgreSQL and SQL Server its new rows get the [empty value](./change-fields#required) | optional first, required in the next deployment                                  |
| removed field                      | finds the field empty, cannot write it or filter by it                                                                                                                           | remove it [in three steps](./change-fields#remove), with `--safe`                |
| renamed field or table             | the same. After a renamed table, every call fails                                                                                                                                | rename [only in the code](./rename#only-in-code), or accept a short interruption |
| another type                       | may write values that do not fit                                                                                                                                                 | a new field, [copy the values](./data-steps), remove the old one later           |
| new unique index                   | gets `CONFLICT` for values that are there already                                                                                                                                | handle the error before you add the index                                        |

::: danger Only the new version may sync
If your app [syncs at start](./at-startup), an instance of the old version that restarts during the deployment deletes the columns that only the new version has. Sync in the deployment instead, or at least with `safe: true`.

After a rename even a safe sync of the old version does harm: it adds the old column or table again, empty. The next sync of the new version then finds [both names](./rename#conflicts) and stops.
:::

## After a failed run {#after-a-failed-sync}

A run that ends with `failed`, or whose process was stopped, has changed a part of the database. Which part is in [Refused and Failed Runs](./errors#failed). Correct the cause, for example two rows with the same value under a new unique index, and sync again:

- **The same version** goes on where the run stopped.
- **The version before it** gives renamed columns and tables their old names back, with all values. This works only after a failed run. Without `--safe` it also removes the columns that only the new version has. Two things it does not change back: the source of a derived column, and on SQLite a foreign key that was removed.
- **A third version** finds the values of a renamed field too, if it has `@db.column.renamed` with the old name.

## Go back to the version before {#rollback}

After a successful sync there is no command that undoes it. You start the old version again and correct the tables with a model. Do this **before** the old version syncs, because its sync deletes everything that only the new one had, also a renamed column with its values:

| What the sync did          | Going back                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| added a field or a table   | the old version ignores it. If that version syncs without `--safe`, the column or table is deleted |
| renamed something          | rename it back: [`@db.column.renamed`](./rename) with the new name, above the old field            |
| changed a type             | change it back. What was [rounded or cut off](./change-types) does not come back                   |
| removed a field or a table | **only from a backup**                                                                             |

## Next steps

- [Refused and Failed Runs](./errors)
- [Add, Change and Remove Fields](./change-fields)
- [Change Data Once](./data-steps)

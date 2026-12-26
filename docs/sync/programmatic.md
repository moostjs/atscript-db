---
description: "Functions, options and results of @atscript/db/sync: syncSchema, planSchema, SchemaSync, SyncEntry, and how to print a plan."
---

# Sync API

Everything here comes from `@atscript/db/sync`.

| Function                              | What it does                                                          |
| ------------------------------------- | --------------------------------------------------------------------- |
| `syncSchema(space, models, options?)` | changes the database. See [Sync When the App Starts](./at-startup)    |
| `planSchema(space, models, options?)` | says what a sync would do                                             |
| `new SchemaSync(space, logger?)`      | both as methods: `plan(models, options?)` and `run(models, options?)` |
| `rewriteRowsStep(model, options)`     | a [data step](./rewrite-rows) that corrects rows                      |

`models` is a list of tables and views, in any order. A model that is there twice counts once.

## Options

| Option                                                  | Default  | Meaning                                                                                                             |
| ------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `safe`                                                  | `false`  | deletes no column and no table: [Safe Mode](./safe-mode)                                                            |
| `force`                                                 | `false`  | runs although the models have not changed. Of several instances each one runs, one after the other                  |
| `dataSteps`                                             | none     | [changes of rows](./data-steps) that run once                                                                       |
| `onError`                                               | `"warn"` | [after a failed or refused run](./at-startup#on-error): `"warn"`, `"throw"` or `"silent"`                           |
| `logger`                                                | none     | an object with `log`, `warn`, `error` and so on. Without one, only the summary and errors are written, to `console` |
| `lockTtlMs`, `waitTimeoutMs`, `pollIntervalMs`, `podId` |          | [several instances at once](./at-startup#several-instances)                                                         |

`planSchema()` takes `safe`, `force` and `dataSteps`.

## The plan {#plan}

```ts
import { planSchema, syncSchema } from "@atscript/db/sync";
import { db } from "./db.ts";
import { atscriptModels } from "./models.ts";

const plan = await planSchema(db, atscriptModels);

for (const entry of plan.entries) {
  console.log(entry.print("plan").join("\n"));
}

if (plan.entries.some((entry) => entry.destructive)) {
  console.error("This deletes data. Run `npx asc db sync` yourself.");
  process.exit(1);
}

await syncSchema(db, atscriptModels, { onError: "throw" });
```

| Field              | Meaning                                                                            |
| ------------------ | ---------------------------------------------------------------------------------- |
| `status`           | `"up-to-date"` or `"changes-needed"`                                               |
| `entries`          | one [`SyncEntry`](#syncentry) for each table and view, also those without a change |
| `schemaHash`       | a short code that changes with the models                                          |
| `pendingDataSteps` | the ids of the data steps that would run, if you passed some                       |

- An error is an entry with `hasErrors: true`, a refused change has `refused: true` too. The status is `"changes-needed"` as long as there is one.
- `"up-to-date"` means that the **models** have not changed since the last sync, and that no entry has an error. If somebody changed the database [by hand](./keys-and-indexes#by-hand), the entries show it all the same.
- A plan changes nothing, but creates the table `__atscript_control` if it is missing.

## The result {#result}

`syncSchema()` returns `status`, `entries`, `schemaHash` and, if you passed some, [`dataSteps`](./data-steps#result). `status` is one of [five values](./at-startup#on-error). `entries` is empty for `"up-to-date"` and `"synced-by-peer"`.

## `SyncEntry` {#syncentry}

One table or view in a plan or a result. The entries stand in the order in which sync works.

| Field                 | Meaning                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------- |
| `name`                | the name in the database                                                                |
| `status`              | `"create"`, `"alter"`, `"drop"`, `"in-sync"` or `"error"`                               |
| `viewType`            | `"V"` for a view, `"M"` materialized, `"E"` external. Missing for a table               |
| `destructive`         | deletes something, changes a type or key, or builds the table or view again             |
| `hasChanges`          | is neither in sync nor an error                                                         |
| `hasErrors`, `errors` | the messages                                                                            |
| `refused`             | the error stops the whole run, see [Refused and Failed Runs](./errors)                  |
| `pending`             | work is left: because of an error, or because of `safe`                                 |
| `skipped`             | what [safe mode](./safe-mode#in-code) left out                                          |
| `renamedFrom`         | the old name                                                                            |
| `recreated`           | the table or view is built again                                                        |
| `syncMethod`          | `"recreate"` or `"drop"`, if the model has [`@db.sync.method`](./change-types#recreate) |
| `dependsOn`           | names of tables and views that come before it                                           |
| `dropGroup`           | tables that refer to each other and are deleted together                                |

What changes, in the plan and in the result:

| Field                              | Items                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `columnsToAdd`                     | descriptions of the fields, with `path`, `physicalName`, `designType`, `optional`, …                         |
| `columnsToRename`                  | `{ from, to }`                                                                                               |
| `columnsToDrop`                    | names                                                                                                        |
| `typeChanges`                      | `{ column, fromType, toType, waitsFor? }`. `waitsFor` names removed tables that must be deleted first        |
| `nullableChanges`                  | `{ column, toNullable }`                                                                                     |
| `defaultChanges`                   | `{ column, oldDefault?, newDefault? }`                                                                       |
| `collationChanges`                 | `{ column, from, to }`, with the names of the database                                                       |
| `derivedChanges`                   | `{ column, reason, derived }`. `reason` is `"kind"`, `"expression"` or `"type"`                              |
| `pkChange`                         | `{ from, to, rebuild, populated? }`. `populated` is `true` if the table has rows                             |
| `optionChanges`                    | `{ key, oldValue, newValue, destructive, losesRows? }`. `losesRows` says which rows the database will delete |
| `fkAdded`, `fkRemoved`             | `{ fields, targetTable }`                                                                                    |
| `fkChanged`                        | `{ fields, targetTable, details }`                                                                           |
| `indexChanges`                     | `{ name, action }`. `action` is `"add"`, `"drop"`, `"rebuild"` or `"rename"`                                 |
| `jsonCopies`                       | `{ from, to }`: values that move [from JSON to columns](./change-fields#json)                                |
| `jsonified`                        | text columns whose values are written as JSON                                                                |
| `definitionChanged`, `cascadeFrom` | why a [view](./views#recreated) is created again                                                             |

A result also has `columnsAdded`, `columnsRenamed` and `columnsDropped`: the names of what was done.

| Method                     | Returns                                                               |
| -------------------------- | --------------------------------------------------------------------- |
| `print("plan", colors?)`   | lines of text as in [the command](./cli#read-the-plan)                |
| `print("result", colors?)` | the same after a run                                                  |
| `toInit()`                 | a plain object, for a copy: `new SyncEntry({ ...entry.toInit(), … })` |
| `withError(message)`       | a copy with this error                                                |

`colors` is an object with the functions `green`, `red`, `cyan`, `yellow`, `bold`, `dim` and `underline`, each from text to text. Without it the lines have no colours.

## All models of a module {#syncing-a-module-namespace}

A compiled `.as` file also exports interfaces that are no tables. Sync would create a table for each of them. If all your tables are in one file, you can filter them out:

```ts
import { isDbEntityType } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import * as shop from "./shop.as.js";

await syncSchema(db, Object.values(shop).filter(isDbEntityType));
```

It keeps the interfaces with `@db.table`, `@db.view` or `@db.view.for`. With models in several files, use the [generated list](./model-manifest): a table from a file that you forget is deleted.

## Data steps {#data-steps}

Fill or correct rows in the same run: [Change Data Once](./data-steps). <a id="data-steps-before-constraints"></a>Some of this must happen [before the indexes](./data-steps#before-constraints). <a id="rewrite-rows"></a>For stricter rules there is a [ready-made step](./rewrite-rows).

## Next steps

- [Sync When the App Starts](./at-startup)
- [Refused and Failed Runs](./errors)

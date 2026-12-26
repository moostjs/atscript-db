---
description: "What a refused and a failed schema sync leave behind, every message with the way out, and errors that are thrown."
---

# Refused and Failed Runs

A sync can end in two bad ways. The difference is what has changed in your database:

| Result      | Database                                                                                  | In the plan                          | The next sync                |
| ----------- | ----------------------------------------------------------------------------------------- | ------------------------------------ | ---------------------------- |
| **refused** | **nothing** has changed, in no table                                                      | `✖ refused`                          | is refused again             |
| **failed**  | tables without an error **have changed**. The one with the error may have changed in part | `✗ … — error`, or not visible before | goes on with what is missing |

The command ends with exit code 1 in both cases. In code, [`onError`](./at-startup#on-error) decides whether `syncSchema()` throws.

## Refused {#refused}

Sync looks at all changes first. If one of them cannot work, it changes nothing. `npx asc db sync --dry-run` shows the same messages.

| Message                                                                                                           | What to do                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Primary key of "x" changed … but 3 rows have a NULL or duplicate (code)`                                         | give each row a value of its own: [Primary key](./keys-and-indexes#primary-key)                          |
| `… but the table has rows; schema sync cannot rebuild a populated primary key`                                    | the new key is a new field: add it first, fill it, then make it the key                                  |
| `… but "orders.customerId" still references the old key`                                                          | let the foreign key refer to the new one                                                                 |
| `… but the referencing table "orders" is renamed in the same run`                                                 | rename it in a sync of its own                                                                           |
| `… but the table's own entry has errors`, `… the referencing table "orders" has errors`                           | correct the error that the message names                                                                 |
| `"x.id" is auto-increment but no longer part of the primary key`                                                  | remove `@db.default.increment`, or keep the field in the key                                             |
| `Table "purchases" is renamed from "orders", and a table "orders" is declared too`                                | [rename first](./rename#table), add the other table in a second sync                                     |
| `Table "purchases" is renamed from "orders", and both exist`                                                      | remove the leftover annotation, or move the rows: [Rename a table](./rename#table)                       |
| `Cannot drop "x": it is still referenced by …`                                                                    | you left out a model. Add it, or remove the reference: [Delete a table](./keys-and-indexes#drop-table)   |
| `FK orders.customerId references "x" which is neither in the sync inventory nor present in the database`          | the same                                                                                                 |
| `View "y" reads "x" which is neither in the sync inventory nor present in the database`                           | the same                                                                                                 |
| `A physical table "x" exists where managed view "x" is declared`, `A view "x" exists where table "x" is declared` | delete or rename what is there, or [take another name](./views#name-conflict)                            |
| `Two models are named "users", in the schema "auth" and the schema "shop"`                                        | give one of them another name. Schemas do not keep them apart                                            |
| `No models given: this would delete every table that sync made (…)`                                               | pass your models. Without `--safe`, tables that are missing in the list are deleted                      |
| `Managed views form a dependency cycle: a → b → a`                                                                | a view cannot read itself through another one                                                            |
| `View "x" cannot be its table's read model (@db.view.writable): …`                                                | see [Writable Views](/views/writable-views#the-row-rule)                                                 |
| `View "x" field "y": aggregate "…" is not supported by this adapter`                                              | the database cannot calculate it: [Aggregate Reference](/api/aggregate-reference)                        |
| `View "x": MemoryAdapter has no native views …`                                                                   | test this view with SQLite: [In memory](/views/view-types#read-through-on-backends-without-native-views) |

"Inventory" in a message means the list of your models.

## Errors that the plan shows {#planned}

These concern one table. It is not touched, the others are changed when you run from code. The command stops at such a plan and changes nothing.

| Message                                                                     | What to do                                                                             |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Type change on customers.zip (TEXT → number). Add @db.sync.method …`       | [Change a Type](./change-types#recreate)                                               |
| `Column rename conflict on customers: cannot rename "email" → "mail" …`     | [If both names exist](./rename#conflicts)                                              |
| `"address" of customers moves from one column per nested field …`           | [Move an object to JSON](./change-fields#json)                                         |
| `"card" of customers is a required @db.encrypted field …`                   | make it optional, fill it, then required: [A required field](./change-fields#required) |
| `Table option "…" of x changes …, which needs a new table`                  | [Capped collections](/adapters/mongodb-schema#capped)                                  |
| `@db.rel.onDelete 'setDefault' of "x": MySQL (InnoDB) has no SET DEFAULT …` | choose another [rule](/relations/referential-actions)                                  |
| `External view "x" not found in the database`, `… is missing columns: …`    | [External views](./views#external)                                                     |

## Failed {#failed}

The database refused a change that looked possible. The message begins with the step:

| Beginning                          | Frequent cause                                                                                                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Column sync failed on x: …`       | a value that does not fit [the new type](./change-types#values). Something of your own that needs the column. Equal values in a unique field under another collation. On SQL Server, something of yours that a [rebuild](/adapters/mssql-rebuild#refused) cannot carry |
| `Index/FK sync failed on x: …`     | equal values under a [unique index](./keys-and-indexes#unique). Rows without a partner under a [foreign key](./keys-and-indexes#foreign-keys)                                                                                                                          |
| `FK sync failed on x: …`           | the same, for tables that refer to each other                                                                                                                                                                                                                          |
| `JSON column copy failed on x: …`  | a value in the JSON that does not fit [its column](./change-fields#json)                                                                                                                                                                                               |
| `Table option sync failed on x: …` | an option that the server does not accept                                                                                                                                                                                                                              |
| `Rename failed on x: …`            | something else has the new name                                                                                                                                                                                                                                        |
| `Drop of "x" failed: …`            | something of your own needs it                                                                                                                                                                                                                                         |
| `View sync failed on x: …`         | on PostgreSQL, a [view of your own](./views#postgresql) that reads it. On SQL Server, [a view that it cannot build](/adapters/mssql-views#views)                                                                                                                       |

What the database looks like then:

- **All other tables have their changes.** A view can be missing until the next sync if it was to be created again.
- **In the table with the error**, the steps before the error stay, for example new columns. On PostgreSQL and MySQL a foreign key can be missing until the next sync, and the message says so. On SQL Server the column changes of a table are [one transaction](/adapters/mssql-schema#failed-run): when one of them fails, none of them stays.
- **No [data step](./data-steps) has run**, except those before the constraints.
- **What the plan listed as deleted may be gone.** Removed tables, and removed fields of the other tables, are deleted although one table failed. Use [`--safe`](./safe-mode) to keep them.
- **The value that did not fit is still there.** The column with the error keeps its type and its values.

Correct the cause and sync again, without `--force`. How to go back to the old version of your app instead is on [Deploy](./ci-cd#after-a-failed-sync).

::: tip It was only busy
`database is locked`, a deadlock or a lock timeout means that somebody else was using the table. Run the sync again.
:::

## Errors that are thrown {#thrown}

These throw with every `onError`:

| Error                                                                      | Cause                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------- |
| an error of the driver                                                     | no connection, wrong password                                 |
| `permission denied for schema public`, `CREATE command denied to user`     | the user may not [create tables](./at-startup#rights)         |
| `Schema sync lock wait timed out after …ms`, `… was stolen by another pod` | [several instances](./at-startup#several-instances)           |
| the error of a data step                                                   | [If a step fails](./data-steps#on-error)                      |
| `syncSchema: duplicate data step id "…"`, `… needs a non-empty id`         | give each step an `id` of its own                             |
| a `DbError` with the code `ENC_CONFIG_MISSING`                             | the space has no keys for [encrypted fields](/api/encryption) |

## Next steps

- [Deploy](./ci-cd)
- [Keys, Indexes and Foreign Keys](./keys-and-indexes)

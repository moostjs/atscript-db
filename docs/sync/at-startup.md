---
description: "Call syncSchema() when your app starts: which results are failures, several instances at once, the lock, and the rights that the database user needs."
---

# Sync When the App Starts

`syncSchema()` does the same as [the command](./cli), but from your code. Call it before the app takes requests:

```ts
// src/db.ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Customer, Order } from "./shop.as.js";

export const db = createAdapter("./shop.db");

await syncSchema(db, [Customer, Order], { onError: "throw" });
```

If the models have not changed since the last sync, this is one small read. So you can call it at every start.

::: danger The list must be complete
A table that was synced before and is missing in the list is **deleted**. Only an empty list is refused. Use the [generated list](./model-manifest) instead of writing it by hand.
:::

There is no question before destructive changes here, unlike with the command. For a database with real data use [`safe: true`](./safe-mode).

## Notice a failure {#on-error}

By default a sync that fails **does not throw**. It writes to the console, and your app starts with an old table:

```text
[schema-sync] failed: 1 error, 1 in-sync
[schema-sync] "customers" failed: Index/FK sync failed on customers: …
```

| `onError`          | After a failed or refused run  |
| ------------------ | ------------------------------ |
| `"warn"` (default) | writes the errors, and returns |
| `"throw"`          | writes the errors, and throws  |
| `"silent"`         | only returns the result        |

To decide yourself, look at the status:

```ts
const result = await syncSchema(db, [Customer, Order], { safe: true });

if (result.status === "failed" || result.status === "refused") {
  for (const entry of result.entries.filter((e) => e.hasErrors)) {
    console.error(entry.name, entry.errors);
  }
  process.exit(1);
}
```

| `status`           | Meaning                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `"up-to-date"`     | the models have not changed since the last sync                                   |
| `"synced"`         | this process has changed the database                                             |
| `"synced-by-peer"` | another process has done it, while this one waited                                |
| `"failed"`         | **some tables have changed, at least one has not**. The next sync goes on         |
| `"refused"`        | **nothing has changed**, because of a [change that cannot work](./errors#refused) |

No connection, a missing right, and trouble with the [lock](#several-instances) always throw, with every setting.

The errors go to the `logger` that you pass, or to `console`. A logger also gets the warnings, for example what `safe` left out: `syncSchema(db, models, { logger: console })`.

## Several instances at once {#several-instances}

Ten instances of your app may start in the same moment. The first one takes a lock in the database and does the work. The others wait, and return `"synced-by-peer"`.

| Option           | Default | Meaning                                                                   |
| ---------------- | ------- | ------------------------------------------------------------------------- |
| `waitTimeoutMs`  | `60000` | how long to wait for the other process. Then `syncSchema()` throws        |
| `lockTtlMs`      | `30000` | how long the lock of a process that died holds. A running sync extends it |
| `pollIntervalMs` | `500`   | how often a waiting process looks                                         |
| `podId`          | random  | the name of this process in the lock, to find it in the database          |

- `Schema sync lock wait timed out after 60000ms`: the other process needs longer. Raise `waitTimeoutMs` if you have tables that take minutes to change.
- `Schema sync lock was stolen by another pod`: this process could not extend its lock, for example after a long pause, and another one took over. Start it again.
- If a process dies during a sync, the next one waits until `lockTtlMs` has passed, and goes on.

::: warning Do not mix two versions
If an old and a new version of your app both sync at start, each one removes what only the other one knows. During a [rolling deployment](./ci-cd#two-versions) only the new version may sync.
:::

## Rights of the database user {#rights}

Every sync needs the right to **create tables**, also when nothing has changed, because it first makes sure that its own table `__atscript_control` exists. Without it, PostgreSQL answers `permission denied for schema public`, and MySQL `CREATE command denied to user`. On SQL Server a [table rebuild](/adapters/mssql-rebuild#refused) also needs the right `VIEW DEFINITION` on the table: a login with only `db_ddladmin`, `db_datareader` and `db_datawriter` lacks it.

If your app must not have this right, sync in the deployment as the owner of the tables, and start the app without `syncSchema()`: see [Deploy](./ci-cd). For reading and writing rows, the app needs no right on `__atscript_control`.

## In a serverless function

- The first call of each instance reads one row, if nothing has changed.
- A change must be done before the function times out. Better sync in the deployment.
- Each instance opens a connection, so put a pool in front of the database.

## Next steps

- [Generated List of Models](./model-manifest)
- [Change Data Once](./data-steps): fill or correct rows in the same run
- [Sync API](./programmatic): all options, and the plan

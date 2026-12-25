---
description: "Fill or correct rows together with a change of the tables: a data step runs once per database, in a transaction, before or after the indexes are made."
---

# Change Data Once

Sync changes tables, not values. If a change of the model needs a change of the rows too, add a **data step**: a function that runs once in each database, right after the sync has changed the tables.

## Fill a new field {#fill-a-new-field}

Customers get a required field `country`. All customers so far are from Germany:

```ts
// src/sync.ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Customer, Order } from "./shop.as.js";

const db = createAdapter("./shop.db");

// The list holds all your models: a table that is missing in it is deleted.
const result = await syncSchema(db, [Customer, Order], {
  onError: "throw",
  dataSteps: [
    {
      id: "2026-10-customer-country",
      async run(space) {
        const { modifiedCount } = await space
          .getTable(Customer)
          .updateMany({ country: "" }, { country: "DE" });
        return { note: `${modifiedCount} customers` };
      },
    },
  ],
});

console.log(result.dataSteps);
await db.close();
```

```bash
node src/sync.ts
```

```text
[schema-sync] synced: 1 alter, 1 in-sync
{
  ran: [ '2026-10-customer-country' ],
  pending: [],
  notes: { '2026-10-customer-country': '2 customers' }
}
```

The step looks for `""`, because that is [what the rows have](./change-fields#required) after the field was added. For an optional field look for `null`, on MongoDB for `{ $exists: false }`.

[`asc db sync`](./cli) runs no data steps. So call such a file in your [deployment](./ci-cd) instead of the command, with `safe: true` if you like.

## The rules

- **Once per database.** Sync remembers the `id`. A step that you add later runs at the next sync, even if no model has changed. In a new, empty database the steps run too.
- **In the order of the list**, after all tables, indexes, foreign keys and views.
- **Each in a transaction of its own.** If it throws, its writes are undone.
- **Not if the sync failed** or was refused. They wait for the next one.
- **Never change a step that has run.** Nobody runs it again. Write another one with another `id`.
- An `id` must be there and be unique, otherwise `syncSchema()` throws.

::: warning Without transactions
In memory, and on MongoDB without a replica set, the writes of a step that throws stay, and it runs again later. In rare cases two processes run it at the same time. Write it so that a second run does no harm.
:::

## If a step fails {#on-error}

`syncSchema()` throws the error of the step, whatever `onError` of the sync says. The tables are changed by then. The steps after it wait, and the next sync begins with the one that failed.

If a step may fail without harm to the others, set its own `onError`:

```ts
{
  id: "2026-11-merge-tags",
  onError: "warn",
  async run(space) {
    await mergeTags(space);
  },
}
```

The error is written to the log and stands in `result.dataSteps.failed`. The next steps run, and this one is tried again at the next sync. No later step may need its work.

## Before the indexes and foreign keys {#before-constraints}

A unique index cannot be made over equal values, so they must be corrected before. Give the step a `phase`:

```ts
// The list holds all your models: a table that is missing in it is deleted.
await syncSchema(db, [Product], {
  dataSteps: [
    {
      id: "2026-11-product-codes",
      phase: "beforeConstraints",
      async run(space) {
        const products = space.getTable(Product);
        const rows = await products.findMany({
          filter: { code: "" },
          controls: { $select: ["id"] },
        });
        for (const { id } of rows) await products.updateOne({ id, code: `P-${id}` });
      },
    },
  ],
});
```

`code` is a new field with `@db.index.unique` here. When the step runs, all tables and new columns exist, but no index, foreign key or view of this sync does.

- These steps run before all others.
- If one throws, the run stops there: the indexes and views are missing until the next sync succeeds. `onError: "warn"` is not possible.
- On SQLite a new foreign key exists already at this point. It does not check the old rows, so correct them in the step all the same.

## Notes and what is left {#result}

`result.dataSteps` says what happened:

| Field     | Meaning                                                         |
| --------- | --------------------------------------------------------------- |
| `ran`     | the steps that ran now                                          |
| `pending` | the steps that a later sync runs. Empty if everything is done   |
| `notes`   | what the steps returned as `{ note }`                           |
| `failed`  | `{ id, error }` of each step that failed with `onError: "warn"` |

A step that ran in an earlier sync is in none of them. A note is kept in the database too, in the table `__atscript_control`, up to 4,096 characters.

[`planSchema()`](./programmatic#plan) takes `dataSteps` too, and lists the ones to come in `pendingDataSteps`.

## Next steps

- [Bring Stored Rows in Line](./rewrite-rows): a ready-made step for a rule that became stricter
- [Deploy](./ci-cd)

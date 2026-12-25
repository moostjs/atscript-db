# adapters-memory (`@atscript/db-memory`)

Tables in the memory of the process: for tests, and to show runtime data as a table. No plugin, no annotations of its own.

```ts
import { createAdapter, setMemoryProvider } from "@atscript/db-memory";
import { syncSchema } from "@atscript/db/sync";

const db = createAdapter(); // an empty database of its own
await syncSchema(db, [Customer, Order]); // else unique indexes are not checked

// read-only table over a function; no sync needed
setMemoryProvider(db, Job, async () =>
  scheduler.list().map((j) => ({ name: j.id, state: j.state })),
);
await db.getTable(Job).findManyWithCount({ filter: { state: "failed" } });
```

## Provider tables

- The function runs once per read and returns ALL rows; filter, order, page, totals, `$some` follow. A page is a new call.
- Writes throw `INVALID_QUERY`. Changes → [actions](actions.md) on an `AsDbReadableController`.
- Rows are not validated; fields that are not in the model are left out.

## Differences from a real database

| Topic                                       | In memory                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| transactions                                | **nothing is undone**, also not a failed `insertMany()`                           |
| `@db.column.collate`                        | ignored, always exact                                                             |
| `search()`, `vectorSearch()`, `geoSearch()` | throw. HTTP `$search` works for `@db.column.searchable`                           |
| views                                       | only rows of one table under their own names, with a filter; others are refused   |
| `noAction`                                  | the row is deleted although others point to it                                    |
| locks                                       | `lock: "update"` is one lock for all; `isolation` does nothing                    |
| sync                                        | creates and drops tables; a renamed table is empty; `asc db sync` cannot use it   |
| lists of objects                            | `{ "lines.sku": … }` finds nothing; `$eq` / `$in` compare whole values by content |
| empty values                                | a missing field, as on MongoDB; `$ne` finds them                                  |

Rollbacks, joins, text search and collations → test on SQLite `:memory:` ([testing.md](testing.md)).

`buildMemoryPredicate`, `sortRows`, `projectRow`: its filter engine for own code; also behind `AsJsonValueHelpController`.

Docs: https://db.atscript.dev/adapters/memory , https://db.atscript.dev/adapters/memory-provider

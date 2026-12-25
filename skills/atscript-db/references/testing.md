# testing (an app that uses Atscript DB)

| Engine                           | Use for                                                                                                                                                              |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite `:memory:`                | the default: rollbacks, joins, views, totals, text search                                                                                                            |
| the database of the app (Docker) | unique text, case, patterns, search, transactions, locks: [these differ](https://db.atscript.dev/adapters/differences)                                               |
| memory adapter                   | fastest controller tests. **No rollback, joins, computed columns, text search, `@db.column.collate`; `noAction` deletes** ([adapters-memory.md](adapters-memory.md)) |
| MongoDB                          | `mongodb-memory-server` as `MongoMemoryReplSet`: a single server has no transactions                                                                                 |

## Data layer

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";

export async function makeTestDb() {
  const db = createAdapter(":memory:"); // vector search: { vector: true }
  await syncSchema(db, [User, Post]); // ALL models of the space: a missing one is dropped
  return db;
}

const db = await makeTestDb(); // one per test: full isolation, parallel-safe
await db.getTable(User).insertMany([{ name: "Ada" }, { name: "Bob" }]);
// …
await db.close();
```

- A real server: one database or schema per worker.
- Vectors read back with 32-bit precision: compare with a tolerance.
- Versions start at 0 and rise by 1 per write; a stale `$cas` gives `matchedCount: 0`, not an error.
- Test rollback on SQLite: throw inside `users.getAdapter().withTransaction(…)`, then count.
- Do not mock tables or adapters.

## Controllers

```ts
import { provideTestDbSpace, resetTestDbSpaces } from "@atscript/moost-db/testing";
import { enableLocalFetch, MoostHttp } from "@moostjs/event-http";
import { Moost } from "moost";

const db = provideTestDbSpace([User, Post]); // memory; { space: sqliteDb } registers your own, { name } a named one
const app = new Moost();
const http = new MoostHttp();
app.adapter(http);
app.registerControllers(UsersController);
await app.init(); // no listen()

const res = await http.request("/users", {
  method: "POST",
  body: JSON.stringify({ name: "Ada" }),
  headers: { "Content-Type": "application/json" },
});

const restore = enableLocalFetch(http); // before creating a Client
const users = new Client<typeof User>("/users");
await users.query();
restore();
resetTestDbSpaces();
```

Worth a test:

- `GET /meta` of every controller, also as a user with few rights: mistakes in actions, delegated actions and `computeHost` show only there. Look for `[moost-db actions]` in the log.
- Row rules: `PATCH` and `PUT` of a foreign row, a list with one foreign row, `$with` back to the table.
- Errors by `code` (`VERSION_MISMATCH`, `CONFLICT`, entry `UNIQUE`), not by text.
- `npx asc db sync --dry-run --safe` in CI against a copy of the schema ([schema-sync.md](schema-sync.md)).

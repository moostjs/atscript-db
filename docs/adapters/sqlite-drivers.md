---
description: "Use the SQLite driver of Node.js, or any other one, instead of better-sqlite3: the interface with a complete example, and what each part is for."
---

# Use Another SQLite Driver

`SqliteAdapter` works with any synchronous SQLite driver. You write a small object that passes the calls on. With `node:sqlite`, which is part of Node.js, you need no native package:

```ts
// src/node-sqlite.ts
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { TSqliteDriver, TSqliteStatementOptions } from "@atscript/db-sqlite";

export function nodeSqliteDriver(path: string): TSqliteDriver {
  const db = new DatabaseSync(path);
  const prepare = (sql: string, opts?: TSqliteStatementOptions) => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(opts?.bigInts === true);
    return statement;
  };
  const values = (params: unknown[] = []) => params as SQLInputValue[];

  return {
    run(sql, params, opts) {
      const { changes, lastInsertRowid } = prepare(sql, opts).run(...values(params));
      return { changes: Number(changes), lastInsertRowid };
    },
    all<T>(sql: string, params?: unknown[], opts?: TSqliteStatementOptions) {
      return prepare(sql, opts).all(...values(params)) as T[];
    },
    get<T>(sql: string, params?: unknown[], opts?: TSqliteStatementOptions) {
      return (prepare(sql, opts).get(...values(params)) ?? null) as T | null;
    },
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    registerFunction: (name, fn, opts) =>
      db.function(name, { deterministic: opts?.deterministic ?? false }, fn as never),
  };
}
```

```ts
// src/db.ts
import { DbSpace } from "@atscript/db";
import { SqliteAdapter } from "@atscript/db-sqlite";
import { nodeSqliteDriver } from "./node-sqlite.ts";

const driver = nodeSqliteDriver("./shop.db");

export const db = new DbSpace(() => new SqliteAdapter(driver), {
  onClose: () => driver.close(),
});
```

Create one driver per database file, and give it to all adapters, as here.

## What each part is for

| Part               | Needed for                                                                                                                         | Without it                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `run`              | writes. Returns the number of changed rows and the last id                                                                         |                                                          |
| `all`, `get`       | reads. `get` returns `null` if there is no row                                                                                     |                                                          |
| `exec`             | SQL without values, for example `BEGIN`                                                                                            |                                                          |
| `close`            | closing the file. You call it in `onClose`                                                                                         |                                                          |
| `opts.bigInts`     | exact [`long`](/api/exact-numbers) values: when it is `true`, return all integers as `bigint`, `lastInsertRowid` too               | values above 2⁵³ are rounded                             |
| `registerFunction` | [groups by day, week or month](/api/calendar-buckets): makes a function known to SQLite. With `node:sqlite` Node.js 22.13 or newer | `BUCKET_NOT_SUPPORTED`                                   |
| `hasVectorExt`     | [vector search](./sqlite-search#vector-search): `true` if you have loaded `sqlite-vec`                                             | the adapter runs `SELECT vec_version()` once to find out |

- **SQLite must be version 3.25 or newer.** `better-sqlite3` and Node.js bring one that is.
- **The driver must be synchronous.** `better-sqlite3` and `node:sqlite` are, clients for a remote database are not.
- **Errors need `code` or `errcode`.** The adapter sees from them that [another process](./sqlite-concurrency#processes) uses the file: `code` begins with `SQLITE_BUSY`, or the lowest byte of `errcode` is 5. `better-sqlite3` sets the first, `node:sqlite` the second. Without them you get the plain error of the driver instead of `LOCK_TIMEOUT`, and it is not marked as `retryable`. [`RULE_VIOLATION`](/api/db-errors#rule-violation) needs them too, as the extended code: `SQLITE_CONSTRAINT_CHECK` or 275, `SQLITE_CONSTRAINT_TRIGGER` or 1811.
- **Do not register a function called `atscript_bucket`.** The adapter uses this name.
- Turn on [WAL mode](./sqlite#wal-mode-and-pragma-tuning) in your driver if you need it. `foreign_keys` is set by the adapter.

## Next steps

- [SQLite](./sqlite): options and column types
- [Transactions and Locks on SQLite](./sqlite-concurrency)

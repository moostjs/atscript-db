---
description: "How transactions wait for each other on SQLite, how to limit the wait, and what to do when several processes use the same file."
---

# Transactions and Locks on SQLite

All tables of a `DbSpace` share **one connection** to the file. So there is only one [transaction](/api/transactions) at a time, and while it is open, every other call of your app waits, also a read:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const orders = db.getTable(Order);

const work = db.getAdapter(Order).withTransaction(async () => {
  await orders.insertOne({ status: "new", total: 12 });
  await new Promise((resolve) => setTimeout(resolve, 1000)); // something slow
});

await orders.count(); // waits until the transaction has ended
await work;
```

The calls run in the order in which they came. Nothing fails only because two requests came at the same moment. Calls inside the transaction do not wait.

So keep transactions short:

- **Do not wait for anything else in them**, such as another service or a mail server. The whole app stands still meanwhile. The same is true for a [guard](/api/write-guards), which runs inside a transaction.
- **Never call your own HTTP API from inside a transaction.** That request waits for the transaction, and the transaction waits for the request.

## Limit the wait {#timeouts}

Without a limit, calls wait as long as it takes. With one, they fail:

```ts
import { DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";

const driver = new BetterSqlite3Driver("./shop.db");

export const db = new DbSpace(
  () =>
    new SqliteAdapter(driver, {
      transactionWaitTimeoutMs: 10_000,
      transactionWaitWarnMs: 1_000,
    }),
  { onClose: () => driver.close(), logger: console },
);
```

- **`transactionWaitTimeoutMs`** is the longest time that one call waits, however many transactions are before it. Then it throws a `DbError` with the code `TX_WAIT_TIMEOUT`, a `503` in the [REST API](/http/errors). `0` means that nothing waits: a call fails at once if a transaction is open.
- **`transactionWaitWarnMs`** writes a warning to the `logger` of the `DbSpace` after this time. It helps to find the slow transaction. The default is 5 seconds.

`createAdapter()` takes both options too, but no logger, so there you see no warning.

## Several processes {#processes}

A second process, such as a script or a second instance of your app, has its own connection. SQLite lets only one of them write. The others wait for up to 5 seconds, which you change with the option `timeout`. After that you get a `DbError` with the code `LOCK_TIMEOUT`.

- **Try again.** The error has `retryable: true`, and nothing was changed. Repeat the whole transaction: [the function for it](/api/transactions#retrying). Check `retryable` or `isRetryableDbError(error)`, not the code `SQLITE_BUSY` of the driver.
- **Use [WAL mode](./sqlite#wal-mode-and-pragma-tuning).** Then reads do not wait for the writes of another process, and writes are shorter.
- **Your app stands still while it waits** for the other process, because the driver is synchronous. Choose a short `timeout`, and try again.

The error can come from a write, from the start or the end of a transaction, from [schema sync](/sync/), and without WAL mode also from a read.

If many processes write often, take a database with a server.

## Schema sync

Sync takes the connection for each of its steps, not for the whole run. Requests can come in between, and find a table that is half done. So sync first, and start your server after it.

## Locks and isolation levels {#locks}

- **[`lock`](/api/locking-reads)** is accepted, and changes nothing: a transaction has the database for itself anyway. `wait: "nowait"` and `"skipLocked"` have no effect.
- **[`isolation`](/api/isolation)** accepts every level, because all transactions on SQLite are `serializable`. A nested call with `join: "same"` still compares the levels that were asked for.

A transaction on **another** database does not include SQLite. If you write to SQLite inside it, that write is stored at once.

## Next steps

- [Transactions](/api/transactions)
- [SQLite](./sqlite): all options

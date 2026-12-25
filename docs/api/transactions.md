---
description: Several writes, all or nothing - withTransaction across tables, what happens on an error, which errors to retry, and what each database supports.
---

# Transactions

In a transaction, several writes happen together: either all of them are stored, or none. Here two customers become one. If the second step fails, the orders stay where they were:

```ts
import { createAdapter } from "@atscript/db-sqlite";
import { Customer, Order } from "./shop.as.js";

const db = createAdapter("./shop.db");
const customers = db.getTable(Customer);
const orders = db.getTable(Order);

const moved = await db.getAdapter(Order).withTransaction(async () => {
  const { matchedCount } = await orders.updateMany({ customerId: 2 }, { customerId: 1 });
  await customers.deleteOne(2);
  return matchedCount;
});
```

- `withTransaction` is a method of the adapter. **Any adapter of the `DbSpace`** will do: all its tables take part.
- What the function returns is the result of `withTransaction`.
- When the function throws, everything is undone, and the error comes out of `withTransaction`.

## When you need one

You need it when several calls belong together. A single call is complete by itself already, also when it writes [related rows](/relations/deep-operations), a list of rows, or deletes [with a cascade](/relations/referential-actions).

To decide by the row that a call is about to write, you need no transaction of your own either: a [guard](/api/write-guards) runs inside the one of the call.

::: warning A transaction alone does not stop two readers {#locking-reads}
Two transactions can read the same stock of 5, each subtract 1, and both write 4. On PostgreSQL and MySQL this happens with the default settings. Let the database calculate ([`$dec`](/api/update-patch#field-ops)), or [lock the row](/api/locking-reads) when you read it. If a decision depends on many rows, choose a stricter [isolation level](/api/isolation).
:::

## Rules for the function

### Wait for every call {#await}

Use `await` for each call. The transaction ends when the function ends. What is still running then, or starts later in a timer, is no longer part of it: it is stored on its own, and not undone.

### Do not wait for other services

While the transaction is open, others wait: on SQLite every query of your app, elsewhere everybody who needs the same rows. Call other services before or after it. An HTTP request to your own app from inside a SQLite transaction waits forever, unless you set a [limit](/adapters/sqlite-concurrency#timeouts).

### Do not catch the error of a write {#caught-errors}

```ts
await db.getAdapter(Customer).withTransaction(async () => {
  try {
    await customers.insertOne({ email: "ada@example.com", name: "Ada" });
  } catch {
    // wrong: the transaction may be broken now
  }
  await customers.updateOne({ id: 1, name: "Ada Lovelace" });
});
```

After a refused write, PostgreSQL accepts no further statement in this transaction. The next one throws `current transaction is aborted`, a plain error of the driver without a code. If there is no next one, `withTransaction` throws at its end, with your error as `cause`, and nothing is stored. MongoDB starts the whole function again, and again, until it gives up after two minutes with `SERIALIZATION_FAILURE`. SQLite, MySQL and SQL Server go on, so you do not notice it in a test with SQLite. Only after a deadlock MySQL has undone everything: then each further call and `withTransaction` itself throw `DEADLOCK` again. SQL Server does the same after a deadlock, after a trigger that refuses the write or fails, and after any error while `XACT_ABORT` is on: each further call and `withTransaction` throw that error again, such as `DEADLOCK` or `RULE_VIOLATION` ([when this happens](/adapters/mssql-transactions#ended)).

To skip rows that exist, use [`onConflict: "ignore"`](/api/upsert). Otherwise catch the error outside of `withTransaction`. An error that the model finds, such as a missing field, does not reach the database and is harmless.

### Calls inside each other {#nesting}

If a function that uses `withTransaction` is called inside another transaction, it takes part in it. There is still only one, and the outer one decides. So when the inner function throws and you catch that error, **nothing is undone**: its writes are stored together with the others.

`db.getAdapter(Order).inTransactionScope()` tells whether a transaction is open.

## Try again {#retrying}

When two transactions block each other, the database ends one of them. This is normal, and the same work usually succeeds a moment later. Such an error is a `DbError` with `retryable: true`:

| Code                    | What happened                                                         |
| ----------------------- | --------------------------------------------------------------------- |
| `DEADLOCK`              | two transactions waited for each other                                |
| `LOCK_TIMEOUT`          | a lock was not free in time. On SQLite: another process uses the file |
| `SERIALIZATION_FAILURE` | somebody changed the data that this transaction relies on             |

Repeat the **whole** function, not only the last call, because everything was undone:

```ts
import { isRetryableDbError } from "@atscript/db";

export async function withRetry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.getAdapter(Order).withTransaction(work);
    } catch (error) {
      if (!isRetryableDbError(error) || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}
```

Do this only around the outermost transaction. The function may run several times, so it should not send mails. Any statement can end this way, also a read, and so can the end of the transaction. The original error of the driver is in `error.cause`. The REST API answers `503`.

## What each database does {#adapter-behavior}

| Database   | Transactions                                                                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL | yes. Uses one connection of the pool until the end                                                                                                                                                                                              |
| MySQL      | yes. Uses one connection of the pool until the end                                                                                                                                                                                              |
| SQL Server | yes. Uses one connection of the pool until the end. Calls that you start together, with `Promise.all`, [wait for each other](/adapters/mssql-transactions#one-at-a-time)                                                                        |
| SQLite     | yes, one after the other. All other queries of your app [wait meanwhile](/adapters/sqlite-concurrency)                                                                                                                                          |
| MongoDB    | only with a **replica set** (or a sharded cluster). A single server runs the function without a transaction, and nothing is undone. The driver may run your function more than once. Make the calls one after another, never with `Promise.all` |
| Memory     | no: the function runs, but nothing is undone. Test with SQLite and `":memory:"` instead                                                                                                                                                         |

Transactions cover rows, not changes of the tables. [Schema sync](/sync/) runs outside of them.

### Two databases {#transaction-state-is-per-adapter-family}

A transaction belongs to one `DbSpace`. If you write to a second database inside it, that write is stored at once and stays, even if the transaction fails.

## Next steps

- [Lock Rows While You Read](/api/locking-reads)
- [Isolation Levels](/api/isolation)
- [Row Versions](/api/versioning): protect a row without a transaction
- [Skip or Update Existing Rows](/api/upsert)

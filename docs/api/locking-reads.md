---
description: Read a row and keep others from changing it until your transaction ends, fail at once when it is locked, or skip locked rows for a job queue.
---

# Lock Rows While You Read

You read a row, decide, and write it. With `lock`, nobody can change the row in between:

```ts
await db.getAdapter(Order).withTransaction(async () => {
  const order = await orders.findById(3, { lock: "update" });
  if (order?.status !== "new") throw new Error("This order is paid already");
  await orders.updateOne({ id: 3, status: "paid" });
}); // the lock ends here
```

A second call for the same order waits at `findById` until the first [transaction](/api/transactions) has ended. Then it reads the new status, and stops with the error. The tables are those of [the shop](/api/queries#shop).

`findById`, `findOne` and `findMany` take the lock as their second argument. It is not part of the query, so a client of the REST API can never set it.

## Options

| Option                    | Meaning                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `lock: "update"`          | nobody else can lock or change the row. Use it when you will write the row                                |
| `lock: "share"`           | others can take the same lock, but nobody can change the row. Use it when the row must only stay as it is |
| `wait: "block"` (default) | waits until the row is free                                                                               |
| `wait: "nowait"`          | throws a `LOCK_TIMEOUT` at once if the row is locked                                                      |
| `wait: "skipLocked"`      | leaves locked rows out of the result                                                                      |

Reads without `lock` never wait for a locked row on PostgreSQL and MySQL. They see its last stored state. On SQL Server this needs [`READ_COMMITTED_SNAPSHOT`](/adapters/mssql-transactions#read-committed-snapshot) on: without it, such a read waits.

## A job queue: skip what others hold

Several workers take orders to pack, and no order goes to two of them:

```ts
await db.getAdapter(Order).withTransaction(async () => {
  const batch = await orders.findMany(
    { filter: { status: "paid" }, controls: { $sort: { id: 1 }, $limit: 10 } },
    { lock: "update", wait: "skipLocked" },
  );
  await orders.bulkUpdate(batch.map(({ id }) => ({ id, status: "shipped" })));
});
```

`findById` with `skipLocked` answers `null` when the row is locked. So here `null` does not mean that the row is missing.

## Rules

- **Only inside a transaction** of the same database. Anywhere else the call throws `INVALID_QUERY`, because the lock would end at once.
- **Only the rows of this table are locked**, not the ones that `$with` loads, and not those that a [filter by related rows](/api/related-filters) looks at. Lock them with a read of their own.
- **Not for views, totals and counting.** `findMany`, `findOne` and `findById` of a table are the only calls with a lock.
- **The lock ends with the outermost transaction.**

## Advice

- **Keep the transaction short.** Everybody who wants to write the row waits for you.
- **Lock by the primary key, or filter by a field with an index.** Otherwise MySQL and SQL Server lock every row that they look at, in the worst case the whole table.
- **Do not use `$skip`.** The skipped rows are locked as well.
- **Lock several rows in the same order everywhere**, for example with `$sort: { id: 1 }`. Otherwise two transactions can wait for each other. If it happens, [try again](/api/transactions#retrying).

## What each database does {#adapter-behavior}

| Database   | `lock`                                                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL | all options. At a stricter [isolation level](/api/isolation), a row that somebody changed since your transaction began ends it with `SERIALIZATION_FAILURE`             |
| MySQL      | all options. A read with a lock sees the latest state, a read without one may see the state from the start of the transaction                                           |
| SQL Server | all options. In a `serializable` transaction, `skipLocked` is refused with `LOCK_NOT_SUPPORTED`: see [Locks while you read](/adapters/mssql-transactions#locking-reads) |
| SQLite     | accepted, but nothing more to do: a transaction already has the whole database for itself. So `nowait` and `skipLocked` have no effect                                  |
| MongoDB    | refused with `LOCK_NOT_SUPPORTED`. Use a [row version](/api/versioning)                                                                                                 |
| Memory     | `lock: "update"` makes other reads with this lock wait. Writes and other reads do not wait. `share`, `nowait` and `skipLocked` have no effect                           |

## Next steps

- [Row Versions](/api/versioning): the same protection without holding a lock, also across several requests
- [Isolation Levels](/api/isolation): when the decision depends on many rows
- [Transactions](/api/transactions)

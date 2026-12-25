---
description: "Add transactions to your adapter: three methods, one connection per transaction, isolation levels, and rows locked for a read."
---

# Transactions and Locks

With [transactions](/api/transactions), several writes are stored together or not at all. The base class opens, nests and closes them. Your adapter says how to begin and how to end one.

Without these methods, `withTransaction()` only calls the function. Nothing fails, and nothing is undone after an error.

## Three methods {#begin-commit-rollback}

This adapter has a pool. A transaction needs one connection for itself until the end:

```ts
// src/pool-adapter.ts
import { BaseDbAdapter } from "@atscript/db";
import type { TTransactionOptions } from "@atscript/db";
import type { Connection, Pool } from "./pool.ts";
import { asDbError } from "./errors.ts";

export abstract class PoolAdapter extends BaseDbAdapter {
  protected readonly pool: Pool;

  constructor(pool: Pool) {
    super();
    this.pool = pool;
  }

  protected override _transactionOwner() {
    return this.pool;
  }

  protected query(sql: string, params: unknown[] = []) {
    const connection = this._getTransactionState() as Connection | undefined;
    return (connection ?? this.pool).query(sql, params);
  }

  protected override async _beginTransaction(opts?: TTransactionOptions) {
    const connection = await this.pool.connect();
    try {
      const level = opts?.isolation && ` ISOLATION LEVEL ${opts.isolation}`;
      await connection.query(`BEGIN${level ?? ""}`);
      return connection;
    } catch (error) {
      connection.destroy();
      throw error;
    }
  }
```

What `_beginTransaction` returns is the **state** of the transaction. The base class hands it to the other two methods:

```ts
  protected override async _commitTransaction(state: unknown) {
    const connection = state as Connection;
    try {
      await connection.query("COMMIT");
    } catch (error) {
      connection.destroy();
      throw asDbError(error);
    }
    connection.release();
  }

  protected override async _rollbackTransaction(state: unknown) {
    const connection = state as Connection;
    if (connection.destroyed) return;
    try {
      await connection.query("ROLLBACK");
      connection.release();
    } catch (error) {
      connection.destroy();
      throw error;
    }
  }
}
```

- **Every statement must use the connection of the transaction**, also a read and a `count`. `_getTransactionState()` returns it, or `undefined` outside of a transaction. A statement on another connection does not see the new rows, and is not undone.
- **A `COMMIT` can fail.** The base class then calls `_rollbackTransaction` too, and throws the first error. Never give such a connection back to the pool: nobody knows whether its transaction is still open.
- **A failed `COMMIT` can be worth another try.** Turn a deadlock or a conflict into a [`DbError` that can be repeated](./errors#retryable), here with `asDbError`.
- **The transaction ends when the function ends.** A call that nobody awaited runs after it, outside of the transaction.

A `withTransaction` inside another one calls only the function. Your three methods run once, for the outermost call.

## Only one connection {#one-connection}

An embedded database such as SQLite often has one connection for the whole app. Then a statement of another request runs **inside** the open transaction. If this one is undone, that row is gone too, although its insert reported success. And a second `BEGIN` fails.

So everybody else must wait until the transaction has ended. All adapters share one object that tells whether one is open:

```ts
// src/one-connection.ts
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { BaseDbAdapter } from "@atscript/db";

export interface Shared {
  driver: DatabaseSync;
  busy?: Promise<void>; // ends together with the open transaction
}

export abstract class OneConnectionAdapter extends BaseDbAdapter {
  protected readonly shared: Shared;

  constructor(shared: Shared) {
    super();
    this.shared = shared;
  }

  protected override _transactionOwner() {
    return this.shared;
  }

  protected async query(sql: string, params: SQLInputValue[] = []) {
    while (this.shared.busy && !this.isInTransaction()) await this.shared.busy;
    return this.shared.driver.prepare(sql).all(...params);
  }
```

```ts
  protected override async _beginTransaction() {
    while (this.shared.busy) await this.shared.busy;
    let end = () => {};
    this.shared.busy = new Promise<void>((resolve) => {
      end = () => {
        this.shared.busy = undefined;
        resolve();
      };
    });
    try {
      this.shared.driver.exec("BEGIN IMMEDIATE");
    } catch (error) {
      end();
      throw error;
    }
    return end;
  }

  protected override async _commitTransaction(end: unknown) {
    this.shared.driver.exec("COMMIT");
    (end as () => void)();
  }

  protected override async _rollbackTransaction(end: unknown) {
    try {
      this.shared.driver.exec("ROLLBACK");
    } finally {
      (end as () => void)();
    }
  }
}
```

- **No `await` between the check and the statement.** Otherwise another transaction can begin in between.
- **Statements of schema sync wait too.** Send every statement through a method like `query`.

## Who shares a transaction {#owner}

Each table has its own adapter object, but all tables of a database must share the transaction. `_transactionOwner()` returns the object that they have in common: the driver, the pool or the client.

::: warning Always override it
The default is your adapter class. Then **two databases** with the same adapter also share one transaction, and a write for the second one goes to the connection of the first.
:::

The table also uses it to decide whether two tables are in the same database, for example for a [filter over a relation](./relations#supports-relation-filters).

## Isolation levels {#isolation}

By default, `withTransaction(fn, { isolation })` throws `ISOLATION_NOT_SUPPORTED`. List the [levels](/api/isolation) that your database has:

```ts
  override isolationLevels(): ReadonlySet<TDbIsolationLevel> {
    return new Set<TDbIsolationLevel>(["read committed", "repeatable read", "serializable"]);
  }
```

`_beginTransaction` receives only a level from this list, or none. List a level only if your database gives **at least** what it promises.

If every transaction runs at the same level anyway, say which one. Then an inner call that asks for a level is compared with it:

```ts
  protected override _inherentIsolation(): TDbIsolationLevel {
    return "serializable";
  }
```

## Rows locked for a read {#locking-reads}

A [locking read](/api/locking-reads) keeps others away from a row until the transaction ends. By default it throws `LOCK_NOT_SUPPORTED`. If your database can do it, return `true` from `supportsReadLocks()`. Then `findOne` and `findMany` can receive `query.lock`:

| Property | Values                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`   | `"update"`: nobody else may lock or change the row. `"share"`: others may lock it for reading too                                        |
| `wait`   | `"block"`: wait. `"nowait"`: throw [`LOCK_TIMEOUT`](./errors#retryable) at once. `"skipLocked"`: leave the locked rows out of the result |

With `@atscript/db-sql-tools`, pass it on:

```ts
buildSelect(dialect, table, where, query.controls, query.lock);
```

```sql
SELECT * FROM "orders" WHERE "id" = ? FOR UPDATE SKIP LOCKED
```

A database that writes its locks after the table name sets [`readLockHint`](./sql-dialect#queries) in the dialect.

- `lock` comes only inside a transaction, and never for a view.
- If only one transaction can write at a time, return `true` and ignore the lock. SQLite works like this.

## If your driver has its own function {#own-with-transaction}

Some drivers run the whole transaction, with a callback. Then override `withTransaction` instead of the three methods:

```ts
  override async withTransaction<T>(fn: () => Promise<T>, opts?: TTransactionOptions): Promise<T> {
    const isolation = this._checkIsolation(opts);
    if (this.inTransactionScope()) {
      this._checkJoin(isolation, opts?.join);
      return fn();
    }
    return this.client.transaction((session) =>
      this._runInTransactionContext(session, fn, isolation),
    );
  }
```

- `_checkIsolation(opts)` returns the level, or throws if it is not in your list.
- `_checkJoin(isolation, join)` compares the level of an inner call with the open transaction.
- `_runInTransactionContext(state, fn, isolation)` runs the function so that `_getTransactionState()` returns your `state`.
- If the server cannot run transactions, call it with `undefined` as the state. But if `isolation` is set, throw `this._isolationNotSupported("…")` instead.

Two questions that sound alike: `isInTransaction()` is true in a real transaction. `inTransactionScope()` is also true if your adapter has none and only calls the function.

## Next steps

- [Errors](./errors)
- [Writes](./writes): when the table opens a transaction by itself
- [Transactions](/api/transactions), as the user sees them

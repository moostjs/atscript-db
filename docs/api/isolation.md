---
description: Choose read committed, repeatable read or serializable for a transaction, and make sure that a function runs at the level it was written for.
---

# Isolation Levels

The isolation level says how much a transaction notices of others that run at the same time. The setting of your database is right for most work. A stricter level helps when a decision depends on **several rows** that others may change, so that you cannot simply [lock one](/api/locking-reads).

An example: at least one order must stay open. Two transactions count two open orders each, and each closes another one. At the end none is open. With `serializable`, one of them fails instead:

```ts
await db.getAdapter(Order).withTransaction(
  async () => {
    const open = await orders.count({ filter: { status: "new" } });
    if (open < 2) throw new Error("One order must stay open");
    await orders.updateOne({ id: 3, status: "paid" });
  },
  { isolation: "serializable" },
);
```

## The levels

| Level               | What the transaction sees                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `"read committed"`  | each query sees what others have stored up to then. The default of PostgreSQL and SQL Server |
| `"repeatable read"` | all queries see the same state, that of the first one. The default of MySQL                  |
| `"serializable"`    | the result is as if the transactions ran one after the other                                 |

- **You get at least this level.** A database that always works more strictly fulfils every request.
- **Expect errors, and [try again](/api/transactions#retrying).** The stricter levels work by ending one of the transactions, on PostgreSQL with `SERIALIZATION_FAILURE`, on MySQL and SQL Server with `DEADLOCK`.
- **`"repeatable read"` on MySQL does not protect a value** that you read, change and write: the later write still wins. PostgreSQL ends one of the two transactions, and so does a [newer MariaDB](/adapters/mysql#mariadb), where this is the default level.
- **`"repeatable read"` on SQL Server locks the rows it reads** until the transaction ends, instead of reading one state. Others can't change those rows, so a read, change and write is protected: when two transactions do it at once, one ends with `DEADLOCK`. Rows that others add do show up in a later query.

| Database                      | What it does                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL, MySQL, SQL Server | all three levels                                                                                                            |
| SQLite                        | always serializable, so every level is fine                                                                                 |
| MongoDB                       | the first two. `"serializable"` throws `ISOLATION_NOT_SUPPORTED`, and so does every level on a server without a replica set |
| Memory                        | accepts every level and does nothing                                                                                        |

## Transactions inside each other {#join}

The level is fixed when the first transaction starts. A call inside it takes part in it, and can only check the level:

| Inner call                    | Takes part when                                       |
| ----------------------------- | ----------------------------------------------------- |
| without `isolation`           | always                                                |
| `{ isolation }`               | the open transaction has this level or a stricter one |
| `{ isolation, join: "same" }` | the outermost call asked for exactly this level       |

Otherwise it throws an `INVALID_QUERY` error whose entry has the code `ISOLATION_MISMATCH`. In the REST API this is a 500, as the mistake is in your code. So set the level on the outermost call.

If that one names no level, PostgreSQL, MySQL and SQL Server refuse every inner call that names one. SQLite accepts it, because it is always strict enough. A test with SQLite does not find this mistake, unless you use `join: "same"`:

```ts
export function settleOrders() {
  return db.getAdapter(Order).withTransaction(
    async () => {
      // written for "read committed"
    },
    { isolation: "read committed", join: "same" },
  );
}
```

`join: "same"` compares what was asked for, so it answers the same on every database. If there is no open transaction, `settleOrders()` starts one with this level. MongoDB checks the level of an inner call only with `join: "same"`.

## Next steps

- [Transactions](/api/transactions)
- [Lock Rows While You Read](/api/locking-reads)

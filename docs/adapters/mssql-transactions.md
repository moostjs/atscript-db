---
description: "Transactions on SQL Server: why READ_COMMITTED_SNAPSHOT should be on, why XACT_ABORT must be off, locks while you read, skipping locked rows, deadlocks, refusals of triggers, and what skipping existing rows locks."
---

# Transactions and Locks on SQL Server

[Transactions](/api/transactions) work on SQL Server as on PostgreSQL and MySQL. Each open transaction uses one connection of the pool until its end, and all three [isolation levels](/api/isolation) are there. Two settings of the database decide how transactions wait for each other.

## Turn on READ_COMMITTED_SNAPSHOT {#read-committed-snapshot}

Run this once for your database:

```sql
ALTER DATABASE shop SET READ_COMMITTED_SNAPSHOT ON;
```

With it, a read without a lock sees the last committed state of a row and does not wait, as on PostgreSQL and MySQL. Without it, `read committed` takes shared locks on SQL Server:

- readers and writers wait for each other, and can [deadlock](#ended),
- a row that a transaction read with `lock: "update"` blocks plain reads of it until the transaction ends, as a written row does.

Azure SQL Database has it on by default. A `DbSpace` with a [`logger`](/guide/connect#space-options) warns at schema sync while it is off:

<!-- AZURE: "Azure SQL Database has it on by default" is Microsoft's documented default; the pass checks it on the new databases of the pool (azure-checklist.md, RCSI default). -->

```text
[atscript/db-mssql] READ_COMMITTED_SNAPSHOT is OFF: SQL Server's READ COMMITTED then takes shared locks,
so readers and writers block each other and can deadlock. Recommended:
ALTER DATABASE <db> SET READ_COMMITTED_SNAPSHOT ON (the Azure SQL default).
```

## Keep XACT_ABORT off {#xact-abort}

The driver keeps `XACT_ABORT` off for the pool that it makes. A failed statement then fails alone. With `XACT_ABORT` on, any failed statement ends its whole transaction. This can come from the settings of your server, or from a [pool of your own](./mssql-connect#own-pool):

- `insertMany(rows, { onConflict: "ignore" })` inside a transaction cannot skip a conflict that ends the transaction. The call throws `CONFLICT`, and nothing of the transaction is written. A single row outside of a transaction is still skipped.
- A `DbSpace` with a `logger` warns at schema sync: `sessions run with XACT_ABORT ON: any failed statement then ends its whole transaction. The adapter expects it OFF.`

## Locks while you read {#locking-reads}

[`lock`](/api/locking-reads) works as on the other SQL databases: a locked row makes the read wait, `wait: "nowait"` throws `LOCK_TIMEOUT` at once, and `wait: "skipLocked"` leaves the row out.

SQL Server skips locked rows only at `read committed` and `repeatable read`. In a `serializable` transaction, `skipLocked` is refused with `LOCK_NOT_SUPPORTED`, a `501` in the REST API:

```text
SQL Server cannot skip locked rows in a serializable transaction — use wait 'block' or 'nowait',
or the 'read committed' / 'repeatable read' level
```

## When SQL Server ends a transaction {#ended}

A failed statement leaves the transaction open, so most errors that you catch inside it do not stop it. Two do:

- **A deadlock.** When two transactions wait for each other, SQL Server ends one of them. Its call fails with `DEADLOCK`. A lock that is not free in time is a `LOCK_TIMEOUT`. Both errors are retryable: repeat the whole transaction, as in [Try again](/api/transactions#retrying).
- **A trigger that refuses the write**, with [`RULE_VIOLATION`](/api/db-errors#rule-violation) (how to refuse is there). The write is undone, and the whole transaction ends with it. A `CHECK` rule refuses only its statement, and the transaction stays open. A system error inside a trigger, such as a failing `CAST`, is answered as that error, not as `RULE_VIOLATION`.

<!-- CHECK: that a system error inside a trigger (245, a failing CAST) also ends the transaction (SQL Server runs triggers with XACT_ABORT ON) is not covered by a live spec; docs-limits says only that it is answered as that error. -->

After SQL Server has ended a transaction, every further call in it fails with the same error, the end of `withTransaction` too, and the rollback does nothing.

## Skip existing rows in a transaction {#insert-ignore}

`insertMany(rows, { onConflict: "ignore" })` inside your transaction first looks up the keys, and then inserts only the rows that are missing. So it locks no stored row. Two cases still leave a lock on a stored row, until your transaction ends:

- another transaction stores one of these keys between the two steps,
- a stored value differs only in upper and lower case, or in spaces at the end, and so is equal under the [collation](./mssql#text) of the column.

That row is skipped, as it should be. Skipped rows can leave gaps in the counted ids.

[`lockConflicts: true`](/api/upsert#insert-ignore-lock) locks the stored rows that collide, as on PostgreSQL and MySQL. On a table without a primary key it locks only their entries in the unique indexes, so other columns of those rows can still be changed.

## Next steps

- [Transactions](/api/transactions)
- [Lock Rows While You Read](/api/locking-reads)
- [Skip or Update Existing Rows](/api/upsert)
- [Connect to SQL Server](./mssql-connect): the settings of the database

import { DbError } from "@atscript/db";
import type { TDbIsolationLevel, TDbReadLock } from "@atscript/db";

/**
 * The table hint of a locking read (`SqlDialect.readLockHint`), rendered
 * right after the table in FROM. Each row the read passes holds its lock to
 * the end of the transaction, and a hinted read is a current read: under
 * READ_COMMITTED_SNAPSHOT too it waits for a row another transaction holds,
 * then reads the latest committed row.
 *
 * - `update`: `XLOCK` — excludes every other locking read and writer of the
 *   row, a share lock included (an `UPDLOCK` would not: update and share
 *   locks are compatible). Plain reads under READ_COMMITTED_SNAPSHOT read
 *   past it, as on PostgreSQL and MySQL;
 * - `share`: `REPEATABLEREAD` — share locks, which coexist;
 * - `ROWLOCK` always; `nowait`: `NOWAIT` (a held row fails at once with
 *   error 1222 → `LOCK_TIMEOUT`); `skipLocked`: `READPAST`;
 * - `seek`: `FORCESEEK`, so the read passes, and locks, only the rows it
 *   seeks: a scan would lock every row of the table. Only for the adapter's
 *   own reads by whole keys (insert-ignore's lock read). A general read's
 *   filter may have no index to seek, and FORCESEEK then fails (error 8622).
 */
export function readLockHint(lock: TDbReadLock, seek = false): string {
  const hints = [lock.mode === "share" ? "REPEATABLEREAD" : "XLOCK", "ROWLOCK"];
  if (seek) hints.push("FORCESEEK");
  if (lock.wait === "nowait") hints.push("NOWAIT");
  if (lock.wait === "skipLocked") hints.push("READPAST");
  return ` WITH (${hints.join(", ")})`;
}

/**
 * Refuses a locking read SQL Server cannot run: `skipLocked` (`READPAST`) in
 * a SERIALIZABLE transaction, which the server would answer with error 650
 * and end the transaction.
 *
 * @throws DbError `LOCK_NOT_SUPPORTED`
 */
export function assertReadLock(lock: TDbReadLock, isolation: TDbIsolationLevel | undefined): void {
  if (lock.wait === "skipLocked" && isolation === "serializable") {
    throw new DbError("LOCK_NOT_SUPPORTED", [
      {
        path: "wait",
        message:
          "SQL Server cannot skip locked rows in a serializable transaction — use wait 'block' or 'nowait', or the 'read committed' / 'repeatable read' level",
      },
    ]);
  }
}

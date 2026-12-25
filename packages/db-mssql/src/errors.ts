import { DbError, constraintViolation, ruleViolation } from "@atscript/db";
import type { DbErrorCode } from "@atscript/db";

import { invalidQuery, mapMssqlQueryError } from "./dialect";
import { errorNumber } from "./driver/driver-error";

/**
 * 1205: deadlock victim (the server rolled the whole transaction back);
 * 1222: lock request timeout (`SET LOCK_TIMEOUT`, a `NOWAIT` hint);
 * 3960: snapshot update conflict (an application's own SNAPSHOT transaction).
 */
const CONTENTION_CODES: Record<number, DbErrorCode | undefined> = {
  1205: "DEADLOCK",
  1222: "LOCK_TIMEOUT",
  3960: "SERIALIZATION_FAILURE",
};

/**
 * `error` as the retryable `DbError` of its contention number (deadlock,
 * lock timeout, snapshot conflict), else `error` as is; the driver error is
 * kept as `cause`.
 */
export function mssqlContention(error: unknown): unknown {
  const n = errorNumber(error);
  const code = n === undefined ? undefined : CONTENTION_CODES[n];
  if (!code) return error;
  return new DbError(code, [{ path: "", message: (error as Error).message }], undefined, {
    cause: error,
  });
}

/** What {@link mapWriteError} needs to know about the written table. */
export interface TMssqlWriteErrorContext {
  /** The table's foreign keys: constraint name → its physical columns. */
  fkByName: ReadonlyMap<string, readonly string[]>;
}

/** The first `'…'` after `before` in `message`. */
function quoted(message: string, before: string, quote = "'"): string | undefined {
  const at = message.indexOf(before);
  if (at < 0) return undefined;
  const start = message.indexOf(quote, at + before.length);
  const end = start < 0 ? -1 : message.indexOf(quote, start + 1);
  return end < 0 ? undefined : message.slice(start + 1, end);
}

/** The first number of an error that T-SQL code raises (`THROW`, `RAISERROR`): SQL Server's own are below it. */
const USER_ERROR = 50000;

/** "The transaction ended in the trigger. The batch has been aborted.": a trigger's `ROLLBACK TRANSACTION`. */
const TRIGGER_ENDED_TRANSACTION = 3609;

/** "An error was raised during trigger execution. The batch has been aborted…": an error that doomed the transaction in a trigger. */
const TRIGGER_RAISED_ERROR = 3616;

/**
 * A rule of the database that refused a write, as `RULE_VIOLATION` with
 * SQL Server's text, else `undefined`:
 *
 * - a trigger's error, a user error number: `THROW`, or `RAISERROR` at
 *   severity 11 or more — its own text;
 * - 3609, a trigger's `ROLLBACK TRANSACTION`, and 3616, an error that
 *   doomed the transaction in a trigger (its CATCH's `RAISERROR`, or one
 *   it swallowed): after an error of the trigger's own, the driver
 *   reports that one (`toDriverError`);
 * - 547 of a CHECK constraint, with the constraint's name.
 *
 * A `THROW` or `ROLLBACK` in a trigger undoes the write and ends the
 * caller's transaction; a CHECK refuses its statement only. A `RAISERROR`
 * alone undoes nothing: SQL Server keeps the row and reports the error.
 */
export function mssqlRuleViolation(error: unknown): DbError | undefined {
  const n = errorNumber(error);
  if (n === undefined) return undefined;
  const message = (error as Error).message;
  if (n >= USER_ERROR || n === TRIGGER_ENDED_TRANSACTION || n === TRIGGER_RAISED_ERROR) {
    return ruleViolation(message, error);
  }
  const check = n === 547 ? quoted(message, "CHECK constraint ", '"') : undefined;
  return check === undefined ? undefined : ruleViolation(message, error, check);
}

/**
 * Rethrows a failed write's error as the `DbError` it means, else as is:
 *
 * - 2627 (PRIMARY KEY / UNIQUE constraint), 2601 (unique index) → `CONFLICT`
 *   with the constraint or index name (the table layer resolves it);
 * - a trigger's refusal (its `THROW` or `RAISERROR`, its `ROLLBACK`: 3609,
 *   an error that doomed the transaction: 3616), a CHECK (547) →
 *   `RULE_VIOLATION` ({@link mssqlRuleViolation}); in a transaction the
 *   server ended, every later statement fails with the same error, so
 *   answers the same. A trigger's `RAISERROR` without `ROLLBACK` answers
 *   `RULE_VIOLATION` too, though the row stays written (SQL Server reports
 *   the error and goes on);
 * - 547 → a child naming no parent: `FK_VIOLATION` with the constraint's
 *   columns from `ctx.fkByName`; a parent still referenced:
 *   `FK_VIOLATION` with the referencing table;
 * - 515 (NULL into NOT NULL) → `INVALID_QUERY` at the column;
 * - 8003 / 10738 (over 2,100 params / 1,000 rows), 1946 (a key over 900 /
 *   1,700 bytes) → `INVALID_QUERY`;
 * - a value the server refuses → {@link mapMssqlQueryError} (the dialect's `mapQueryError`);
 * - contention → {@link mssqlContention}.
 */
export function mapWriteError(error: unknown, ctx: TMssqlWriteErrorContext): never {
  const n = errorNumber(error);
  if (n === undefined) throw error;
  const rule = mssqlRuleViolation(error);
  if (rule) throw rule;
  const message = (error as Error).message;
  switch (n) {
    case 2627: {
      throw constraintViolation(
        "CONFLICT",
        message.includes("PRIMARY KEY constraint")
          ? { primaryKey: true }
          : { name: quoted(message, "constraint ") },
        message,
      );
    }
    case 2601: {
      throw constraintViolation("CONFLICT", { name: quoted(message, "unique index ") }, message);
    }
    case 547: {
      // "…FOREIGN KEY [SAME TABLE ]constraint "X"…": a child names no parent
      if (/FOREIGN KEY (?:SAME TABLE )?constraint "/.test(message)) {
        const name = quoted(message, "constraint ", '"');
        const columns = name === undefined ? undefined : ctx.fkByName.get(name);
        throw constraintViolation("FK_VIOLATION", { name, columns }, message);
      }
      // "…[SAME TABLE ]REFERENCE constraint "X"… table "s.t", column 'c'": a parent is referenced
      if (/REFERENCE constraint "/.test(message)) {
        const table = quoted(message, "table ", '"');
        const referencedBy = table?.slice(table.indexOf(".") + 1);
        throw constraintViolation("FK_VIOLATION", { referencedBy }, message);
      }
      throw error;
    }
    case 515: {
      throw invalidQuery(quoted(message, "into column ") ?? "", message, message);
    }
    case 8003:
    case 10738: {
      throw invalidQuery(
        "",
        "Too many values in one statement: SQL Server takes at most 2,100 parameters",
        message,
      );
    }
    case 1946: {
      throw invalidQuery("", "Value too long for a key", message);
    }
    default: {
      throw mapMssqlQueryError(error, false) ?? mssqlContention(error);
    }
  }
}

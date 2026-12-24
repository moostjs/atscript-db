import { DbError, constraintViolation } from "@atscript/db";
import type { DbErrorCode } from "@atscript/db";

import { mssqlDialect } from "./dialect";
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

function invalid(path: string, message: string, raw: string): DbError {
  return new DbError("INVALID_QUERY", [{ path, message, details: raw }]);
}

/**
 * Rethrows a failed write's error as the `DbError` it means, else as is:
 *
 * - 2627 (PRIMARY KEY / UNIQUE constraint), 2601 (unique index) → `CONFLICT`
 *   with the constraint or index name (the table layer resolves it);
 * - 547 → a child naming no parent: `FK_VIOLATION` with the constraint's
 *   columns from `ctx.fkByName`; a parent still referenced:
 *   `FK_VIOLATION` with the referencing table; a CHECK: `INVALID_QUERY`;
 * - 515 (NULL into NOT NULL) → `INVALID_QUERY` at the column;
 * - 8003 / 10738 (over 2,100 params / 1,000 rows), 1946 (a key over 900 /
 *   1,700 bytes) → `INVALID_QUERY`;
 * - a value the server refuses → `mssqlDialect.mapQueryError`;
 * - contention → {@link mssqlContention}.
 */
export function mapWriteError(error: unknown, ctx: TMssqlWriteErrorContext): never {
  const n = errorNumber(error);
  if (n === undefined) throw error;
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
      const check = quoted(message, "CHECK constraint ", '"');
      if (check !== undefined) {
        throw invalid("", `Check constraint "${check}" failed`, message);
      }
      throw error;
    }
    case 515: {
      throw invalid(quoted(message, "into column ") ?? "", message, message);
    }
    case 8003:
    case 10738: {
      throw invalid(
        "",
        "Too many values in one statement: SQL Server takes at most 2,100 parameters",
        message,
      );
    }
    case 1946: {
      throw invalid("", "Value too long for a key", message);
    }
    default: {
      throw mssqlDialect.mapQueryError!(error, false) ?? mssqlContention(error);
    }
  }
}

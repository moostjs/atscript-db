/** The error classes node-mssql throws, by their `name`. */
const MSSQL_ERROR_NAMES = new Set([
  "RequestError",
  "TransactionError",
  "ConnectionError",
  "PreparedStatementError",
  "MSSQLError",
]);

/** "Could not create constraint or index. See previous errors." — the reason is the error before it. */
const SEE_PREVIOUS_ERRORS = 1750;

/** "The transaction ended in the trigger. The batch has been aborted." (a trigger's ROLLBACK). */
const TRIGGER_ENDED_TRANSACTION = 3609;

/** "An error was raised during trigger execution. The batch has been aborted…" (a trigger's error that doomed the transaction, its CATCH's RAISERROR). */
const TRIGGER_RAISED_ERROR = 3616;

/** "ALTER TABLE ALTER COLUMN c failed because one or more objects access this column." — the errors before it (5074) name them. */
const OBJECTS_ACCESS_COLUMN = 4922;

/** What node-mssql's errors carry. */
interface TMssqlErrorLike extends Error {
  /** SQL Server's error number (a server error only). */
  number?: number;
  state?: number;
  class?: number;
  /** node-mssql's code: `EREQUEST`, `EABORT`, `ETIMEOUT`, `ESOCKET`, … */
  code?: string;
  /** The server's earlier errors of the same statement. */
  precedingErrors?: TMssqlErrorLike[];
  /** Of a `TransactionError` `EABORT`: the error that made the server end the transaction. */
  originalError?: unknown;
}

/**
 * A SQL Server driver failure in one shape: the server's error `number`,
 * `state` and `class` (absent for a client-side failure such as a timeout or
 * a lost socket), node-mssql's `code`, the message, and node-mssql's error
 * as `cause`.
 */
export class MssqlDriverError extends Error {
  name = "MssqlDriverError";
  /** SQL Server's error number (2627, 547, 1205, …). */
  readonly number?: number;
  readonly state?: number;
  readonly class?: number;
  /** node-mssql's code (`EREQUEST`, `EABORT`, `ETIMEOUT`, `ESOCKET`, …). */
  readonly code?: string;

  constructor(
    message: string,
    fields: { number?: number; state?: number; class?: number; code?: string },
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.number = fields.number;
    this.state = fields.state;
    this.class = fields.class;
    this.code = fields.code;
  }
}

/**
 * `error` as a {@link MssqlDriverError} when node-mssql threw it, else as is
 * (an already normalised error, a `DbError`, a bug).
 *
 * - "See previous errors" (1750, a failed CREATE of a constraint or index)
 *   reports the first preceding error instead: 1776, 1778, 1753, 1757, 1785…;
 *   so do "The transaction ended in the trigger" (3609, a trigger's
 *   ROLLBACK) and "An error was raised during trigger execution" (3616, a
 *   trigger's error in a transaction it doomed, its CATCH's `RAISERROR`):
 *   the trigger's own error, its `THROW` / `RAISERROR` text.
 * - "One or more objects access this column" (4922) is said after the
 *   preceding errors that name each object (5074).
 * - A transaction the server ended (`EABORT` / `ENOTBEGUN` after a deadlock
 *   or a batch-aborting error) reports the error that ended it, so a
 *   deadlock stays error 1205.
 */
export function toDriverError(error: unknown): unknown {
  if (!(error instanceof Error) || !MSSQL_ERROR_NAMES.has(error.name)) return error;
  const err = error as TMssqlErrorLike;
  let source = err;
  if ((err.code === "EABORT" || err.code === "ENOTBEGUN") && isServerError(err.originalError)) {
    source = err.originalError;
  }
  const reasonBefore = source.number === SEE_PREVIOUS_ERRORS || endedInTrigger(source.number);
  if (reasonBefore && source.precedingErrors?.[0]) {
    source = source.precedingErrors[0];
  }
  const objects = source.number === OBJECTS_ACCESS_COLUMN ? (source.precedingErrors ?? []) : [];
  return new MssqlDriverError(
    [...objects.map((e) => e.message), source.message].join(" "),
    { number: source.number, state: source.state, class: source.class, code: err.code },
    error,
  );
}

function isServerError(error: unknown): error is TMssqlErrorLike {
  return error instanceof Error && typeof (error as TMssqlErrorLike).number === "number";
}

/**
 * Whether error number `n` says a trigger ended the transaction (3609, 3616):
 * after the trigger's own error, when it raised one.
 */
export function endedInTrigger(n: number | undefined): boolean {
  return n === TRIGGER_ENDED_TRANSACTION || n === TRIGGER_RAISED_ERROR;
}

/** SQL Server's error number of `error`, when it has one. */
export function errorNumber(error: unknown): number | undefined {
  const n = error && typeof error === "object" ? (error as { number?: unknown }).number : undefined;
  return typeof n === "number" ? n : undefined;
}

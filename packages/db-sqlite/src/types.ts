/**
 * Result of a SQL statement that modifies data (INSERT, UPDATE, DELETE).
 */
export interface TSqliteRunResult {
  /** Number of rows changed by the statement. */
  changes: number;
  /** Rowid of the last inserted row (for INSERT statements). */
  lastInsertRowid: number | bigint;
}

/**
 * Per-statement options of {@link TSqliteDriver.run} / `all` / `get` (since 0.1.209).
 */
export interface TSqliteStatementOptions {
  /**
   * Return every INTEGER value of the statement as a `bigint` (and a `run`'s
   * `lastInsertRowid` too) instead of a JS number, which rounds an integer
   * beyond 2^53. The adapter sets it on the row reads and inserts of a table
   * or view that has a `long` column — the core then reads a long as its
   * text, a `number` as a number, a boolean as a boolean. REAL and TEXT values
   * are unaffected. better-sqlite3: `statement.safeIntegers(true)`;
   * node:sqlite: `statement.setReadBigInts(true)`. A driver that ignores it
   * reads a long beyond ±2^53 rounded.
   */
  bigInts?: boolean;
}

/**
 * Minimal driver interface for SQLite engines.
 *
 * Intentionally synchronous — SQLite is an embedded engine with no network I/O.
 * Both `better-sqlite3` and `node:sqlite` (DatabaseSync) are synchronous.
 * The {@link SqliteAdapter} wraps these calls in promises for the async
 * {@link BaseDbAdapter} contract.
 *
 * For async drivers (e.g., `sql.js`), create a synchronous wrapper
 * or implement a custom adapter.
 */
export interface TSqliteDriver {
  /**
   * Execute a SQL statement that doesn't return rows.
   * Used for INSERT, UPDATE, DELETE, CREATE, DROP, etc.
   */
  run(sql: string, params?: unknown[], opts?: TSqliteStatementOptions): TSqliteRunResult;

  /**
   * Execute a query and return all matching rows.
   */
  all<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    opts?: TSqliteStatementOptions,
  ): T[];

  /**
   * Execute a query and return the first matching row, or null.
   */
  get<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    opts?: TSqliteStatementOptions,
  ): T | null;

  /**
   * Execute raw SQL without returning results.
   * Used for multi-statement strings like PRAGMA or BEGIN/COMMIT.
   */
  exec(sql: string): void;

  /**
   * Close the database connection.
   */
  close(): void;

  /**
   * Registers a scalar SQL function (a user-defined function) on the
   * connection. Optional: the adapter registers `atscript_bucket` through it
   * for calendar-bucket grouping, and a driver without it advertises no
   * calendar-bucket units (`BUCKET_NOT_SUPPORTED`). The function's arity is
   * `fn.length`; `deterministic` marks it pure, which lets SQLite use it in
   * GROUP BY / indexes and fold repeated calls.
   *
   * better-sqlite3: `db.function(name, { deterministic }, fn)`;
   * node:sqlite: `DatabaseSync#function(name, { deterministic }, fn)` (Node ≥ 22.13).
   * Since 0.1.132.
   */
  registerFunction?(
    name: string,
    fn: (...args: any[]) => unknown,
    opts?: { deterministic?: boolean },
  ): void;

  /**
   * Whether a vector search extension (e.g., `sqlite-vec`) is loaded.
   * Consumers gate vec0 virtual tables and KNN queries on this flag.
   */
  readonly hasVectorExt?: boolean;
}

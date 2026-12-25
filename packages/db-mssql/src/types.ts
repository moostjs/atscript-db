import type { TDbIsolationLevel, TGenericLogger } from "@atscript/db";

/**
 * Result of a SQL Server statement that modifies data (INSERT, UPDATE,
 * DELETE).
 */
export interface TMssqlRunResult {
  /**
   * Rows the statement wrote: the row count of the last statement of the
   * batch that has one (a `SET` or `DECLARE` has none). The statements a
   * trigger runs without `SET NOCOUNT ON`, nested triggers too, report
   * their counts before the statement that fired them, so they never count.
   */
  affectedRows: number;
  /**
   * The last result set (the keys an insert read back from its table
   * variable), `[]` when none: a trigger's own result sets come before it.
   */
  rows: Record<string, unknown>[];
}

/**
 * The statement surface of {@link TMssqlDriver} and {@link TMssqlTransaction}.
 *
 * Statements take positional `?` placeholders, which the driver numbers to
 * `@p1`, `@p2`, …; every statement runs through `sp_executesql`, so a `SET`
 * inside one statement never outlives it.
 */
export interface TMssqlExecutor {
  /** Runs a statement that modifies data. */
  run(sql: string, params?: unknown[]): Promise<TMssqlRunResult>;
  /** Runs a query and returns the rows of its first result set. */
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a query and returns its first row, or `null`. */
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  /** Runs one statement without params (DDL), also through `sp_executesql`. */
  exec(sql: string): Promise<void>;
}

/**
 * A transaction on a dedicated connection. It begins at READ COMMITTED; at
 * REPEATABLE READ or SERIALIZABLE each `run` / `all` / `get` statement
 * carries its own `SET TRANSACTION ISOLATION LEVEL …;` prefix, so the
 * pooled session never leaves READ COMMITTED. Statements started together
 * run one after the other, in the order they came; none of them runs once
 * the transaction is {@link ended}. `commit()` and `rollback()` wait for the
 * one that runs.
 */
export interface TMssqlTransaction extends TMssqlExecutor {
  /** The level its statements run at. */
  readonly isolation: TDbIsolationLevel;
  /** Committing, rolling back, or ended by the server (deadlock victim, batch-aborting error). */
  readonly ended: boolean;
  commit(): Promise<void>;
  /** No-op once committed or rolled back; once the server ended it, waits for the statement that runs. */
  rollback(): Promise<void>;
}

/** Driver interface of the SQL Server adapter. Implementation: `MssqlDriver`. */
export interface TMssqlDriver extends TMssqlExecutor {
  /** Begins a transaction at `isolation` (default READ COMMITTED). */
  begin(isolation?: TDbIsolationLevel): Promise<TMssqlTransaction>;
  /** Server and session facts, read once (the first call connects). */
  serverInfo(): Promise<TMssqlServerInfo>;
  /** The facts {@link serverInfo} read, once a connection has read them; never connects. */
  knownServerInfo(): TMssqlServerInfo | undefined;
  /** Closes the pool; resolves without connecting when no statement ever ran. */
  close(): Promise<void>;
}

/** What the driver reads about the server and its sessions at the first connect. */
export interface TMssqlServerInfo {
  /** `SERVERPROPERTY('ProductMajorVersion')`: 16 = 2022, 17 = 2025. */
  majorVersion: number;
  /** `SERVERPROPERTY('EngineEdition')`: 5 = Azure SQL Database. */
  engineEdition: number;
  /** The database's compatibility level (160, 170, …). */
  compatibilityLevel: number;
  /** `READ_COMMITTED_SNAPSHOT` of the database. */
  readCommittedSnapshot: boolean;
  /** Session `XACT_ABORT`. */
  xactAbort: boolean;
  /** Session `ANSI_WARNINGS`. */
  ansiWarnings: boolean;
  /** Session `ARITHABORT`. */
  arithAbort: boolean;
  /** Session `ANSI_PADDING`. */
  ansiPadding: boolean;
  /** Session `CONCAT_NULL_YIELDS_NULL`. */
  concatNullYieldsNull: boolean;
  /** `SERVERPROPERTY('IsFullTextInstalled')`: the Full-Text Search feature is installed. */
  fullTextInstalled: boolean;
  /** The server has the `vector` type (SQL Server 2025, Azure SQL). */
  vectorType: boolean;
}

/** A node-mssql connection config object (`server`, `user`, `options`, `pool`, …). */
export type TMssqlConfig = Record<string, unknown>;

/**
 * The part of a node-mssql `ConnectionPool` the driver uses, so that a pool
 * made by the application can be passed in without node-mssql's own types.
 */
export interface TMssqlPoolLike {
  readonly connected: boolean;
  connect(): Promise<unknown>;
  /** A new `Request` on the pool. */
  request(): unknown;
  /** A new `Transaction` on the pool. */
  transaction(): unknown;
  close(): Promise<unknown>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** Options of `MssqlDriver`. */
export interface TMssqlDriverOptions {
  /** Receives a warning when the pool reports an error (default `console`). */
  logger?: Pick<TGenericLogger, "warn">;
  /** Pool sizing of a pool the driver creates (default `max: 10`, `min: 0`). */
  pool?: { max?: number; min?: number; idleTimeoutMillis?: number };
}

/**
 * Options of `MssqlAdapter`: none; the driver carries the connection
 * settings (`TMssqlDriverOptions`).
 */
export type TMssqlAdapterOptions = Record<string, never>;

import type { TDbIsolationLevel, TGenericLogger } from "@atscript/db";

import type {
  TMssqlConfig,
  TMssqlDriver,
  TMssqlDriverOptions,
  TMssqlPoolLike,
  TMssqlRunResult,
  TMssqlServerInfo,
  TMssqlTransaction,
} from "../types";
import { MssqlDriverError, toDriverError } from "./driver-error";
import { bindParams, numberPlaceholders } from "./params";
import type { TMssqlParamTarget, TMssqlTypes } from "./params";
import { isMssqlUrl, parseMssqlUrl } from "./url";
import { rowObjects } from "./values";
import type { TMssqlRecordset } from "./values";

// ── node-mssql, structurally ────────────────────────────────────────────────

/** The part of the `mssql` module the driver uses. */
interface TMssqlModule extends TMssqlTypes {
  ConnectionPool: {
    new (config: TMssqlConfig): TMssqlPoolLike;
    parseConnectionString(connectionString: string): TMssqlConfig;
  };
  ISOLATION_LEVEL: { READ_COMMITTED: number };
}

/** A node-mssql `Request`. */
interface TMssqlRequest extends TMssqlParamTarget {
  /** Rows as value arrays, the columns in order on `recordset.columns`. */
  arrayRowMode?: boolean;
  query(sql: string): Promise<{ recordset?: TMssqlRecordset; rowsAffected?: number[] }>;
}

/** A node-mssql `Transaction`. */
interface TMssqlNativeTransaction {
  begin(isolationLevel: number): Promise<unknown>;
  commit(): Promise<unknown>;
  rollback(): Promise<unknown>;
  request(): TMssqlRequest;
  /** `aborted`: the server ended the transaction (a deadlock victim, a batch-aborting error). */
  on(event: "rollback", listener: (aborted: boolean) => void): unknown;
}

/**
 * The `mssql` module, imported on first use: it is an optional peer, and
 * constructing a driver must work where it is not installed. (A variable
 * specifier: the package ships no types of its own.)
 */
async function loadMssql(): Promise<TMssqlModule> {
  const specifier = "mssql";
  const mod = (await import(specifier)) as TMssqlModule & { default?: TMssqlModule };
  return mod.default ?? mod;
}

// ── statements ──────────────────────────────────────────────────────────────

/**
 * Runs `sql` on `request` through `sp_executesql` (node-mssql's `query()`,
 * never a raw batch: a `SET` in a batch would stay on the pooled session).
 * With `params` its `?` placeholders are numbered and bound with their
 * types; without, it runs as written (DDL). The rows are read in array
 * row mode and made objects by {@link rowObjects}. `affectedRows` is the
 * last row count: a trigger's statements (nested ones too) report theirs
 * before the statement that fired them, unless it says `SET NOCOUNT ON`.
 */
async function execute(
  request: TMssqlRequest,
  types: TMssqlTypes,
  sql: string,
  params?: readonly unknown[],
): Promise<TMssqlRunResult> {
  let text = sql;
  if (params) {
    text = numberPlaceholders(sql, params);
    bindParams(request, types, params);
  }
  request.arrayRowMode = true;
  let result: Awaited<ReturnType<TMssqlRequest["query"]>>;
  try {
    result = await request.query(text);
  } catch (error) {
    throw toDriverError(error);
  }
  const affectedRows = result.rowsAffected?.at(-1) ?? 0;
  return { affectedRows, rows: result.recordset ? rowObjects(result.recordset) : [] };
}

// ── session facts ───────────────────────────────────────────────────────────

const SERVER_INFO_SQL =
  `SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT) AS "major", ` +
  `CAST(SERVERPROPERTY('EngineEdition') AS INT) AS "edition", ` +
  `(SELECT CAST(compatibility_level AS INT) FROM sys.databases WHERE database_id = DB_ID()) AS "compat", ` +
  `(SELECT is_read_committed_snapshot_on FROM sys.databases WHERE database_id = DB_ID()) AS "rcsi", ` +
  `CAST(SESSIONPROPERTY('QUOTED_IDENTIFIER') AS INT) AS "qi", ` +
  `CAST(SESSIONPROPERTY('ANSI_NULLS') AS INT) AS "an", ` +
  `CAST(SESSIONPROPERTY('ANSI_WARNINGS') AS INT) AS "aw", ` +
  `CAST(SESSIONPROPERTY('ARITHABORT') AS INT) AS "ab", ` +
  `CAST(SESSIONPROPERTY('ANSI_PADDING') AS INT) AS "ap", ` +
  `CAST(SESSIONPROPERTY('CONCAT_NULL_YIELDS_NULL') AS INT) AS "cn", ` +
  `CAST(@@OPTIONS & 16384 AS INT) AS "xa", ` +
  `CAST(SERVERPROPERTY('IsFullTextInstalled') AS INT) AS "fts", ` +
  // (`TYPE_ID('vector')` is NULL on 2025; `sys.types` has it by name)
  `(SELECT COUNT(*) FROM sys.types WHERE name = N'vector' AND is_user_defined = 0) AS "vec"`;

const isOn = (value: unknown): boolean => value === true || Number(value) === 1;

/**
 * The server and session facts of a connection of `pool`.
 *
 * @throws when `QUOTED_IDENTIFIER` or `ANSI_NULLS` is OFF: the adapter's
 *   `"…"` identifiers would read as strings, and filtered indexes refuse it
 */
async function readServerInfo(pool: TMssqlPoolLike, types: TMssqlTypes): Promise<TMssqlServerInfo> {
  const { rows } = await execute(pool.request() as TMssqlRequest, types, SERVER_INFO_SQL);
  const row = rows[0] ?? {};
  for (const [key, option] of [
    ["qi", "QUOTED_IDENTIFIER"],
    ["an", "ANSI_NULLS"],
  ] as const) {
    if (!isOn(row[key])) {
      throw new Error(
        `SQL Server sessions run with ${option} OFF; the adapter needs it ON (its "…" identifiers would read as strings). Set it ON for the login or the database.`,
      );
    }
  }
  return {
    majorVersion: Number(row.major),
    engineEdition: Number(row.edition),
    compatibilityLevel: Number(row.compat),
    readCommittedSnapshot: isOn(row.rcsi),
    xactAbort: Number(row.xa) !== 0,
    ansiWarnings: isOn(row.aw),
    arithAbort: isOn(row.ab),
    ansiPadding: isOn(row.ap),
    concatNullYieldsNull: isOn(row.cn),
    fullTextInstalled: isOn(row.fts),
    vectorType: Number(row.vec) > 0,
  };
}

// ── pool config ─────────────────────────────────────────────────────────────

/**
 * A created pool's config: the given one over the driver's defaults — no
 * client-side request timeout (as the other adapters), a socket check
 * instead of a `SELECT 1` per acquire, XACT_ABORT OFF, UTC dates.
 */
function poolConfig(given: TMssqlConfig, pool: TMssqlDriverOptions["pool"]): TMssqlConfig {
  return {
    requestTimeout: 0,
    validateConnection: "socket",
    ...given,
    pool: { max: 10, min: 0, ...(given.pool as object | undefined), ...pool },
    options: {
      enableArithAbort: true,
      abortTransactionOnError: false,
      useUTC: true,
      ...(given.options as object | undefined),
    },
  };
}

/** The node-mssql config of a URL, an ADO connection string or a config object (as is). */
function configOf(input: string | TMssqlConfig, mssql: TMssqlModule): TMssqlConfig {
  if (typeof input !== "string") return input;
  if (isMssqlUrl(input)) return parseMssqlUrl(input);
  try {
    return mssql.ConnectionPool.parseConnectionString(input);
  } catch {
    // its error may quote the string, password included
    throw new Error("The SQL Server connection string is malformed");
  }
}

function isPoolLike(value: unknown): value is TMssqlPoolLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TMssqlPoolLike).request === "function" &&
    typeof (value as TMssqlPoolLike).connect === "function"
  );
}

// ── driver ──────────────────────────────────────────────────────────────────

/** What the first statement sets up. */
interface TReady {
  mssql: TMssqlModule;
  pool: TMssqlPoolLike;
  info: TMssqlServerInfo;
}

/**
 * {@link TMssqlDriver} backed by node-mssql (`mssql`, on tedious).
 *
 * Accepts a connection URL (`mssql://user:password@host:1433/db?encrypt=true`,
 * see `parseMssqlUrl`), an ADO connection string
 * (`Server=…;Database=…;User Id=…;Password=…`), a node-mssql config object,
 * or a `ConnectionPool` the application created.
 *
 * ```typescript
 * import { MssqlDriver } from '@atscript/db-mssql'
 *
 * const driver = new MssqlDriver('mssql://app:secret@localhost:1433/shop')
 * ```
 *
 * Nothing happens on construction: `mssql` is imported, the pool created and
 * connected on the first statement, and `close()` before that opens nothing.
 * The first connect also reads the server's facts ({@link serverInfo}). A
 * failed connect is retried by the next statement.
 *
 * Every statement runs through `sp_executesql`, with `?` placeholders
 * numbered `@p1…` and every parameter bound with an explicit type. A BIGINT
 * reads as a number while it is a safe integer, as text beyond. A column
 * name a result repeats has one value, as on pg and mysql2.
 *
 * Requires `mssql` to be installed:
 * ```bash
 * pnpm add mssql
 * ```
 */
export class MssqlDriver implements TMssqlDriver {
  private readonly _input: string | TMssqlConfig | TMssqlPoolLike;
  private readonly _logger: Pick<TGenericLogger, "warn">;
  private readonly _poolOptions: TMssqlDriverOptions["pool"];
  /** The pool: the one passed in, or the one created on the first statement. */
  private _pool?: TMssqlPoolLike;
  private _watched = false;
  private _ready?: Promise<TReady>;
  /** The server facts, once a connection has read them. */
  private _info?: TMssqlServerInfo;
  private _closing?: Promise<void>;

  constructor(
    poolOrConfig: string | TMssqlConfig | TMssqlPoolLike,
    options: TMssqlDriverOptions = {},
  ) {
    this._input = poolOrConfig;
    this._logger = options.logger ?? console;
    this._poolOptions = options.pool;
    if (isPoolLike(poolOrConfig)) this._pool = poolOrConfig;
  }

  private _connect(): Promise<TReady> {
    if (this._closing) return Promise.reject(new Error("The SQL Server driver is closed"));
    return (this._ready ??= this._open().catch((error: unknown) => {
      this._ready = undefined;
      throw toDriverError(error);
    }));
  }

  private async _open(): Promise<TReady> {
    const mssql = await loadMssql();
    const pool = (this._pool ??= new mssql.ConnectionPool(
      poolConfig(configOf(this._input as string | TMssqlConfig, mssql), this._poolOptions),
    ));
    if (!this._watched) {
      // an `error` event without a listener would crash the process
      pool.on("error", (error) =>
        this._logger.warn(`[atscript/db-mssql] pool error: ${error.message}`),
      );
      this._watched = true;
    }
    if (!pool.connected) await pool.connect();
    this._info = await readServerInfo(pool, mssql);
    return { mssql, pool, info: this._info };
  }

  async run(sql: string, params: unknown[] = []): Promise<TMssqlRunResult> {
    const { pool, mssql } = await this._connect();
    return execute(pool.request() as TMssqlRequest, mssql, sql, params);
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    return (await this.run(sql, params)).rows as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    return ((await this.run(sql, params)).rows[0] ?? null) as T | null;
  }

  async exec(sql: string): Promise<void> {
    const { pool, mssql } = await this._connect();
    await execute(pool.request() as TMssqlRequest, mssql, sql);
  }

  async begin(isolation: TDbIsolationLevel = "read committed"): Promise<TMssqlTransaction> {
    const { pool, mssql } = await this._connect();
    const tx = pool.transaction() as TMssqlNativeTransaction;
    try {
      // Always READ COMMITTED: tedious sends the level with BEGIN, which also
      // resets whatever level the pooled session was left at
      await tx.begin(mssql.ISOLATION_LEVEL.READ_COMMITTED);
    } catch (error) {
      throw toDriverError(error);
    }
    return new MssqlTransaction(tx, mssql, isolation);
  }

  async serverInfo(): Promise<TMssqlServerInfo> {
    return (await this._connect()).info;
  }

  knownServerInfo(): TMssqlServerInfo | undefined {
    return this._info;
  }

  /** Idempotent: every call returns the first call's promise. A pool passed in is closed too. */
  close(): Promise<void> {
    return (this._closing ??= this._close());
  }

  private async _close(): Promise<void> {
    // node-mssql refuses to close a pool while it connects
    await this._ready?.catch(() => undefined);
    await this._pool?.close();
  }
}

// ── transaction ─────────────────────────────────────────────────────────────

/**
 * The per-statement prefix of each level. Inside `sp_executesql` the level
 * holds for that statement only (its locks to the end of the transaction),
 * so the session is back at READ COMMITTED after every statement — nothing
 * to reset after COMMIT, ROLLBACK or a server abort.
 */
const ISOLATION_PREFIX: Record<TDbIsolationLevel, string> = {
  "read committed": "",
  "repeatable read": "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; ",
  serializable: "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; ",
};

/**
 * A node-mssql transaction as a {@link TMssqlTransaction}: `run` / `all` /
 * `get` carry the isolation prefix of its level (`exec` does not: a
 * `CREATE VIEW` must open its batch).
 *
 * Its connection runs one request at a time (node-mssql refuses a second
 * one, and a COMMIT or ROLLBACK, while one runs), so its statements queue,
 * in the order they come, and no queued one runs once the transaction is
 * over: after the server ended it, each throws the error that ended it (a
 * deadlock stays error 1205), as `commit()` does, and `rollback()` does
 * nothing; once `rollback()` is called, each throws "The transaction has
 * already ended". `commit()` and `rollback()` wait for the statement that
 * runs.
 */
class MssqlTransaction implements TMssqlTransaction {
  /** The server ended the transaction (a deadlock victim, a batch-aborting error). */
  private _aborted = false;
  /** `commit()` or `rollback()` was called. */
  private _closed = false;
  /** The error of the statement during which the server ended the transaction. */
  private _abortReason?: unknown;
  /** The last statement queued (settled: never rejects). */
  private _queue: Promise<unknown> = Promise.resolve();
  private readonly _prefix: string;

  constructor(
    private readonly _tx: TMssqlNativeTransaction,
    private readonly _types: TMssqlTypes,
    readonly isolation: TDbIsolationLevel,
  ) {
    this._prefix = ISOLATION_PREFIX[isolation];
    _tx.on("rollback", (aborted) => {
      if (aborted) this._aborted = true;
    });
  }

  get ended(): boolean {
    return this._aborted || this._closed;
  }

  /** Runs `sql` after the statements queued before it, unless the transaction is over by then. */
  private _execute(sql: string, params?: readonly unknown[]): Promise<TMssqlRunResult> {
    const next = this._queue.then(async () => {
      if (this.ended) throw this._endedError();
      try {
        return await execute(this._tx.request(), this._types, sql, params);
      } catch (error) {
        if (this._aborted) this._abortReason ??= error;
        throw error;
      }
    });
    this._queue = next.catch(() => undefined);
    return next;
  }

  private _endedError(): unknown {
    return (
      this._abortReason ??
      new MssqlDriverError("The transaction has already ended", { code: "ENOTBEGUN" })
    );
  }

  run(sql: string, params: unknown[] = []): Promise<TMssqlRunResult> {
    return this._execute(this._prefix + sql, params);
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    return (await this.run(sql, params)).rows as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    return ((await this.run(sql, params)).rows[0] ?? null) as T | null;
  }

  async exec(sql: string): Promise<void> {
    await this._execute(sql);
  }

  async commit(): Promise<void> {
    await this._queue;
    if (this.ended) throw this._endedError();
    // ended whatever happens: node-mssql discards the connection of a failed COMMIT
    this._closed = true;
    try {
      await this._tx.commit();
    } catch (error) {
      throw toDriverError(error);
    }
  }

  async rollback(): Promise<void> {
    if (this._closed) return;
    // what is still queued does not run
    this._closed = true;
    await this._queue;
    // (the server may have ended it meanwhile)
    if (this._aborted) return;
    try {
      await this._tx.rollback();
    } catch (error) {
      throw toDriverError(error);
    }
  }
}

/** A savepoint name: what `SAVE TRANSACTION` takes unquoted (at most 32 characters). */
const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

/**
 * Runs `fn` after `SAVE TRANSACTION <name>` in `tx`; when it fails, rolls
 * back to the savepoint (unless the server has ended the transaction) and
 * rethrows. SQL Server has no RELEASE: a savepoint lives until the
 * transaction ends.
 */
export async function withSavepoint<R>(
  tx: TMssqlTransaction,
  name: string,
  fn: () => Promise<R>,
): Promise<R> {
  if (!SAVEPOINT_NAME.test(name)) {
    throw new Error(`Invalid savepoint name "${name}"`);
  }
  await tx.exec(`SAVE TRANSACTION ${name}`);
  try {
    return await fn();
  } catch (error) {
    if (!tx.ended) await tx.exec(`ROLLBACK TRANSACTION ${name}`);
    throw error;
  }
}

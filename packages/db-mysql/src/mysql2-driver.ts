import type { TMysqlConnection, TMysqlDriver, TMysqlRunResult } from "./types";
import { utcDatetimeToEpochMs } from "./mysql-adapter";

const NO_PARAMS: unknown[] = [];

/**
 * mysql2 rejects `undefined` in bind arrays — coerce to `null`. Copies only
 * when there is one (an array hole counts): the common case binds `params`
 * as is (mysql2 never mutates the bind array).
 */
export function sanitizeParams(params?: unknown[]): unknown[] {
  if (!params) {
    return NO_PARAMS;
  }
  return params.includes(undefined)
    ? Array.from(params, (v) => (v === undefined ? null : v))
    : params;
}

/**
 * Custom type-casting for mysql2 result columns to maintain cross-adapter consistency.
 *
 * - TIMESTAMP/DATETIME → epoch milliseconds (number) instead of Date objects
 * - DECIMAL/NEWDECIMAL → its exact text (never a JS number, which rounds
 *   past 15 significant digits), whatever a pool's
 *   `decimalNumbers`: a `decimal` field reads it as it is (`"12.50"` of a
 *   `DECIMAL(10,2)`), a `number` field stored as DECIMAL — and every
 *   aggregate alias / view column holding numbers — is converted by the
 *   adapter
 * - BIGINT keeps mysql2's `supportBigNumbers` reading: a JS number when it
 *   is exact, its text beyond 2^53 — counts and ids stay numbers, a `long`
 *   is exact
 * - JSON → its text, as MariaDB's `LONGTEXT` JSON and SQLite
 *   return it: the relational mapper parses JSON text, so a JSON string value
 *   is not mistaken for JSON text. Done here as well as with `jsonStrings`:
 *   mysql2 caches compiled row parsers per process without keying them by
 *   `jsonStrings`, so another pool's parser could otherwise be reused.
 */
function atscriptTypeCast(field: any, next: () => any): any {
  if (field.type === "JSON") {
    // UTF-8 bytes: a table column reports charset 63, a view / expression
    // column the connection's (utf8mb4 by default; a non-UTF-8 pool `charset`
    // has the server transcode it, still decoded as UTF-8 — as mysql2's own
    // JSON path does). Bytes, not `string()`: it warns
    // "interpreted as BINARY" whenever the encoding asked for equals the
    // reported one, which the typeCast field does not expose.
    const bytes: Buffer | null = field.buffer();
    return bytes === null ? null : bytes.toString("utf8");
  }
  if (field.type === "TIMESTAMP" || field.type === "DATETIME") {
    const str = field.string();
    if (str === null) {
      return null;
    }
    return utcDatetimeToEpochMs(str);
  }
  if (field.type === "NEWDECIMAL" || field.type === "DECIMAL") {
    return field.string();
  }
  return next();
}

/**
 * The options of every query the driver runs: mysql2 takes
 * `typeCast` and `supportBigNumbers` per query over the pool's own, so a
 * pre-created pool reads rows as a pool the driver creates does — a DECIMAL
 * as its exact text, a BIGINT beyond 2^53 as its text (a `long` never
 * rounded), a TIMESTAMP as epoch ms, JSON as text.
 */
function queryOf(sql: string, params?: unknown[]): import("mysql2").QueryOptions {
  return {
    sql,
    values: sanitizeParams(params),
    supportBigNumbers: true,
    typeCast: atscriptTypeCast,
  };
}

/** Options of {@link Mysql2Driver}. */
export interface TMysql2DriverOptions {
  /**
   * Add `STRICT_TRANS_TABLES` to the session `sql_mode` of every new pool
   * connection (default `true`). The server's own modes are
   * kept — the mode is appended, never replaced. A non-strict server (Amazon
   * RDS defaults to `NO_ENGINE_SUBSTITUTION`) otherwise coerces a `NOT NULL`,
   * out-of-range or too-long value instead of failing the write. Pass `false`
   * to keep the server's `sql_mode` untouched.
   */
  strictMode?: boolean;
  /**
   * Set the session `time_zone` of every pool connection to UTC (default
   * `false`: the server's). The adapter writes and reads UTC text, so under
   * another zone a time the SERVER fills in (`@db.default.now`,
   * `@db.mysql.onUpdate`) reads back shifted by the zone's offset, and a time
   * in the hour that a clock change skips is refused. The adapter warns once
   * about such a session. `TIMESTAMP` values the app wrote under another zone
   * read shifted once this is on: convert them first (docs, "Session time zone").
   */
  utcSession?: boolean;
}

/** Appends `STRICT_TRANS_TABLES` to the session `sql_mode` unless a strict mode is already set. */
export const ENSURE_STRICT_SQL =
  "SET SESSION sql_mode = IF(FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode), @@SESSION.sql_mode, CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES'))";

/** Puts the session in the zone whose text the adapter writes and reads. */
export const UTC_SESSION_SQL = "SET SESSION time_zone = '+00:00'";

/**
 * Runs `statements` once on every connection of the pool: on
 * `connection` for the ones the pool opens, and on `acquire` for a connection
 * opened before the driver was constructed (a pre-used pool). The statement is
 * queued on the connection before the pool hands it out, so it precedes every
 * query; a failure leaves the server's setting in place.
 */
function initSessions(pool: import("mysql2/promise").Pool, statements: readonly string[]): void {
  if (statements.length === 0) return;
  // the promise pool forwards `on` to the callback pool: the listener gets the raw connection
  type TRawConn = { query(sql: string, cb: () => void): unknown };
  const raw = pool as unknown as {
    on(event: "connection" | "acquire", listener: (conn: TRawConn) => void): void;
  };
  const seen = new WeakSet<TRawConn>();
  const init = (conn: TRawConn): void => {
    if (seen.has(conn)) return;
    seen.add(conn);
    for (const sql of statements) conn.query(sql, () => {});
  };
  raw.on("connection", init);
  raw.on("acquire", init);
}

/**
 * {@link TMysqlDriver} implementation backed by `mysql2/promise`.
 *
 * Accepts a connection URI string, a `PoolOptions` object, or a pre-created
 * `Pool` instance from `mysql2/promise`.
 *
 * ```typescript
 * import { Mysql2Driver } from '@atscript/db-mysql'
 *
 * // Connection URI
 * const driver = new Mysql2Driver('mysql://root:pass@localhost:3306/mydb')
 *
 * // Pool options
 * const driver = new Mysql2Driver({
 *   host: 'localhost',
 *   user: 'root',
 *   database: 'mydb',
 *   waitForConnections: true,
 *   connectionLimit: 10,
 * })
 *
 * // Pre-created pool
 * import mysql from 'mysql2/promise'
 * const pool = mysql.createPool({ host: 'localhost', database: 'mydb' })
 * const driver = new Mysql2Driver(pool)
 * ```
 *
 * Every new pool connection gets `STRICT_TRANS_TABLES` appended to its session
 * `sql_mode`; pass `{ strictMode: false }` as the second
 * argument to opt out. `{ utcSession: true }` also sets its time zone to UTC.
 * A pre-created `Pool` is covered too: connections it
 * opened earlier get the statements when they are first acquired through it.
 *
 * A pre-created `Pool` reads rows the driver's way too (the `typeCast` and
 * `supportBigNumbers` go with every query); keep its
 * `bigNumberStrings` off, so counts and ids read as numbers.
 *
 * Requires `mysql2` to be installed:
 * ```bash
 * pnpm add mysql2
 * ```
 */
export class Mysql2Driver implements TMysqlDriver {
  private pool: import("mysql2/promise").Pool | undefined;
  private poolInit: Promise<import("mysql2/promise").Pool> | undefined;

  constructor(
    poolOrConfig: string | import("mysql2/promise").Pool | import("mysql2/promise").PoolOptions,
    options: TMysql2DriverOptions = {},
  ) {
    const statements = [
      ...(options.strictMode === false ? [] : [ENSURE_STRICT_SQL]),
      ...(options.utcSession ? [UTC_SESSION_SQL] : []),
    ];
    if (typeof poolOrConfig === "object" && "execute" in poolOrConfig) {
      // Pre-created pool instance
      this.pool = poolOrConfig as import("mysql2/promise").Pool;
      initSessions(this.pool, statements);
    } else {
      // Dynamic import to keep mysql2 optional and support both CJS and ESM
      this.poolInit = import("mysql2/promise").then((mysql) => {
        if (typeof poolOrConfig === "string") {
          this.pool = mysql.createPool({
            uri: poolOrConfig,
            timezone: "+00:00",
            supportBigNumbers: true,
            bigNumberStrings: false,
            jsonStrings: true,
            typeCast: atscriptTypeCast,
          });
        } else {
          this.pool = mysql.createPool({
            ...poolOrConfig,
            timezone: "+00:00",
            supportBigNumbers: true,
            bigNumberStrings: false,
            jsonStrings: true,
            typeCast: atscriptTypeCast,
          });
        }
        initSessions(this.pool, statements);
        return this.pool;
      });
    }
  }

  private getPool(): import("mysql2/promise").Pool | Promise<import("mysql2/promise").Pool> {
    return this.pool || this.poolInit!;
  }

  async run(sql: string, params?: unknown[]): Promise<TMysqlRunResult> {
    const pool = await this.getPool();
    const [result] = await pool.query(queryOf(sql, params));
    const header = result as import("mysql2").ResultSetHeader;
    return {
      affectedRows: header.affectedRows ?? 0,
      insertId: header.insertId ?? 0,
      changedRows: header.changedRows ?? 0,
    };
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const pool = await this.getPool();
    const [rows] = await pool.query(queryOf(sql, params));
    return rows as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const pool = await this.getPool();
    const [rows] = await pool.query(queryOf(sql, params));
    return (rows as T[])[0] ?? null;
  }

  async exec(sql: string): Promise<void> {
    const pool = await this.getPool();
    await pool.query(sql);
  }

  async getConnection(): Promise<TMysqlConnection> {
    const pool = await this.getPool();
    const conn = await pool.getConnection();
    return {
      async run(sql: string, params?: unknown[]): Promise<TMysqlRunResult> {
        const [result] = await conn.query(queryOf(sql, params));
        const header = result as import("mysql2").ResultSetHeader;
        return {
          affectedRows: header.affectedRows ?? 0,
          insertId: header.insertId ?? 0,
          changedRows: header.changedRows ?? 0,
        };
      },
      async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
        const [rows] = await conn.query(queryOf(sql, params));
        return rows as T[];
      },
      async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
        const [rows] = await conn.query(queryOf(sql, params));
        return (rows as T[])[0] ?? null;
      },
      async exec(sql: string): Promise<void> {
        await conn.query(sql);
      },
      release() {
        conn.release();
      },
      destroy() {
        conn.destroy();
      },
    };
  }

  private _closing?: Promise<void>;

  /** Idempotent: every call returns the first call's promise. */
  close(): Promise<void> {
    // The pool is created with the driver (eagerly), so closing never builds one.
    return (this._closing ??= Promise.resolve(this.getPool()).then((pool) => pool.end()));
  }
}

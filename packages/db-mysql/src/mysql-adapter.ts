import type { TAtscriptAnnotatedType, TMetadataMap } from "@atscript/typescript/utils";
import {
  ALL_AGGREGATE_FNS,
  ALL_VIEW_CAPABILITIES,
  ALL_BUCKET_UNITS,
  ALL_ISOLATION_LEVELS,
  BaseDbAdapter,
  DbError,
  constraintViolation,
  ruleViolation,
  isConflict,
  NoopLogger,
  uniqueKeyTuple,
  bucketTimeZoneUnavailable,
  containsRelationFilter,
  forEachResolvedRelation,
  vectorIndexNotFound,
  fkKey,
  describeFulltext,
  defaultFulltextIndex,
  resolveFulltextIndex,
  searchIndexNotFound,
  searchTermFlat,
  searchTermGroups,
  searchTermPhrase,
  splitFulltextFields,
  numericToNumber,
} from "@atscript/db";
import type {
  AtscriptDbView,
  TExactKind,
  DbErrorCode,
  DbSpace,
  TDbDeleteResult,
  TDbIndex,
  TIndexChange,
  TForeignKeyChange,
  TDbInsertManyResult,
  TDbInsertIgnoreSlot,
  TDbInsertIgnoreOptions,
  TDbInsertResult,
  TDbUpdateResult,
  TDbReplaceOptions,
  TDbUpdateOptions,
  TDbDeleteManyOptions,
  TExistingColumn,
  TExistingTableOption,
  TColumnDiff,
  TJsonCopyTarget,
  TTableOptionDiff,
  TSyncColumnResult,
  TDbFieldMeta,
  TDbDefaultFn,
  TDbObjectKind,
  TEnsureTableOptions,
  TPrimaryKeyChange,
  TReferencingForeignKey,
  TValueFormatterPair,
  TFieldOps,
  TDbIsolationLevel,
  TTransactionOptions,
} from "@atscript/db";
import type {
  AggregateFn,
  BucketUnit,
  DbQuery,
  TReadColumnsKind,
  FilterExpr,
  TSearchIndexInfo,
  TViewCapability,
} from "@atscript/db";
import { resolveAggregateSearch } from "@atscript/db/agg";
import {
  buildGeoSearchCount,
  buildJsonColumnCopy,
  buildJsonifyText,
  buildPartitionedSelect,
  stripPartitionRowNumber,
  buildGeoSearchSelect,
  addVectorScore,
  buildVectorSearchCount,
  buildVectorSearchSelect,
  vectorDistanceSource,
  vectorMaxDistance,
  type TGeoSearchControls,
  type TSqlFragment,
  type TVectorMetric,
  fillReplacePayload,
  geoWindowFromControls,
  chunkInsertRows,
  normalizeGeoPointValue,
  renameGeoDistance,
  replaceColumnsFor,
  foreignKeySql,
  SEARCH_SOURCE_ALIAS,
  mapQueryErrors,
  EMPTY_OR,
  orFragment,
  integerSearchArms,
  searchRankOrder,
  fromSourceHint,
  fromSourceSql,
  viewReadSource,
  type TSqlFromSource,
  buildKeyViolationCount,
  InsertSqlCache,
  longParam,
  unquoteSqlStringLiteral,
  viewNumberReadsText,
} from "@atscript/db-sql-tools";

import { buildWhere } from "./filter-builder";
import {
  buildColumnDefinition,
  buildCreateTable,
  buildCreateView,
  buildDelete,
  writeLimitClause,
  buildSelect,
  buildUpdate,
  buildAggregateSelect,
  buildAggregateCount,
  emptyValueLiteral,
  geoPointToMysqlInternal,
  EPOCH_MS_NOW_PRINTED,
  isMysqlTimestampColumn,
  mysqlTemporalFsp,
  mysqlBytesPerChar,
  mysqlCharLength,
  mysqlDecimalParam,
  mysqlDefaultLiteral,
  mysqlValueLiteral,
  mysqlGeoDistanceExpr,
  mysqlGeoValueToPoint,
  mysqlIndexPrefix,
  GEOMETRY_RE,
  mysqlTypeDefault,
  mysqlTypeFromField,
  mysqlTypeSql,
  needsExpressionDefault,
  qi,
  quoteTableName,
  mysqlDialect,
  mysqlDefaultCollation,
  mysqlColumnCharset,
  mysqlColumnCharsetClauses,
  type TMysqlCharset,
  type TMysqlColumnContext,
  type TMysqlTableOptions,
} from "./sql-builder";
import { mysqlName } from "./annotation-values";
import { INNODB_WORD_CLASS } from "./innodb-word-chars";
import type { TMysqlAdapterOptions, TMysqlConnection, TMysqlDriver } from "./types";

/** A column's own `@db.mysql.charset`, `@db.mysql.collate` and `@db.column.collate` (lowercased, `""` when absent). */
function declaredCharsetCollation(field: TDbFieldMeta): string[] {
  return [
    field.type?.metadata?.get("db.mysql.charset"),
    field.type?.metadata?.get("db.mysql.collate"),
    field.collate,
  ].map((v) => (typeof v === "string" ? v.toLowerCase() : ""));
}

/**
 * Parses a MySQL UTC datetime string (`'YYYY-MM-DD HH:MM:SS[.ffffff]'`) to
 * epoch ms — fractional seconds included (truncated to milliseconds).
 * Returns the original value if
 * parsing fails.
 */
export function utcDatetimeToEpochMs(value: unknown): unknown {
  if (typeof value === "number") {
    return value;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "string") {
    const ms = Date.UTC(
      +value.slice(0, 4),
      +value.slice(5, 7) - 1,
      +value.slice(8, 10),
      +value.slice(11, 13),
      +value.slice(14, 16),
      +value.slice(17, 19),
      value.charCodeAt(19) === 46 /* . */ ? +value.slice(20, 23).padEnd(3, "0") : 0,
    );
    return Number.isNaN(ms) ? value : ms;
  }
  return value;
}

/**
 * Formats epoch ms as `'YYYY-MM-DD HH:MM:SS'` in UTC for MySQL TIMESTAMP /
 * DATETIME columns — with `.f…` milliseconds (cut to `fsp` digits) for a
 * column of fractional precision `fsp` > 0. A whole-second column gets no
 * fraction (truncated, never rounded up by the server).
 */
export function epochMsToUtcDatetime(ms: number, fsp = 0): string {
  const d = new Date(ms);
  // MariaDB compares with a text that is no date without an error, and the rows are wrong
  if (!(d.getUTCFullYear() <= 9999)) {
    throw new DbError("INVALID_QUERY", [
      { path: "", message: `Invalid date or time: ${ms} is after the year 9999` },
    ]);
  }
  const text = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
  return fsp > 0
    ? `${text}.${String(d.getUTCMilliseconds()).padStart(3, "0").slice(0, Math.min(fsp, 3))}`
    : text;
}

// ── Calendar-bucket time zone probe ──────────────────────────────────────────

/**
 * One statement answers both questions `CONVERT_TZ` never raises an error
 * for: `missing` — the named zone (bound as `?`) converts to NULL, i.e. the
 * time zone tables are not loaded or lack it; `shift` — a fixed `+01:00`
 * conversion after 2038 is not applied (0 instead of 60 minutes), i.e. the
 * server's `CONVERT_TZ` range ends in 2038 (before 8.0.28, or 32-bit). Not asked on
 * MariaDB, where the bucket's SQL does without that range.
 *
 * The range half deliberately uses a fixed offset, not the named zone: MySQL
 * tz tables hold no transitions after 2037, so a zone such as `Europe/London`
 * legitimately converts to +00:00 in June 2040 on a current server — an
 * "unchanged" named-zone result is not evidence of a limited range.
 */
const TZ_PROBE_SQL =
  "SELECT CONVERT_TZ('2040-06-01 12:00:00', '+00:00', ?) IS NULL AS missing, " +
  "/*!80003 TIMESTAMPDIFF(MINUTE, '2040-06-01 12:00:00', CONVERT_TZ('2040-06-01 12:00:00', '+00:00', '+01:00')) */ " +
  "/*M! 60 */ AS shift";

const isZero = (v: unknown) => v === 0 || v === "0" || v === 0n;

/** A `number` column type MySQL returns as text (mysql2 reads DECIMAL exactly). */
const DECIMAL_SQL_TYPE = /^\s*(?:decimal|numeric|dec|fixed)\b/i;

/** No row: {@link MysqlAdapter._generatedIdOf} resolves an id the database generated. */
const NO_ROW: Record<string, unknown> = Object.freeze({});

/**
 * A driver's `insertId` as a bigint; `0n` for none. mysql2 (`supportBigNumbers`)
 * gives a number only when it is exact, else its text.
 */
function insertIdOf(insertId: unknown): bigint {
  return (typeof insertId === "number" && Number.isInteger(insertId)) ||
    (typeof insertId === "string" && /^\d+$/.test(insertId))
    ? BigInt(insertId)
    : 0n;
}

/** A live numeric column type (`INFORMATION_SCHEMA.COLUMNS.COLUMN_TYPE`). */
const NUMERIC_SQL_TYPE =
  /^(double|float|real|decimal|numeric|bigint|int|integer|mediumint|smallint|tinyint)\b/i;

/** A live text column type — e.g. the column atscript-db <= 0.1.154 created for a `T | null` union. */
const TEXT_SQL_TYPE = /^(tinytext|text|mediumtext|longtext|varchar|char)\b/i;

/**
 * Whether the type change of `field` from the live `existingType` converts
 * epoch ms to a native TIMESTAMP / DATETIME (through a temp column, see
 * `_migrateEpochColumnToTemporal`); `fromText`: the live column is text.
 */
function epochSource(field: TDbFieldMeta, existingType: string): { fromText: boolean } | undefined {
  if (!isMysqlTimestampColumn(field)) return undefined;
  const fromText = TEXT_SQL_TYPE.test(existingType);
  return fromText || NUMERIC_SQL_TYPE.test(existingType) ? { fromText } : undefined;
}

/** Drivers whose session was already checked (see `_warnSessionSettings`). */
const sessionChecked = new WeakSet<TMysqlDriver>();

/**
 * Zones `CONVERT_TZ` is known to handle, per driver (adapters are per table
 * and share a driver). Positives only: a failed zone is probed again, so
 * loading the time zone tables fixes a running server without a restart.
 */
const convertibleZones = new WeakMap<TMysqlDriver, Set<string>>();

/**
 * The session's `@@auto_increment_increment`, read lazily (only when a
 * multi-row statement of generated ids needs it) and at most once per call —
 * it is per connection / session, and a transaction keeps one connection.
 */
type TIncrementStep = () => Promise<number>;

/**
 * Whether the session `sql_mode` has `NO_AUTO_VALUE_ON_ZERO` (an explicit 0 PK
 * is then a value, not a request for a generated id), read lazily — only when a
 * row carries a 0 / "0" PK — and at most once per call, on the call's connection.
 */
type TZeroIsExplicit = () => Promise<boolean>;

/** The statement surface the adapter runs CRUD through (pool or a dedicated connection). */
type TMysqlExecutor = Pick<TMysqlDriver, "run" | "all" | "get" | "exec">;

/** Connections whose COMMIT failed: the transaction is over, no ROLLBACK may follow. */
const endedTx = new WeakSet<object>();

/** After these the server has undone the whole transaction; what follows would run on its own. */
const WHOLE_TX_CODES: ReadonlySet<unknown> = new Set<DbErrorCode>([
  "DEADLOCK",
  "SERIALIZATION_FAILURE",
]);

/**
 * ER_LOCK_DEADLOCK rolled the whole transaction back; ER_LOCK_WAIT_TIMEOUT /
 * ER_LOCK_NOWAIT (3572, a `NOWAIT` locking read) failed the statement. ER_CHECKREAD (1020):
 * MariaDB with `innodb_snapshot_isolation` rolled the transaction back over a row that
 * another one changed after its snapshot.
 */
const MYSQL_CONTENTION_CODES: Record<number, DbErrorCode | undefined> = {
  1213: "DEADLOCK",
  1205: "LOCK_TIMEOUT",
  3572: "LOCK_TIMEOUT",
  1020: "SERIALIZATION_FAILURE",
};

/**
 * `error` as the retryable `DbError` of its contention errno (deadlock,
 * lock wait timeout, `NOWAIT` lock refusal), else `error` as is (a `DbError`
 * too, so mapping twice is harmless); the driver error is kept as `cause`.
 * Applied to every statement and to COMMIT — and to the
 * schema steps that run on a connection of their own or unwrapped
 * (`_withStrictSession`, `dropTableByName`).
 */
function mapContention(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;
  const err = error as { errno?: unknown; message: string; sqlMessage?: string };
  const code = typeof err.errno === "number" ? MYSQL_CONTENTION_CODES[err.errno] : undefined;
  if (!code) return error;
  return new DbError(code, [{ path: "", message: err.sqlMessage ?? err.message }], undefined, {
    cause: error,
  });
}

/**
 * Whether the server reported `error` (a positive `errno`), as opposed to a
 * client-side failure — a timeout, a lost socket — after which the server's
 * transaction state is unknown.
 */
function isServerError(error: unknown): boolean {
  const errno =
    error && typeof error === "object" ? (error as { errno?: unknown }).errno : undefined;
  return typeof errno === "number" && errno > 0;
}

/** Closes `conn` — or, for a driver without `destroy()`, rolls it back (best effort) and releases it. */
async function discardConnection(conn: TMysqlConnection): Promise<void> {
  // Closed (or released) here: no mark may outlive it on a driver that hands
  // the same connection object out again
  dirtySession.delete(conn);
  if (conn.destroy) {
    conn.destroy();
    return;
  }
  try {
    await conn.exec("ROLLBACK");
  } catch {
    /* the connection is released regardless */
  }
  conn.release();
}

/**
 * Connections whose session state must not reach the pool's next borrower:
 * a setting that could not be put back (see {@link withSessionRestore}), a
 * pending one-shot isolation level. {@link releaseConnection} closes them.
 */
const dirtySession = new WeakSet<TMysqlConnection>();

/**
 * Runs `fn`, then `restoreSql` on `conn` whether `fn` failed or not; `fn`'s
 * error is the one thrown. A failing restore marks `conn`, so
 * {@link releaseConnection} closes it instead of handing the pool's next
 * borrower a session that skips foreign-key checks or runs another
 * `sql_mode`.
 */
async function withSessionRestore<T>(
  conn: TMysqlConnection,
  restoreSql: string,
  fn: () => Promise<T>,
): Promise<T> {
  let done = false;
  try {
    const result = await fn();
    done = true;
    return result;
  } finally {
    await conn.exec(restoreSql).catch((error: unknown) => {
      dirtySession.add(conn);
      // `fn`'s own error wins over the restore's
      if (done) throw error;
    });
  }
}

/**
 * Hands `conn` back to the pool — closed instead when it is in
 * {@link dirtySession} (a driver without `destroy()` can only release it).
 */
function releaseConnection(conn: TMysqlConnection): void {
  if (dirtySession.delete(conn) && conn.destroy) conn.destroy();
  else conn.release();
}

/**
 * Hands back `conn` after its BEGIN, COMMIT or ROLLBACK failed with `error`:
 * {@link releaseConnection} when the server reported the failure, else closed
 * — after a client-side one (a timeout) the transaction may still be open on
 * it, and the next borrower's writes would join it.
 */
async function releaseFailed(conn: TMysqlConnection, error: unknown): Promise<void> {
  if (isServerError(error)) releaseConnection(conn);
  else await discardConnection(conn);
}

/** `exec` whose statements reject with the retryable `DbError` on contention (any statement can be the deadlock victim). */
function contentionExec(exec: TMysqlExecutor): TMysqlExecutor {
  return wrapExec(exec, (statement) =>
    statement().catch((error: unknown): never => {
      throw mapContention(error);
    }),
  );
}

/** An open transaction: its statements, in the order they came, and why no further one may run. */
interface TOpenTx {
  exec: TMysqlExecutor;
  last: Promise<unknown>;
  over?: unknown;
}

/** The open transaction on each connection, shared by the tables that write in it. */
const openTxs = new WeakMap<TMysqlConnection, TOpenTx>();

/**
 * The transaction on `conn`. It runs one statement at a time (the connection
 * does so anyway): what waits behind a deadlock, or behind the error that
 * makes the caller roll back, must not run after it on its own.
 */
function openTx(conn: TMysqlConnection): TOpenTx {
  const known = openTxs.get(conn);
  if (known) return known;
  const tx: TOpenTx = {
    last: Promise.resolve(),
    exec: wrapExec(conn, (statement) => {
      const next = tx.last.then(async () => {
        if (tx.over) throw tx.over;
        try {
          return await statement();
        } catch (error) {
          const mapped = mapContention(error);
          if (mapped instanceof DbError && WHOLE_TX_CODES.has(mapped.code)) tx.over = mapped;
          throw mapped;
        }
      });
      tx.last = next.catch(() => {});
      return next;
    }),
  };
  openTxs.set(conn, tx);
  return tx;
}

/** `exec` with every statement started by `run`. */
function wrapExec(
  exec: TMysqlExecutor,
  run: <T>(statement: () => Promise<T>) => Promise<T>,
): TMysqlExecutor {
  return {
    run: (sql, params) => run(() => exec.run(sql, params)),
    all: <T>(sql: string, params?: unknown[]) => run(() => exec.all<T>(sql, params)),
    get: <T>(sql: string, params?: unknown[]) => run(() => exec.get<T>(sql, params)),
    exec: (sql) => run(() => exec.exec(sql)),
  };
}

/** A live foreign-key constraint, as `syncColumns` drops and re-creates it. */
interface TLiveForeignKey {
  schema: string;
  tableName: string;
  /** Quoted `schema`.`table` the constraint is on. */
  table: string;
  name: string;
  columns: string[];
  refSchema: string;
  refTableName: string;
  /** Quoted `schema`.`table` it references. */
  refTable: string;
  refColumns: string[];
  onDelete: string;
  onUpdate: string;
  /** On the adapter's table (its own constraint). */
  own: boolean;
  /** Referencing the adapter's table. */
  ref: boolean;
}

/** The `ALTER TABLE` that re-creates `fks`, all on `table`, as they were. */
function addForeignKeysSql(table: string, fks: readonly TLiveForeignKey[]): string {
  const adds = fks.map(
    (fk) =>
      `ADD CONSTRAINT ${qi(fk.name)} FOREIGN KEY (${fk.columns.map(qi).join(", ")}) REFERENCES ${fk.refTable} (${fk.refColumns.map(qi).join(", ")}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
  );
  return `ALTER TABLE ${table} ${adds.join(", ")}`;
}

/** One end of a foreign key's column pair; `ours` — a column `syncColumns` retypes. */
interface TFkEnd {
  schema: string;
  table: string;
  column: string;
  ours: boolean;
}

/** A map key of a live column. */
const columnKey = (c: Pick<TFkEnd, "schema" | "table" | "column">) =>
  `${c.schema}\0${c.table}\0${c.column}`;

/** Which ends of `fk`'s `i`-th column pair are among `columns` (of the adapter's table). */
function touchedEnds(
  fk: TLiveForeignKey,
  i: number,
  columns: ReadonlySet<string>,
): { child: boolean; parent: boolean } {
  return {
    child: fk.own && columns.has(fk.columns[i]),
    parent: fk.ref && columns.has(fk.refColumns[i]),
  };
}

const INTEGER_TYPE_RE =
  /^(tinyint|smallint|mediumint|int|integer|bigint)(?:\(\d+\))?(\s+unsigned)?(?:\s+zerofill)?$/;
const CHAR_TYPE_RE = /^(?:var)?char\(\d+\)$/i;

/**
 * What the two sides of a foreign key must share: an integer's type and
 * signedness (display width aside), a `CHAR` / `VARCHAR`'s collation (any
 * length), anything else the type.
 */
function fkTypeKey(column: { type: string; collation?: string }): string {
  const type = column.type.trim().toLowerCase().replace(/\s+/g, " ");
  const int = INTEGER_TYPE_RE.exec(type);
  if (int) return `int:${int[1] === "integer" ? "int" : int[1]}:${!!int[2]}`;
  if (CHAR_TYPE_RE.test(type)) return `char:${(column.collation ?? "").toLowerCase()}`;
  return type;
}

/**
 * How `insertManyIgnore` handles a group: `precheck` — look up stored keys
 * BEFORE inserting (a caller's transaction continues after the call);
 * `lock` — also lock the stored conflicting rows exclusively.
 */
interface TIgnoreMode {
  precheck: boolean;
  lock: boolean;
}

/** A run of consecutive rows of one chunk sharing an id kind (all explicit or all generated), with their input positions. */
interface TIdGroup {
  rows: Array<Record<string, unknown>>;
  at: number[];
  generated: boolean;
}

/** The conditions of `filter` that all have to hold, one by one. */
function conjuncts(filter: FilterExpr): FilterExpr[] {
  return Object.entries(filter).flatMap(([key, value]) =>
    key === "$and" ? (value as FilterExpr[]).flatMap(conjuncts) : [{ [key]: value } as FilterExpr],
  );
}

/**
 * MySQL adapter for {@link AtscriptDbTable}.
 *
 * Accepts any {@link TMysqlDriver} implementation — the actual MySQL driver
 * is fully swappable (mysql2/promise pool, custom implementations, etc.).
 *
 * Usage:
 * ```typescript
 * import { Mysql2Driver, MysqlAdapter } from '@atscript/db-mysql'
 * import { DbSpace } from '@atscript/db'
 *
 * const driver = new Mysql2Driver('mysql://root@localhost:3306/mydb')
 * const space = new DbSpace(() => new MysqlAdapter(driver))
 * const users = space.getTable(UsersType)
 * ```
 */
export class MysqlAdapter extends BaseDbAdapter {
  override supportsColumnModify = true;

  // 'uuid' is intentionally excluded: MySQL's DEFAULT (UUID()) generates the value
  // server-side, but the insertId in the result header is always 0 for non-AUTO_INCREMENT
  // columns, making it impossible to retrieve the generated UUID without a separate SELECT.
  // Client-side generation via crypto.randomUUID() avoids this round-trip.
  private static readonly NATIVE_DEFAULT_FNS: ReadonlySet<TDbDefaultFn> = new Set([
    "now",
    "increment",
  ]);

  // ── MySQL-specific state from annotations ────────────────────────────────
  private _engine = "InnoDB";
  private _charset = "utf8mb4";
  /** `@db.mysql.collate` on the table; none → the charset's default (see `mysqlDefaultCollation`). */
  private _collation: string | undefined;
  private _autoIncrementStart?: number;
  private _incrementFields = new Set<string>();
  /**
   * Changes of columns leaving a pending primary key that `syncColumns` left
   * to the next `rebuildPrimaryKey` (re-declared in its swap statement).
   */
  private _leavingKeyColumns = new Map<string, TDbFieldMeta>();
  /**
   * Columns leaving a pending primary key that also convert from epoch ms to
   * TIMESTAMP / DATETIME: the temp-column conversion drops the column, which
   * a key column cannot be — the next `rebuildPrimaryKey` converts them
   * after its swap.
   */
  private _epochAfterRekey = new Map<string, { field: TDbFieldMeta; fromText: boolean }>();
  private _onUpdateFields = new Map<string, string>();
  /** Field path → `@db.mysql.charset` of the column. */
  private _charsetFields = new Map<string, string>();
  private _space?: DbSpace;
  private _poolExec?: TMysqlExecutor;
  /** Memo of {@link _keyTableCharsets} — it also makes its warning fire once. */
  private _keyTableCharsetsMemo?: ReadonlyMap<string, TMysqlCharset>;

  // ── Vector search state ─────────────────────────────────────────────────
  /** Whether the connected MySQL instance supports native VECTOR type (MySQL 9.0+). */
  private _supportsVector: boolean | undefined;
  /** Vector fields: logical field path → { dimensions, similarity, indexName }. */
  private _vectorFields = new Map<
    string,
    { dimensions: number; similarity: string; indexName: string }
  >();
  /** Default similarity thresholds per vector field (from @db.search.vector.threshold). */
  private _vectorThresholds = new Map<string, number>();

  // ── Per-table memos (the table metadata is built once per readable) ────
  /** Single-row INSERT text per column list (one table per adapter). */
  private readonly _insertSql = new InsertSqlCache(mysqlDialect);
  private _replaceColumnsMemo?: {
    src: readonly TDbFieldMeta[];
    cols: ReturnType<typeof replaceColumnsFor>;
  };
  private _fulltextMemo?: {
    src: Map<string, TDbIndex>;
    all: TDbIndex[];
    def: TDbIndex | undefined;
  };
  private _searchIndexesMemo?: { src: Map<string, TDbIndex>; list: TSearchIndexInfo[] };
  private _incrementPkMemo?: {
    src: readonly string[];
    column: string | undefined;
    composite: boolean;
  };

  /**
   * Schema name for INFORMATION_SCHEMA queries — `@db.schema` of the bound
   * table, or `null` (→ `DATABASE()`, the pool's database) when the table
   * declares none or the adapter is an administrative one with no readable
   * (the name-taking schema-sync primitives run on such an adapter).
   */
  private get _schema(): string | null {
    return this._table?.schema ?? null;
  }

  /** `name`, quoted and qualified with `schema` (default: the bound table's `@db.schema`, its database). */
  private _qualify(name: string, schema: string | null = this._schema): string {
    return quoteTableName(schema ? `${schema}.${name}` : name);
  }

  constructor(
    protected readonly driver: TMysqlDriver,
    options?: TMysqlAdapterOptions,
  ) {
    super();
    this.viewJoinPruning = options?.viewJoinPruning !== false;
  }

  /**
   * The FROM source of a read of this adapter's table or view: a managed
   * view read that needs only some of its LEFT joins reads an inline,
   * pruned definition (`viewReadSource`) — MySQL has no
   * outer-join elimination, so every LEFT JOIN of a view is otherwise probed
   * per row, even for a `COUNT(*)`. Off with `viewJoinPruning: false`.
   */
  private _readSource(
    query: DbQuery,
    kind: TReadColumnsKind,
    partitionBy?: readonly string[],
  ): TSqlFromSource {
    const name = this.resolveTableName();
    return this.viewJoinPruning
      ? viewReadSource(mysqlDialect, this._table, name, query, kind, partitionBy)
      : name;
  }

  // ── Transaction primitives ──────────────────────────────────────────────

  /** Every adapter over this pool shares one transaction. */
  protected override _transactionOwner(): unknown {
    return this.driver;
  }

  /** The dedicated connection of this pool's open transaction, if any. */
  private _txConnection(): TMysqlConnection | undefined {
    return this._getTransactionState() as TMysqlConnection | undefined;
  }

  protected override async _beginTransaction(
    opts?: TTransactionOptions,
  ): Promise<TMysqlConnection> {
    const conn = await this.driver.getConnection();
    let levelPending = false;
    try {
      if (opts?.isolation) {
        // Applies to the next transaction of this session only.
        const sql = `SET TRANSACTION ISOLATION LEVEL ${opts.isolation.toUpperCase()}`;
        this._log(sql);
        await conn.exec(sql);
        levelPending = true;
      }
      await conn.exec("START TRANSACTION");
      this._log("START TRANSACTION");
      return conn;
    } catch (err) {
      // A pending one-shot `SET TRANSACTION` level must not reach the next
      // borrower of this pooled connection: close it instead of releasing it.
      if (levelPending) dirtySession.add(conn);
      await releaseFailed(conn, err);
      throw err;
    }
  }

  protected override async _commitTransaction(state: unknown): Promise<void> {
    const conn = state as TMysqlConnection;
    const tx = openTx(conn);
    await tx.last;
    // (the caller rolls back, which releases the connection)
    if (tx.over) throw tx.over;
    openTxs.delete(conn);
    try {
      this._log("COMMIT");
      await conn.exec("COMMIT");
    } catch (error) {
      // A server-reported COMMIT failure ended the transaction (the server rolled
      // it back): the released connection must not see the caller's ROLLBACK.
      endedTx.add(conn);
      await releaseFailed(conn, error);
      // A deadlock victim / lock wait timeout can surface at COMMIT itself
      throw mapContention(error);
    }
    releaseConnection(conn);
  }

  protected override async _rollbackTransaction(state: unknown): Promise<void> {
    const conn = state as TMysqlConnection;
    if (endedTx.delete(conn)) return;
    const tx = openTx(conn);
    tx.over ??= new Error("The transaction was rolled back");
    await tx.last;
    openTxs.delete(conn);
    try {
      this._log("ROLLBACK");
      await conn.exec("ROLLBACK");
    } catch (error) {
      await releaseFailed(conn, error);
      throw error;
    }
    releaseConnection(conn);
  }

  /**
   * Returns the active executor: dedicated connection if inside a transaction,
   * otherwise the pool-based driver.
   */
  private _exec(): TMysqlExecutor {
    const conn = this._txConnection();
    if (!conn) {
      return (this._poolExec ??= contentionExec(this.driver));
    }
    return openTx(conn).exec;
  }

  /**
   * Runs `fn` on one connection (the transaction's, or a dedicated one) with
   * `STRICT_ALL_TABLES` added to the session `sql_mode`, restoring the
   * previous mode after. Schema sync's converting statements (`MODIFY
   * COLUMN`, the recreate copy) then fail on a value that does not convert
   * instead of coercing or truncating it — a non-strict server (RDS defaults
   * to `NO_ENGINE_SUBSTITUTION`) would turn `'abc'` into `0` silently.
   */
  private async _withStrictSession<T>(fn: (conn: TMysqlConnection) => Promise<T>): Promise<T> {
    const tx = this._txConnection();
    const conn = tx ?? (await this.driver.getConnection());
    try {
      await conn.exec(
        "SET @atscript_sql_mode = @@SESSION.sql_mode, SESSION sql_mode = CONCAT_WS(',', @@SESSION.sql_mode, 'STRICT_ALL_TABLES')",
      );
      return await withSessionRestore(conn, "SET SESSION sql_mode = @atscript_sql_mode", () =>
        fn(conn),
      );
    } catch (error) {
      // `conn` (a dedicated connection, or the transaction's own) is used
      // unwrapped, without `_exec()`'s mapping: contention (a metadata lock on
      // ALTER, a backfill UPDATE) is mapped here, at the boundary, so `fn`'s
      // own catch blocks still see the driver error
      throw mapContention(error);
    } finally {
      // The transaction's own connection is released when the transaction ends
      if (!tx) {
        releaseConnection(conn);
      }
    }
  }

  // ── Capability flags ──────────────────────────────────────────────────────

  /**
   * Relational predicates (`$some` / `$none`) render as correlated
   * `[NOT] EXISTS` subqueries — in reads and in mutation filters alike.
   * An UPDATE / DELETE whose predicate reads the mutated table itself is
   * rewritten through a materialized derived table (MySQL error 1093).
   */
  override supportsRelationFilters(_mode: "read" | "write"): boolean {
    return true;
  }

  /** MySQL InnoDB enforces FK constraints natively. */
  override supportsNativeForeignKeys(): boolean {
    return true;
  }

  // ── ID preparation ────────────────────────────────────────────────────────

  override prepareId(id: unknown, _fieldType: unknown): unknown {
    return id;
  }

  override supportsNativeValueDefaults(): boolean {
    return true;
  }

  override nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
    return MysqlAdapter.NATIVE_DEFAULT_FNS;
  }

  /**
   * Every unit: `mysqlCalendarBucket` renders them all; named zones need the
   * server's time zone tables (probed per zone in `aggregate()`).
   */
  override calendarBucketUnits(): ReadonlySet<BucketUnit> {
    return ALL_BUCKET_UNITS;
  }

  /** Every aggregate function: `countDistinct`, `first` and `last` included. */
  override aggregateFns(): ReadonlySet<AggregateFn> {
    return ALL_AGGREGATE_FNS;
  }

  /** Arithmetic in an aggregate `$select` (`{ $expr }`, `{ $fn, $expr }`). */
  override supportsAggregateExpressions(): boolean {
    return true;
  }

  /** Conditional aggregates (`$where` on an aggregate `$select` entry). */
  override supportsConditionalAggregates(): boolean {
    return true;
  }

  /** `countDistinct` over several fields. */
  override supportsDistinctFieldLists(): boolean {
    return true;
  }

  /** Two-level aggregates (`$from`): the inner level is a derived table. */
  override supportsNestedAggregates(): boolean {
    return true;
  }

  /** `$nulls` / `@db.sort.nulls` NULL placement — a leading `(col IS NULL)` key where the native order differs. */
  override supportsNullsPlacement(): boolean {
    return true;
  }

  override readonly emptyValues = "unknown";

  /**
   * Locking reads: `SELECT … FOR UPDATE` / `FOR SHARE` [`NOWAIT` /
   * `SKIP LOCKED`] (MySQL 8). A locking read is a current read — it sees the
   * latest committed row even under REPEATABLE READ.
   */
  override supportsReadLocks(): boolean {
    return true;
  }

  /** Every level, set by `SET TRANSACTION ISOLATION LEVEL` before `START TRANSACTION`. */
  override isolationLevels(): ReadonlySet<TDbIsolationLevel> {
    return ALL_ISOLATION_LEVELS;
  }

  /** Computed view columns and first-row joins. */
  override viewCapabilities(): ReadonlySet<TViewCapability> {
    return ALL_VIEW_CAPABILITIES;
  }

  // ── Annotation hooks ──────────────────────────────────────────────────────

  override onBeforeFlatten(_type: unknown): void {
    const type = _type as TAtscriptAnnotatedType;
    const meta = type.metadata;
    // Names go into the DDL as written: the compiler accepts bare names only,
    // and so does the metadata built without it.
    const engine = meta.get("db.mysql.engine") as string | undefined;
    if (engine) {
      this._engine = mysqlName("@db.mysql.engine", engine);
    }
    const charset = meta.get("db.mysql.charset") as string | undefined;
    if (charset) {
      this._charset = mysqlName("@db.mysql.charset", charset);
    }
    const collate = meta.get("db.mysql.collate") as string | undefined;
    if (collate) {
      this._collation = mysqlName("@db.mysql.collate", collate);
    }
  }

  override onFieldScanned(
    field: string,
    _type: unknown,
    metadata: TMetadataMap<AtscriptMetadata>,
  ): void {
    // Track @db.default.increment fields + optional start value
    if (metadata.has("db.default.increment")) {
      this._incrementFields.add(field);
      const startVal = metadata.get("db.default.increment");
      if (typeof startVal === "number") {
        this._autoIncrementStart = startVal;
      }
    }
    // Track @db.mysql.onUpdate fields
    const onUpdate = metadata.get("db.mysql.onUpdate") as string | undefined;
    if (onUpdate) {
      this._onUpdateFields.set(field, onUpdate);
    }
    // Field-level @db.mysql.charset → the column's CHARACTER SET
    const charset = metadata.get("db.mysql.charset") as string | undefined;
    if (charset) {
      this._charsetFields.set(field, mysqlName("@db.mysql.charset", charset));
    }
    // @db.search.vector — vector embedding field
    const vectorMeta = metadata.get("db.search.vector") as
      | { dimensions: number; similarity?: string; indexName?: string }
      | undefined;
    if (vectorMeta) {
      const indexName = vectorMeta.indexName || field;
      this._vectorFields.set(field, {
        dimensions: vectorMeta.dimensions,
        similarity: vectorMeta.similarity || "cosine",
        indexName,
      });
      // @db.search.vector.threshold
      const threshold = metadata.get("db.search.vector.threshold") as number | undefined;
      if (threshold !== undefined) {
        this._vectorThresholds.set(indexName, threshold);
      }
    }
    // @db.search.filter — pre-filter field for vector index
    // Note: filter field metadata is stored but not yet used in SQL generation.
    // Future: use to add indexed WHERE clauses to vector search queries.
  }

  // ── Table options ────────────────────────────────────────────────────────

  override getDesiredTableOptions(): TExistingTableOption[] {
    const collation = this._tableCollation();
    return [
      { key: "engine", value: this._engine },
      { key: "charset", value: this._charset },
      // Compared only when it is known: a charset alone takes its default.
      ...(collation === undefined ? [] : [{ key: "collation", value: collation }]),
    ];
  }

  override async getExistingTableOptions(tableName?: string): Promise<TExistingTableOption[]> {
    const row = await this._exec().get<{
      ENGINE: string;
      TABLE_COLLATION: string;
    }>(
      `SELECT ENGINE, TABLE_COLLATION
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())`,
      [tableName ?? this._table.tableName, this._schema],
    );
    if (!row) {
      return [];
    }

    // Extract charset from collation (e.g., utf8mb4_unicode_ci → utf8mb4)
    const charset = row.TABLE_COLLATION?.split("_")[0] ?? "utf8mb4";

    // Engine, character set and collation names are case-insensitive, and
    // `utf8` is another name of `utf8mb3`: a model's `"innodb"` matches the
    // server's `InnoDB` (no ALTER, which would rebuild the table).
    const canonical = (name: string) => name.toLowerCase().replace(/^utf8(?=_|$)/, "utf8mb3");
    const desired = new Map(this.getDesiredTableOptions().map((o) => [o.key, o.value]));
    const asDesired = (key: string, value: string) => {
      const want = desired.get(key);
      return want !== undefined && canonical(want) === canonical(value) ? want : value;
    };
    return [
      { key: "engine", value: asDesired("engine", row.ENGINE ?? "InnoDB") },
      { key: "charset", value: asDesired("charset", charset) },
      {
        key: "collation",
        value: asDesired("collation", row.TABLE_COLLATION ?? "utf8mb4_unicode_ci"),
      },
    ];
  }

  override async applyTableOptions(changes: TTableOptionDiff["changed"]): Promise<void> {
    const tableName = this.resolveTableName();
    const clauses: string[] = [];

    for (const change of changes) {
      switch (change.key) {
        case "engine": {
          clauses.push(`ENGINE = ${change.newValue}`);
          break;
        }
        case "charset": {
          clauses.push(`CHARACTER SET = ${change.newValue}`);
          break;
        }
        case "collation": {
          clauses.push(`COLLATE = ${change.newValue}`);
          break;
        }
      }
    }

    if (clauses.length > 0) {
      const ddl = `ALTER TABLE ${quoteTableName(tableName)} ${clauses.join(", ")}`;
      this._log(ddl);
      await this._exec().exec(ddl);
    }
  }

  /**
   * Returns a value formatter for TIMESTAMP / DATETIME-mapped fields.
   * Number fields with @db.default.now map to MySQL TIMESTAMP (or the
   * `@db.mysql.type` TIMESTAMP / DATETIME override) — the formatter converts
   * epoch ms to a UTC datetime string for the wire protocol, with
   * milliseconds when the column has fractional seconds.
   *
   * Exact kinds: a `decimal` is bound as an exact numeric
   * literal ({@link mysqlDecimalParam}) and a `long` as a bigint (mysql2
   * writes both unquoted) — MySQL compares a quoted string with a DECIMAL or
   * BIGINT as a DOUBLE, so text would match a 20-digit decimal's or a long's
   * neighbours. Both read as mysql2 returns them (DECIMAL text; BIGINT a
   * number, or its text beyond 2^53), made text by the core. A `number`
   * stored as DECIMAL (`@db.column.precision`, a `@db.mysql.type` override)
   * and every `number` column of a view (a `SUM` / `AVG` of integers is a
   * DECIMAL, a view column may read a DECIMAL source) is read back as a JS
   * number; any other `number` column has no read formatter.
   */
  override formatValue(
    field: TDbFieldMeta,
  ): TValueFormatterPair | ((value: unknown) => unknown) | undefined {
    const fsp = mysqlTemporalFsp(field);
    if (fsp !== undefined) {
      return {
        toStorage: (value: unknown) =>
          typeof value === "number" ? epochMsToUtcDatetime(value, fsp) : value,
        fromStorage: utcDatetimeToEpochMs,
      };
    }
    // geoPoint ↔ POINT SRID 4326: internal-format binary in, `{x, y}` out.
    // Non-point shapes (e.g. `$geoWithin` circle objects) pass through.
    if (field.isGeoPoint && !field.encrypted) {
      return {
        toStorage: (value: unknown) => {
          const point = normalizeGeoPointValue(value);
          return point ? geoPointToMysqlInternal(point) : value;
        },
        fromStorage: (value: unknown) => mysqlGeoValueToPoint(value) ?? value,
      };
    }
    if (field.encrypted || field.storage === "json") {
      return undefined;
    }
    switch (field.designType) {
      case "decimal": {
        return mysqlDecimalParam;
      }
      case "long": {
        return longParam;
      }
      case "number": {
        // read as text: a DECIMAL column; on a view also an
        // aggregate / computed column
        const decimal = (f: TDbFieldMeta) => DECIMAL_SQL_TYPE.test(mysqlTypeFromField(f));
        const readsText = this._table.isView ? viewNumberReadsText(field, decimal) : decimal(field);
        return readsText ? { fromStorage: numericToNumber } : undefined;
      }
      default: {
        return undefined;
      }
    }
  }

  /**
   * A `$having` comparand of an exact-kind alias: as the
   * column's own comparands — a decimal an exact numeric literal, a long a
   * bigint (integer text beyond int64 — a `sum` of longs may compare with
   * one — an exact numeric literal) — compared with the aggregate (a DECIMAL,
   * a BIGINT) by value.
   */
  override exactComparand(kind: TExactKind, text: string): unknown {
    const long = kind === "long" ? longParam(text) : undefined;
    return typeof long === "bigint" ? long : mysqlDecimalParam(text);
  }

  // ── Error mapping ─────────────────────────────────────────────────────────

  /**
   * Runs a data statement (all but `aggregate()`'s), rethrowing a driver
   * error as the structured `DbError` it means.
   *
   * MySQL uses numeric error codes:
   * - 1062 = ER_DUP_ENTRY (unique constraint violation)
   * - 1586 = ER_DUP_ENTRY_WITH_KEY_NAME (same, for a multi-row INSERT)
   * - 1451 = ER_ROW_IS_REFERENCED_2 (FK violation on delete)
   * - 1452 = ER_NO_REFERENCED_ROW_2 (FK violation on insert/update)
   * - 3819 = ER_CHECK_CONSTRAINT_VIOLATED (MariaDB: 4025), and 1644 =
   *   ER_SIGNAL_EXCEPTION / SQLSTATE 45000 (a trigger's `SIGNAL`)
   * - a value it refuses: see `mysqlDialect.mapQueryError`
   */
  private async _wrapConstraintError<R>(fn: () => Promise<R>): Promise<R> {
    try {
      return await fn();
    } catch (error: unknown) {
      return this._mapConstraintError(error);
    }
  }

  /** Rethrows `error` as a structured `DbError` when it is a unique / FK violation, a refusal of a CHECK or a trigger, a refused value or a deadlock / lock wait timeout, else as is. */
  private _mapConstraintError(error: unknown): never {
    if (error && typeof error === "object" && "errno" in error) {
      const err = error as {
        errno: number;
        message: string;
        sqlMessage?: string;
        sqlState?: string;
      };

      // Duplicate key (unique constraint): the key name; the table layer resolves it.
      if (err.errno === 1062 || err.errno === 1586) {
        // `for key 'table.index'` — the table part may hold any character but `'` (hyphen,
        // non-ASCII, a space); the LAST such clause is the key (the entry may quote one)
        const match = err.message?.match(/^[\s\S]*for key '(?:[^']*\.)?([^'.]+)'/);
        const name = match?.[1];
        throw constraintViolation(
          "CONFLICT",
          name === "PRIMARY" ? { primaryKey: true } : { name },
          err.sqlMessage ?? err.message,
        );
      }

      // FK violation: 1452 — a child row names a missing parent (its
      // `FOREIGN KEY (…)` columns); 1451 — a parent row is still referenced
      // (the referencing table is the one the clause names).
      if (err.errno === 1451 || err.errno === 1452) {
        const message = err.sqlMessage ?? err.message;
        const referencing = message.match(/fails \((?:`[^`]*`\.)?`([^`]+)`/)?.[1];
        const fk = message.match(/FOREIGN KEY \(([^)]+)\)/)?.[1];
        const columns = fk?.split(",").map((c) => c.trim().replace(/^`|`$/g, ""));
        throw constraintViolation(
          "FK_VIOLATION",
          err.errno === 1451 ? { referencedBy: referencing } : { columns },
          message,
        );
      }

      // A CHECK: "Check constraint 'x' is violated." (MariaDB: "CONSTRAINT `x` failed for …"),
      // else a trigger's SIGNAL: its own text
      const check = err.errno === 3819 || err.errno === 4025;
      if (check || err.errno === 1644 || err.sqlState === "45000") {
        const message = err.sqlMessage ?? err.message;
        const name = check ? /constraint ['`](.+?)['`]/i.exec(message)?.[1] : undefined;
        throw ruleViolation(message, error, name);
      }

      // Row-lock contention: retryable; a value the server refuses: INVALID_QUERY
      throw mysqlDialect.mapQueryError!(error, false) ?? mapContention(error);
    }
    throw error;
  }

  // ── CRUD: Insert ──────────────────────────────────────────────────────────

  async insertOne(data: Record<string, unknown>): Promise<TDbInsertResult> {
    if (!sessionChecked.has(this.driver)) await this._warnSessionSettings();
    const { sql, params } = this._insertSql.build(this.resolveTableName(), data);
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    return { insertedId: this._insertedIdOf(data, result.insertId, result.insertId) };
  }

  async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    if (!sessionChecked.has(this.driver)) await this._warnSessionSettings();
    if (data.length === 0) {
      return { insertedCount: 0, insertedIds: [] };
    }

    // Batch rows into multi-row INSERT statements over the column union of
    // ALL rows, to reduce round-trips; chunked to stay under max packet size.
    const { columns, batches } = chunkInsertRows(data);
    const tableName = this.resolveTableName();

    // One chunk of one id kind, outside a transaction, is ONE statement —
    // atomic on its own: no START TRANSACTION / COMMIT round trips. Generated
    // ids of several rows also need the session's `@@auto_increment_increment`:
    // read on a dedicated connection BEFORE the INSERT runs there (a failed
    // read then inserts nothing; still no BEGIN).
    const single =
      batches.length === 1 && !this._txConnection() ? this._uniformIdGroup(batches[0]!) : undefined;
    if (single) {
      const ids =
        single.generated && single.rows.length > 1
          ? await this._onDedicatedConnection(async (conn) => {
              const step = this._incrementStep(conn);
              await step();
              return this._insertGroup(conn, tableName, columns, single, step);
            })
          : await this._insertGroup(this.driver, tableName, columns, single, this._incrementStep());
      return { insertedCount: ids.length, insertedIds: ids };
    }

    return this.withTransaction(async () => {
      const allIds: unknown[] = [];
      const step = this._incrementStep();
      const zero = this._zeroIsExplicit();

      for (const batch of batches) {
        const ids: unknown[] = Array.from({ length: batch.length });
        for (const group of await this._idGroups(batch, zero)) {
          const groupIds = await this._insertGroup(this._exec(), tableName, columns, group, step);
          groupIds.forEach((id, k) => {
            ids[group.at[k]!] = id;
          });
        }
        allIds.push(...ids);
      }

      return { insertedCount: allIds.length, insertedIds: allIds };
    });
  }

  /** ONE multi-row INSERT of a homogeneous id group on `exec`; the rows' ids in group order. */
  // oxlint-disable-next-line max-params
  private async _insertGroup(
    exec: TMysqlExecutor,
    tableName: string,
    columns: string[],
    group: TIdGroup,
    step: TIncrementStep,
  ): Promise<unknown[]> {
    const { sql, params } = this._insertSql.buildMany(tableName, group.rows, columns);
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => exec.run(sql, params));
    return this._groupInsertedIds(group, result.insertId, step);
  }

  /**
   * Runs `fn` on a dedicated pool connection (one session, autocommit),
   * released after ({@link releaseConnection}).
   */
  private async _onDedicatedConnection<T>(fn: (conn: TMysqlConnection) => Promise<T>): Promise<T> {
    const conn = await this.driver.getConnection();
    try {
      return await fn(conn);
    } finally {
      releaseConnection(conn);
    }
  }

  /**
   * `rows` as ONE {@link _idGroups} group when that needs no session read:
   * no AUTO_INCREMENT primary key, or every row's key of one kind (all
   * generated — absent / null — or all explicit). `undefined` for a mixed
   * chunk or a `0` key (`NO_AUTO_VALUE_ON_ZERO` decides it — a session read).
   */
  private _uniformIdGroup(rows: Array<Record<string, unknown>>): TIdGroup | undefined {
    const col = this._autoIncrementPk();
    let generated = false;
    if (col) {
      for (let i = 0; i < rows.length; i++) {
        const v = rows[i]![col];
        if (isZero(v)) return undefined;
        const g = v === undefined || v === null;
        if (i === 0) generated = g;
        else if (g !== generated) return undefined;
      }
    }
    return { rows, at: rows.map((_, i) => i), generated };
  }

  /** Physical column of the single-column AUTO_INCREMENT primary key, if the table has one. */
  private _autoIncrementPk(): string | undefined {
    const { column, composite } = this._incrementPk();
    return composite ? undefined : column;
  }

  /**
   * Physical column of the primary key's `@db.default.increment` part (if any)
   * and whether the key is composite — computed once per table.
   */
  private _incrementPk(): { column: string | undefined; composite: boolean } {
    const src = this._table.primaryKeys;
    let memo = this._incrementPkMemo;
    if (memo?.src !== src) {
      const part = src.find((pk) => this._incrementFields.has(pk));
      memo = this._incrementPkMemo = {
        src,
        column: part === undefined ? undefined : this._table.physicalPath(part),
        composite: src.length > 1,
      };
    }
    return memo;
  }

  /**
   * Splits `rows` into runs that each map to ONE statement with a derivable
   * id sequence. MySQL reports only the first GENERATED id of a statement, and
   * an explicit auto-increment value above the counter bumps the counter, so a
   * statement mixing explicit and generated PKs cannot be mapped by
   * `insertId + i * step`: the chunk is cut into CONSECUTIVE runs of one kind,
   * executed in input order (so "an earlier row wins" a unique collision, even
   * under a case-insensitive collation). A table without an AUTO_INCREMENT PK,
   * or a chunk of one kind, stays one group.
   */
  private async _idGroups(
    rows: Array<Record<string, unknown>>,
    zeroIsExplicit: TZeroIsExplicit,
  ): Promise<TIdGroup[]> {
    const col = this._autoIncrementPk();
    if (!col) return [{ rows, at: rows.map((_, i) => i), generated: false }];
    const zeroExplicit = rows.some((r) => isZero(r[col])) && (await zeroIsExplicit());
    const groups: TIdGroup[] = [];
    rows.forEach((row, i) => {
      const v = row[col];
      const generated = v === undefined || v === null || (isZero(v) && !zeroExplicit);
      let last = groups.at(-1);
      if (!last || last.generated !== generated) {
        last = { rows: [], at: [], generated };
        groups.push(last);
      }
      last.rows.push(row);
      last.at.push(i);
    });
    return groups;
  }

  /** The session `sql_mode` text on the current connection (`undefined` when the server returns no row). */
  private async _sessionSqlMode(): Promise<string | undefined> {
    const row = await this._exec().get<{ mode: unknown }>("SELECT @@SESSION.sql_mode AS mode", []);
    if (!row) return undefined;
    return typeof row.mode === "string" ? row.mode : "";
  }

  /** The {@link TZeroIsExplicit} of one `insertMany` / `insertManyIgnore` call. */
  private _zeroIsExplicit(): TZeroIsExplicit {
    let mode: Promise<boolean> | undefined;
    return () =>
      (mode ??= this._sessionSqlMode().then((text) =>
        (text ?? "").includes("NO_AUTO_VALUE_ON_ZERO"),
      ));
  }

  /**
   * Warns ONCE per driver about session settings the adapter does not expect:
   * a non-strict `sql_mode` and a time zone other than UTC. Only probes when
   * the adapter has a logger.
   */
  private async _warnSessionSettings(): Promise<void> {
    if (this.logger === NoopLogger || sessionChecked.has(this.driver)) return;
    sessionChecked.add(this.driver);
    try {
      await this._warnNonStrictMode();
      await this._warnNonUtcSession();
    } catch {
      sessionChecked.delete(this.driver);
    }
  }

  /**
   * A session zone other than UTC: what the server fills in (`CURRENT_TIMESTAMP`)
   * is then not the UTC text a read takes it for. Asked for a day in winter and
   * one in summer, as a zone may agree with UTC in one of them.
   */
  private async _warnNonUtcSession(): Promise<void> {
    const row = await this._exec().get(
      "SELECT @@SESSION.time_zone AS zone, UNIX_TIMESTAMP('2020-01-01') AS winter, UNIX_TIMESTAMP('2020-07-01') AS summer",
      [],
    );
    if (!row || (Number(row.winter) === 1_577_836_800 && Number(row.summer) === 1_593_561_600)) {
      return;
    }
    this.logger.warn(
      `MySQL session time zone is not UTC (${String(row.zone)}): times the server fills in (@db.default.now, @db.mysql.onUpdate) read back shifted by its offset, and a time in the hour a clock change skips is refused. Set the server's default zone to UTC or pass { utcSession: true } to the driver; TIMESTAMP values the app wrote must be converted first: see "Session time zone" in the MySQL adapter docs`,
    );
  }

  /**
   * Warns when the session `sql_mode` is not strict: writes
   * (insert-ignore included) assume `STRICT_TRANS_TABLES` / `STRICT_ALL_TABLES`
   * (the MySQL 8 default); a non-strict mode coerces a NOT NULL violation to the
   * column default instead of failing.
   */
  private async _warnNonStrictMode(): Promise<void> {
    const mode = await this._sessionSqlMode();
    if (mode !== undefined && !/STRICT_(TRANS|ALL)_TABLES/.test(mode)) {
      this.logger.warn(
        `MySQL session sql_mode lacks STRICT_TRANS_TABLES / STRICT_ALL_TABLES (${mode}): writes assume a strict mode and a non-strict server silently coerces NOT NULL violations`,
      );
    }
  }

  /**
   * The {@link TIncrementStep} of one `insertMany` / `insertManyIgnore` call,
   * read on `exec` (default: the call's executor). Not cached across calls:
   * the value is per session and can change at runtime (`SET SESSION`, Galera
   * `wsrep_auto_increment_control`, Group Replication multi-primary), and a
   * pool hands out arbitrary connections.
   */
  private _incrementStep(exec?: TMysqlExecutor): TIncrementStep {
    let step: Promise<number> | undefined;
    return () =>
      (step ??= (async () => {
        const row = await (exec ?? this._exec()).get<{ step: unknown }>(
          "SELECT @@auto_increment_increment AS step",
          [],
        );
        const n = Number(row?.step);
        return Number.isInteger(n) && n > 0 ? n : 1;
      })());
  }

  /**
   * Ids of the rows of ONE successful multi-row INSERT of a homogeneous
   * {@link _idGroups} group: generated rows get ids from `insertId` stepping by
   * the session's `@@auto_increment_increment` (consecutive within one
   * statement under `innodb_autoinc_lock_mode` 0 / 1, and — for a known row
   * count — mode 2, the 8.0 default), explicit rows keep their own value.
   */
  private async _groupInsertedIds(
    group: TIdGroup,
    insertId: unknown,
    step: TIncrementStep,
  ): Promise<unknown[]> {
    // bigint arithmetic: a `long` key's ids are exact past 2^53
    const first = insertIdOf(insertId);
    // one row has no stride: skip the read
    const stride = group.generated && group.rows.length > 1 && first > 0n ? await step() : 1;
    // A composite key's AUTO_INCREMENT part is exact only for a one-row statement.
    const partId = group.rows.length === 1 ? insertId : undefined;
    return group.rows.map((row, i) => {
      const generatedId = first > 0n ? this._generatedIdOf(first + BigInt(i * stride)) : 0;
      return group.generated ? generatedId : this._insertedIdOf(row, generatedId, partId);
    });
  }

  /**
   * A generated AUTO_INCREMENT id in its read form: a `long`
   * key's text (the key column's read rule — exact past 2^53), else a number.
   */
  private _generatedIdOf(id: bigint): unknown {
    const column = this._incrementPk().column;
    return column !== undefined && this._table.getMetadata().longFields.has(column)
      ? this._resolveInsertedId(NO_ROW, id)
      : Number(id);
  }

  /**
   * The inserted id of `row` (see `_resolveInsertedId`). For a COMPOSITE key
   * with an AUTO_INCREMENT part, `partId` is what the statement generated for
   * that part — pass it only when exact (a ONE-row INSERT); a row carrying the
   * part keeps its own value. An explicit `0` in the part counts as absent:
   * MySQL generates a value for it (unless `NO_AUTO_VALUE_ON_ZERO`), so only
   * `partId` knows it — without that the id is `undefined`, never a wrong `0`.
   */
  private _insertedIdOf(
    row: Record<string, unknown>,
    generatedId: unknown,
    partId: unknown,
  ): unknown {
    const { column, composite } = this._incrementPk();
    if (!composite || column === undefined) return this._resolveInsertedId(row, generatedId);
    const source = isZero(row[column]) ? { ...row, [column]: undefined } : row;
    const part = Number(partId) > 0 ? { [column]: partId } : undefined;
    return this._resolveInsertedId(source, generatedId, part);
  }

  override supportsInsertIgnore(): boolean {
    return true;
  }

  /**
   * Standalone (no caller transaction): per chunk ONE optimistic multi-row
   * INSERT (an all-new batch costs a single statement). Only when it hits a
   * duplicate key (errno 1062 / 1586) does ONE SELECT of the chunk's primary /
   * unique key tuples find the stored rows (skipped as conflicts) and the
   * survivors go in as one more multi-row INSERT — a dense-duplicate chunk is
   * three statements, never O(rows).
   *
   * Inside a CALLER's transaction (`opts.inCallerTransaction`, else
   * `isInTransaction()` on entry) the key SELECT runs FIRST and only the
   * missing rows are inserted, in primary-key order: a failed duplicate INSERT
   * leaves InnoDB's shared lock on the duplicate record until COMMIT, and a
   * later UPDATE of that row in two such transactions would deadlock (S→X).
   * The SELECT is a non-locking consistent read, so the common case takes no
   * lock on a stored row at all. `opts.lockConflicts` then locks the stored
   * conflicting rows exclusively — `SELECT … WHERE pk IN (found) ORDER BY pk
   * FOR UPDATE` (by the unique key a row collided on when that was not the
   * primary key), existing keys only, so record locks and no gap locks —
   * before inserting the rest.
   *
   * Either way, only if an INSERT still collides (a concurrent writer raced in
   * — committed after the transaction's snapshot or still uncommitted — or a
   * collation-equal value the exact-match pre-check missed) are the rows
   * bisected in input order: each half is retried, recursively, and a single
   * row that still collides is skipped (holding the failed INSERT's shared
   * lock). A failed statement is rolled back by InnoDB alone, so the
   * transaction stays usable. A chunk mixing explicit and generated
   * auto-increment ids is processed as one such sequence per consecutive run
   * of a kind. Deliberately NOT `INSERT IGNORE` (it would downgrade NOT NULL /
   * FK / truncation errors to warnings) and not `ON DUPLICATE KEY UPDATE` (a
   * no-op update is indistinguishable from an insert in the affected-rows
   * count).
   */
  override async insertManyIgnore(
    data: Array<Record<string, unknown>>,
    opts?: TDbInsertIgnoreOptions,
  ): Promise<TDbInsertIgnoreSlot[]> {
    if (data.length === 0) return [];
    await this._warnSessionSettings();
    const { columns, batches } = chunkInsertRows(data);
    const inTx = this._txConnection() !== undefined;
    const mode: TIgnoreMode = {
      precheck: opts?.inCallerTransaction ?? inTx,
      lock: opts?.lockConflicts === true,
    };
    // One row outside a transaction is ONE statement (a duplicate just skips
    // it): no START TRANSACTION / COMMIT around it.
    const single = data.length === 1 && !inTx ? this._uniformIdGroup(data) : undefined;
    if (single) {
      return this._insertIgnoringGroup(
        this.resolveTableName(),
        columns,
        single,
        this._incrementStep(),
        mode,
      );
    }
    return this.withTransaction(async () => {
      const tableName = this.resolveTableName();
      const slots: TDbInsertIgnoreSlot[] = [];
      const step = this._incrementStep();
      const zero = this._zeroIsExplicit();
      for (const batch of batches) {
        const out: TDbInsertIgnoreSlot[] = Array.from({ length: batch.length }, () => null);
        for (const group of await this._idGroups(batch, zero)) {
          const groupSlots = await this._insertIgnoringGroup(tableName, columns, group, step, mode);
          groupSlots.forEach((slot, k) => {
            out[group.at[k]!] = slot;
          });
        }
        slots.push(...out);
      }
      return slots;
    });
  }

  /**
   * Indices of `rows` whose primary / unique-index key tuple is already stored
   * (a row with a null / missing key component never collides), each mapped
   * to the index (in `uniqueKeySets` order — the primary key first) of the
   * first key set it collides on. One non-locking SELECT covers every key set;
   * it is split only to stay under the parameter limit. Skipped entirely when
   * no row carries a key value (generated PK, no unique index values).
   */
  private async _findStoredKeyConflicts(
    tableName: string,
    rows: Array<Record<string, unknown>>,
  ): Promise<Map<number, number>> {
    const keySets = this._table.uniqueKeySets.filter((f) => f.length > 0);
    // (decimal / long parts by value: a stored "1.50" is the key "1.5")
    const exact = this._table.getMetadata().exactFields;
    const rowTuples = rows.map((row) =>
      keySets.map((fields) => uniqueKeyTuple(row, fields, exact)),
    );
    const used = keySets.map((_, k) => rowTuples.some((t) => t[k] !== undefined));
    if (!used.includes(true)) return new Map();

    const width = keySets.reduce((n, f, k) => n + (used[k] ? f.length : 0), 0);
    const sliceSize = Math.max(1, Math.floor(60000 / width));
    const selectCols = [...new Set(keySets.flat())].map((c) => qi(c)).join(", ");
    const storedTuples = keySets.map(() => new Set<string>());

    for (let offset = 0; offset < rows.length; offset += sliceSize) {
      const end = Math.min(rows.length, offset + sliceSize);
      const clauses: string[] = [];
      const params: unknown[] = [];
      keySets.forEach((fields, k) => {
        if (!used[k]) return;
        const group: Array<Record<string, unknown>> = [];
        for (let i = offset; i < end; i++) {
          if (rowTuples[i]![k] !== undefined) group.push(rows[i]!);
        }
        if (group.length === 0) return;
        const values = (row: Record<string, unknown>) =>
          fields.map((f) => mysqlDialect.toValue(row[f]));
        if (fields.length === 1) {
          clauses.push(`${qi(fields[0]!)} IN (${group.map(() => "?").join(", ")})`);
          for (const row of group) params.push(...values(row));
        } else {
          const tuple = `(${fields.map(() => "?").join(", ")})`;
          clauses.push(
            `(${fields.map((f) => qi(f)).join(", ")}) IN (${group.map(() => tuple).join(", ")})`,
          );
          for (const row of group) params.push(...values(row));
        }
      });
      if (clauses.length === 0) continue;
      const sql = `SELECT ${selectCols} FROM ${quoteTableName(tableName)} WHERE ${clauses.join(" OR ")}`;
      this._log(sql, params);
      const found = await this._exec().all(sql, params);
      for (const doc of found) {
        keySets.forEach((fields, k) => {
          const tuple = uniqueKeyTuple(doc, fields, exact);
          if (tuple !== undefined) storedTuples[k]!.add(tuple);
        });
      }
    }

    const skipped = new Map<number, number>();
    rowTuples.forEach((tuples, i) => {
      const k = tuples.findIndex((t, k) => t !== undefined && storedTuples[k]!.has(t));
      if (k >= 0) skipped.set(i, k);
    });
    return skipped;
  }

  /**
   * Exclusive locks on the stored rows the `skipped` input rows collide with
   * (found by {@link _findStoredKeyConflicts}, so every key exists): `SELECT …
   * FOR UPDATE` by the key set each row collided on — the primary key when it
   * did — ascending, one statement per key set. The keys are the INPUT rows'
   * own (write-form) values, which the pre-check matched exactly; a full
   * unique-key equality on existing records takes record locks only, never a
   * gap lock.
   */
  private async _lockStoredRows(
    tableName: string,
    rows: Array<Record<string, unknown>>,
    skipped: Map<number, number>,
  ): Promise<void> {
    if (skipped.size === 0) return;
    const keySets = this._table.uniqueKeySets.filter((f) => f.length > 0);
    const byKeySet = new Map<number, Map<string, Record<string, unknown>>>();
    for (const [i, k] of skipped) {
      let keyed = byKeySet.get(k);
      if (!keyed) byKeySet.set(k, (keyed = new Map()));
      keyed.set(uniqueKeyTuple(rows[i]!, keySets[k]!)!, rows[i]!);
    }
    for (const [k, keyed] of byKeySet) {
      const fields = keySets[k]!;
      const keyRows = [...keyed.values()];
      const sliceSize = Math.max(1, Math.floor(60000 / fields.length));
      const cols = fields.map((f) => qi(f)).join(", ");
      const tuple = fields.length === 1 ? "?" : `(${fields.map(() => "?").join(", ")})`;
      for (let offset = 0; offset < keyRows.length; offset += sliceSize) {
        const slice = keyRows.slice(offset, offset + sliceSize);
        const params: unknown[] = [];
        for (const row of slice) params.push(...fields.map((f) => mysqlDialect.toValue(row[f])));
        const target = fields.length === 1 ? cols : `(${cols})`;
        const sql = `SELECT ${cols} FROM ${quoteTableName(tableName)} WHERE ${target} IN (${slice.map(() => tuple).join(", ")}) ORDER BY ${cols} FOR UPDATE`;
        this._log(sql, params);
        await this._exec()
          .all(sql, params)
          .catch((error: unknown) => this._mapConstraintError(error));
      }
    }
  }

  /** Input positions of `rows` in ascending primary-key order (input order without a complete key). */
  private _pkOrder(rows: Array<Record<string, unknown>>, at: number[]): number[] {
    const pkCols = this._table.primaryKeys.map((k) => this._table.physicalPath(k));
    if (pkCols.length === 0 || at.length < 2) return at;
    if (at.some((i) => pkCols.some((c) => rows[i]![c] === undefined || rows[i]![c] === null))) {
      return at;
    }
    return at.toSorted((a, b) => {
      for (const c of pkCols) {
        const x = rows[a]![c];
        const y = rows[b]![c];
        if (x === y) continue;
        return (x as number | string | bigint) < (y as number | string | bigint) ? -1 : 1;
      }
      return a - b;
    });
  }

  /**
   * One {@link _idGroups} group. Standalone: optimistic INSERT, then pre-check
   * + survivor INSERT (+ bisect on a race). `mode.precheck`: pre-check (and
   * `mode.lock`: lock the stored conflicts) FIRST, then insert the survivors in
   * primary-key order.
   */
  private async _insertIgnoringGroup(
    tableName: string,
    columns: string[],
    group: TIdGroup,
    step: TIncrementStep,
    mode: TIgnoreMode,
  ): Promise<TDbInsertIgnoreSlot[]> {
    if (!mode.precheck && !mode.lock) {
      const direct = await this._tryInsertGroup(tableName, columns, group, step);
      if (direct) return direct;
      if (group.rows.length === 1) return [null];
    }

    const skipped = await this._findStoredKeyConflicts(tableName, group.rows);
    if (mode.lock) await this._lockStoredRows(tableName, group.rows, skipped);
    // Standalone with nothing known stored (a collation-equal value, or a race): bisect.
    if (skipped.size === 0 && !mode.precheck && !mode.lock) {
      return this._bisectGroup(tableName, columns, group, step);
    }

    const keep = group.rows.map((_, i) => i).filter((i) => !skipped.has(i));
    // Inside a caller transaction the survivors go in by primary key, so two
    // transactions inserting overlapping new keys lock them in the same order.
    const ordered = mode.precheck && !group.generated ? this._pkOrder(group.rows, keep) : keep;
    const inserted = new Map<number, TDbInsertIgnoreSlot>();
    if (ordered.length > 0) {
      const sorted: TIdGroup = {
        rows: ordered.map((i) => group.rows[i]!),
        at: [],
        generated: group.generated,
      };
      let slots = await this._tryInsertGroup(tableName, columns, sorted, step);
      if (slots) {
        slots.forEach((slot, k) => inserted.set(ordered[k]!, slot));
      } else {
        // A race / collation-equal duplicate: resolve in INPUT order, so an
        // earlier row still wins over a later collation-equal one.
        const survivors: TIdGroup = {
          rows: keep.map((i) => group.rows[i]!),
          at: [],
          generated: group.generated,
        };
        slots =
          keep.length === 1 ? [null] : await this._bisectGroup(tableName, columns, survivors, step);
        slots.forEach((slot, k) => inserted.set(keep[k]!, slot));
      }
    }
    return group.rows.map((_, i) => (skipped.has(i) ? null : inserted.get(i)!));
  }

  /** Retries the halves of a group whose one INSERT is known to collide; a lone colliding row is skipped. */
  private async _bisectGroup(
    tableName: string,
    columns: string[],
    group: TIdGroup,
    step: TIncrementStep,
  ): Promise<TDbInsertIgnoreSlot[]> {
    const mid = group.rows.length >> 1;
    const out: TDbInsertIgnoreSlot[] = [];
    for (const rows of [group.rows.slice(0, mid), group.rows.slice(mid)]) {
      const half: TIdGroup = { rows, at: [], generated: group.generated };
      out.push(
        ...((await this._tryInsertGroup(tableName, columns, half, step)) ??
          (rows.length === 1 ? [null] : await this._bisectGroup(tableName, columns, half, step))),
      );
    }
    return out;
  }

  /** ONE INSERT of a group's rows; `undefined` on a duplicate key (errno 1062 / 1586). */
  private async _tryInsertGroup(
    tableName: string,
    columns: string[],
    group: TIdGroup,
    step: TIncrementStep,
  ): Promise<TDbInsertIgnoreSlot[] | undefined> {
    const { sql, params } = this._insertSql.buildMany(tableName, group.rows, columns);
    this._log(sql, params);
    try {
      const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
      return (await this._groupInsertedIds(group, result.insertId, step)).map((insertedId) => ({
        insertedId,
      }));
    } catch (error) {
      if (!isConflict(error)) throw error;
      // A generated id colliding on PRIMARY (an exhausted AUTO_INCREMENT) is no
      // row-level conflict: the row carried no key, so skipping it would lose data.
      if (group.generated && error.hint?.primaryKey === true) throw error;
      return undefined;
    }
  }

  // ── CRUD: Read ────────────────────────────────────────────────────────────

  async findOne(query: DbQuery): Promise<Record<string, unknown> | null> {
    const where = buildWhere(query.filter);
    const controls = { ...query.controls, $limit: 1 };
    const { sql, params } = buildSelect(
      this._readSource(query, "rows"),
      where,
      controls,
      query.lock,
    );
    this._log(sql, params);
    // Contention (a locking read's NOWAIT / lock wait timeout / deadlock) → retryable DbError
    return this._exec()
      .get(sql, params)
      .catch((error: unknown) => this._mapConstraintError(error));
  }

  async findMany(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    const where = buildWhere(query.filter);
    const { sql, params } = buildSelect(
      this._readSource(query, "rows"),
      where,
      query.controls,
      query.lock,
    );
    this._log(sql, params);
    return this._exec()
      .all(sql, params)
      .catch((error: unknown) => this._mapConstraintError(error));
  }

  /**
   * `$skip` / `$limit` per partition in one statement: a `ROW_NUMBER()`
   * window over `partitionBy` (the generic `$with` loader's per-parent page).
   */
  override async findManyPerPartition(
    query: DbQuery,
    partitionBy: readonly string[],
  ): Promise<Array<Record<string, unknown>>> {
    const where = buildWhere(query.filter);
    const { sql, params } = buildPartitionedSelect(
      mysqlDialect,
      this._readSource(query, "rows", partitionBy),
      where,
      query.controls,
      partitionBy,
    );
    this._log(sql, params);
    return stripPartitionRowNumber(
      await this._wrapConstraintError(() => this._exec().all(sql, params)),
    );
  }

  async count(query: DbQuery): Promise<number> {
    const where = buildWhere(query.filter);
    const source = this._readSource(query, "count");
    const sql = `SELECT ${fromSourceHint(source)}COUNT(*) as cnt FROM ${fromSourceSql(mysqlDialect, source)} WHERE ${where.sql}`;
    this._log(sql, where.params);
    const row = await this._wrapConstraintError(() =>
      this._exec().get<{ cnt: number }>(sql, where.params),
    );
    return row?.cnt ?? 0;
  }

  async aggregate(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    // Grouped-search contract: see `resolveAggregateSearch`. `_buildSearchWhere`
    // is the leaf path's own predicate builder — it contributes a WHERE fragment
    // only, which the row query and the `$count` subquery then share.
    const search = resolveAggregateSearch(query.controls);
    const where = search
      ? this._buildSearchWhere(search.text, query, search.indexName)
      : buildWhere(query.filter);
    // A grouped search reads the search index of the view's own name
    const tableName = search ? this.resolveTableName() : this._readSource(query, "aggregate");
    // (both levels of a two-level aggregate may bucket)
    for (const select of [query.controls.$select, query.controls.$from?.$select]) {
      for (const bucket of select?.buckets ?? []) {
        await this._ensureBucketZone(bucket.tz);
      }
    }

    if (query.controls.$count) {
      const { sql, params } = buildAggregateCount(tableName, where, query.controls);
      this._log(sql, params);
      const row = await mapQueryErrors(
        mysqlDialect,
        () => this._exec().get<{ count: number }>(sql, params),
        query.controls,
      );
      return [{ count: row?.count ?? 0 }];
    }

    const { sql, params } = buildAggregateSelect(tableName, where, query.controls);
    this._log(sql, params);
    return mapQueryErrors(mysqlDialect, () => this._exec().all(sql, params), query.controls);
  }

  /**
   * Verifies that `CONVERT_TZ` can convert to a calendar bucket's zone before
   * any bucket SQL runs — MySQL never fails loudly here: it returns NULL when
   * the time zone tables are not loaded (or lack the zone) and its input
   * unchanged outside its supported range (before 8.0.28 that range ends in
   * 2038). One probe ({@link TZ_PROBE_SQL}) detects both and raises
   * `BUCKET_TZ_UNAVAILABLE` with the fix. `UTC` needs no probe — its
   * expression skips `CONVERT_TZ`. Successes are cached per driver.
   */
  private async _ensureBucketZone(tz: string): Promise<void> {
    if (tz === "UTC" || convertibleZones.get(this.driver)?.has(tz)) {
      return;
    }
    this._log(TZ_PROBE_SQL, [tz]);
    const row = await this._exec().get<{ missing: unknown; shift: unknown }>(TZ_PROBE_SQL, [tz]);
    let problem: string | undefined;
    if (!row || Number(row.missing) !== 0) {
      problem =
        "its time zone tables are not loaded or lack this zone — load them with mysql_tzinfo_to_sql";
    } else if (Number(row.shift) !== 60) {
      problem =
        "its CONVERT_TZ does not convert instants after 2038 — MySQL 8.0.28 or later (64-bit) is required";
    }
    if (problem) {
      throw bucketTimeZoneUnavailable(`MySQL cannot convert to time zone "${tz}": ${problem}`);
    }
    let zones = convertibleZones.get(this.driver);
    if (!zones) {
      zones = new Set();
      convertibleZones.set(this.driver, zones);
    }
    zones.add(tz);
  }

  // ── CRUD: Update ──────────────────────────────────────────────────────────

  /**
   * The WHERE of an UPDATE / DELETE on this table. MySQL rejects a statement
   * whose WHERE reads the mutated table in a subquery (error 1093,
   * `ER_UPDATE_TABLE_USED`) — what a relational predicate (`$some` / `$none`)
   * does when its target or junction table, at any nesting level, is this
   * table (a self relation such as `parent`). Such a filter is re-keyed on the
   * primary key through a materialized derived table:
   *
   * ```sql
   * WHERE (<pk…>) IN (SELECT * FROM (SELECT DISTINCT <pk…> FROM t WHERE <where>) AS `_rfm`)
   * ```
   *
   * `DISTINCT` keeps the optimizer from merging the derived table back into
   * the statement. The parts of the filter that do not read the table stand
   * outside of it too: at READ COMMITTED the subquery reads without waiting, so
   * a row that gets another owner meanwhile has to be checked again when it is
   * locked. Every other filter renders as-is.
   */
  private _mutationWhere(filter: FilterExpr): TSqlFragment {
    const where = buildWhere(filter);
    if (!this._filterReadsOwnTable(filter)) {
      return where;
    }
    const tableName = this.resolveTableName();
    const keys = this._table.primaryKeys.map((key) => this._table.physicalPath(key));
    if (keys.length === 0) {
      throw new DbError("REL_FILTER_NOT_SUPPORTED", [
        {
          path: "",
          message:
            "MySQL cannot update or delete by a relational predicate that reads the table itself when the table has no primary key",
        },
      ]);
    }
    const cols = keys.map((key) => qi(key)).join(", ");
    const keyExpr = keys.length === 1 ? cols : `(${cols})`;
    const parts = conjuncts(filter).filter((part) => !this._filterReadsOwnTable(part));
    const own = parts.length > 0 ? buildWhere({ $and: parts } as FilterExpr) : undefined;
    return {
      sql: `${own ? `${own.sql} AND ` : ""}${keyExpr} IN (SELECT * FROM (SELECT DISTINCT ${cols} FROM ${quoteTableName(tableName)} WHERE ${where.sql}) AS ${qi("_rfm")})`,
      params: own ? [...own.params, ...where.params] : where.params,
    };
  }

  /** `true` when a relational predicate of `filter` (nested ones included) reads this table. */
  private _filterReadsOwnTable(filter: FilterExpr): boolean {
    if (!containsRelationFilter(filter)) {
      return false;
    }
    const own = this.resolveTableName();
    let hit = false;
    forEachResolvedRelation(filter, (node) => {
      if (node.target.table === own || node.junction?.table === own) {
        hit = true;
      }
    });
    return hit;
  }

  // oxlint-disable-next-line max-params
  async updateOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    expectedVersion?: number,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    // MySQL supports native UPDATE ... LIMIT 1
    const where = this._mutationWhere(filter);
    const versionColumn = this._versionColumnFor(opts, expectedVersion);
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      data,
      where,
      1,
      ops,
      versionColumn,
      expectedVersion,
    );
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    // `affectedRows` counts MATCHED rows (mysql2's default FOUND_ROWS flag); `changedRows`
    // may be lower for a version-exempt patch writing unchanged values (no bump forces a change).
    return { matchedCount: result.affectedRows, modifiedCount: result.changedRows };
  }

  /** Native `UPDATE/DELETE … ORDER BY … LIMIT n`. */
  override supportsWriteLimit(): boolean {
    return true;
  }

  /** The `ORDER BY … LIMIT` scan locks as it goes and skips rows gone meanwhile. */
  override writeLimitIsAtomic(): boolean {
    return true;
  }

  async updateMany(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const where = this._mutationWhere(filter);
    const versionColumn = this._versionColumnFor(opts);
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      data,
      where,
      writeLimitClause(opts?.limit),
      ops,
      versionColumn,
    );
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    return { matchedCount: result.affectedRows, modifiedCount: result.changedRows };
  }

  // ── CRUD: Replace ─────────────────────────────────────────────────────────

  override supportsReplaceKeep(): boolean {
    return true;
  }

  async replaceOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    expectedVersion?: number,
    opts?: TDbReplaceOptions,
  ): Promise<TDbUpdateResult> {
    // Use UPDATE instead of DELETE+INSERT to avoid triggering CASCADE deletes.
    // Full replace: every column is assigned — omitted ones
    // become NULL, native function defaults (`now` / `increment`) re-apply
    // their DDL DEFAULT — matching the document adapters' whole-row replace
    // instead of silently merging with the old row.
    const where = this._mutationWhere(filter);
    const versionColumn = this._table.versionColumnPhysical;
    const full = fillReplacePayload(data, this._replaceColumns(), versionColumn, [
      ...this._table.onUpdateIncPhysical,
      ...(opts?.keep ?? []),
    ]);
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      full,
      where,
      1,
      this._onUpdateIncOps(),
      versionColumn,
      expectedVersion,
    );
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    return { matchedCount: result.affectedRows, modifiedCount: result.changedRows };
  }

  /** The columns a full replace assigns (`replaceColumnsFor`), built once per table. */
  private _replaceColumns(): ReturnType<typeof replaceColumnsFor> {
    const src = this._table.fieldDescriptors;
    let memo = this._replaceColumnsMemo;
    if (memo?.src !== src) {
      memo = this._replaceColumnsMemo = {
        src,
        cols: replaceColumnsFor(src, this.nativeDefaultFns()),
      };
    }
    return memo.cols;
  }

  async replaceMany(filter: FilterExpr, data: Record<string, unknown>): Promise<TDbUpdateResult> {
    const where = this._mutationWhere(filter);
    const versionColumn = this._table.versionColumnPhysical;
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      data,
      where,
      undefined,
      this._onUpdateIncOps(),
      versionColumn,
    );
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    return { matchedCount: result.affectedRows, modifiedCount: result.changedRows };
  }

  // ── CRUD: Delete ──────────────────────────────────────────────────────────

  async deleteOne(filter: FilterExpr): Promise<TDbDeleteResult> {
    // MySQL supports native DELETE ... LIMIT 1
    const where = this._mutationWhere(filter);
    const { sql, params } = buildDelete(this.resolveTableName(), where, 1);
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    return { deletedCount: result.affectedRows };
  }

  async deleteMany(filter: FilterExpr, opts?: TDbDeleteManyOptions): Promise<TDbDeleteResult> {
    const where = this._mutationWhere(filter);
    const { sql, params } = buildDelete(
      this.resolveTableName(),
      where,
      writeLimitClause(opts?.limit),
    );
    this._log(sql, params);
    const result = await this._wrapConstraintError(() => this._exec().run(sql, params));
    return { deletedCount: result.affectedRows };
  }

  // ── Schema ────────────────────────────────────────────────────────────────

  async prepareTypeMapper(): Promise<void> {
    await this._warnSessionSettings();
    if (this._supportsVector === undefined && this._vectorFields.size > 0) {
      await this._detectVectorSupport();
    }
  }

  async ensureTable(opts?: TEnsureTableOptions): Promise<void> {
    // Detect vector support lazily on first schema operation
    await this.prepareTypeMapper();
    // Structural check (never `instanceof`): a bundle may carry two copies of
    // @atscript/db, and a false `instanceof` would create an empty table here.
    if (this._table.isView) {
      return this._ensureView();
    }
    const sql = buildCreateTable(
      this.resolveTableName(),
      this._table.fieldDescriptors,
      this._table.foreignKeys,
      this._tableOptions(opts),
    );
    this._log(sql);
    await this._exec().exec(sql);
  }

  /** The table's collation: `@db.mysql.collate`, else the charset's default one (`utf8mb4_unicode_ci` for `utf8mb4`). */
  private _tableCollation(): string | undefined {
    return this._collation ?? mysqlDefaultCollation(this._charset);
  }

  /**
   * Foreign-key column path → the referenced table's character set and
   * collation, where they differ from this table's (see
   * `mysqlColumnCharset`). Warns about a foreign-key column whose own
   * `@db.mysql.charset` / collation is replaced by the referenced column's.
   */
  private _keyTableCharsets(): ReadonlyMap<string, TMysqlCharset> {
    return (this._keyTableCharsetsMemo ??= this._buildKeyTableCharsets());
  }

  private _buildKeyTableCharsets(): ReadonlyMap<string, TMysqlCharset> {
    const out = new Map<string, TMysqlCharset>();
    const own = `${this._charset}\0${this._tableCollation() ?? ""}`.toLowerCase();
    for (const fk of this._table.foreignKeys.values()) {
      const meta = fk.targetTypeRef?.()?.metadata;
      const declaredCollation = meta?.get("db.mysql.collate") as string | undefined;
      // A collation's name starts with its character set (`latin1_bin`)
      const charset =
        (meta?.get("db.mysql.charset") as string | undefined) ??
        declaredCollation?.split("_")[0] ??
        "utf8mb4";
      const collation = declaredCollation ?? mysqlDefaultCollation(charset);
      if (`${charset}\0${collation ?? ""}`.toLowerCase() === own) continue;
      for (const path of fk.fields) out.set(path, { charset, collation });
    }
    for (const field of this._table.fieldDescriptors) {
      const target = field.fkTargetField;
      if (!target) continue;
      const mine = declaredCharsetCollation(field);
      if (mine.some(Boolean) && mine.join("\0") !== declaredCharsetCollation(target).join("\0")) {
        this.logger.warn?.(
          `[mysql] "${this._table.tableName}.${field.path}": its own character set / collation is not used — a foreign-key column takes the referenced column's ("${target.path}"), as MySQL requires`,
        );
      }
    }
    return out;
  }

  /**
   * The key-length prefix an index needs on `field`'s column: a function of
   * its MAPPED type and its character set (`mysqlColumnCharset`, else the
   * table's).
   */
  private _indexPrefix(field: TDbFieldMeta): number | undefined {
    const charset = mysqlColumnCharset(field, {
      charsetFields: this._charsetFields,
      keyTableCharsets: this._keyTableCharsets(),
    });
    return mysqlIndexPrefix(this.typeMapper(field), mysqlBytesPerChar(charset ?? this._charset));
  }

  /** The CREATE TABLE options (engine/charset/collation/increment/ON UPDATE/type mapper). */
  private _tableOptions(opts?: TEnsureTableOptions): TMysqlTableOptions {
    return {
      engine: this._engine,
      charset: this._charset,
      collation: this._tableCollation(),
      autoIncrementStart: this._autoIncrementStart,
      incrementFields: this._incrementFields,
      onUpdateFields: this._onUpdateFields,
      charsetFields: this._charsetFields,
      keyTableCharsets: this._keyTableCharsets(),
      typeMapper: (field) => this.typeMapper(field),
      deferForeignKeysTo: opts?.deferForeignKeysTo,
    };
  }

  /** The shared column-definition context for ADD/MODIFY statements. */
  private _columnCtx(purpose: TMysqlColumnContext["purpose"]): TMysqlColumnContext {
    return {
      incrementFields: this._incrementFields,
      onUpdateFields: this._onUpdateFields,
      charsetFields: this._charsetFields,
      keyTableCharsets: this._keyTableCharsets(),
      typeMapper: (field) => this.typeMapper(field),
      purpose,
    };
  }

  // ── Schema sync primitives ─────────────────────────────

  /** The quoted table `tableName` of the adapter's schema, or the adapter's own. */
  private _quotedTable(tableName?: string): string {
    return tableName ? this._qualify(tableName) : quoteTableName(this.resolveTableName());
  }

  async hasRows(tableName?: string): Promise<boolean> {
    const sql = `SELECT EXISTS(SELECT 1 FROM ${this._quotedTable(tableName)}) AS present`;
    this._log(sql);
    const row = await this._exec().get<{ present: number | boolean }>(sql, []);
    return Boolean(Number(row?.present ?? 0));
  }

  async countKeyViolations(columns: readonly string[], tableName?: string): Promise<number> {
    const sql = buildKeyViolationCount(mysqlDialect, this._quotedTable(tableName), columns);
    this._log(sql);
    const row = await this._exec().get<{ violations: number | string }>(sql, []);
    return Number(row?.violations ?? 0);
  }

  /** Live foreign keys referencing `tableName` (any table of the schema). */
  async getReferencingForeignKeys(
    tableName: string,
    schema?: string,
  ): Promise<TReferencingForeignKey[]> {
    const rows = await this._exec().all<{
      TABLE_NAME: string;
      CONSTRAINT_NAME: string;
      COLUMN_NAME: string;
      REFERENCED_COLUMN_NAME: string;
    }>(
      `SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_COLUMN_NAME
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE REFERENCED_TABLE_NAME = ? AND REFERENCED_TABLE_SCHEMA = COALESCE(?, DATABASE())
       ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      [tableName, schema ?? this._schema],
    );
    const byConstraint = new Map<string, TReferencingForeignKey>();
    for (const r of rows) {
      const key = `${r.TABLE_NAME}\0${r.CONSTRAINT_NAME}`;
      let fk = byConstraint.get(key);
      if (!fk) {
        fk = { table: r.TABLE_NAME, fields: [], targetFields: [] };
        byConstraint.set(key, fk);
      }
      fk.fields.push(r.COLUMN_NAME);
      fk.targetFields.push(r.REFERENCED_COLUMN_NAME);
    }
    return [...byConstraint.values()];
  }

  async getObjectKind(name: string, schema?: string): Promise<TDbObjectKind | undefined> {
    const row = await this._exec().get<{ TABLE_TYPE: string }>(
      `SELECT TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())`,
      [name, schema ?? this._schema],
    );
    if (!row) {
      return undefined;
    }
    return row.TABLE_TYPE.toUpperCase() === "VIEW" ? "view" : "table";
  }

  /**
   * One `ALTER TABLE … [MODIFY …,] DROP PRIMARY KEY, ADD PRIMARY KEY (…)`
   * statement (atomic). The sole owner of the columns entering the key:
   * `syncColumns` adds them without AUTO_INCREMENT and skips their MODIFYs
   * while the key change is pending, and this statement re-declares each of
   * them in full (AUTO_INCREMENT when the model declares increment, explicit
   * NOT NULL) together with the key swap — so an AUTO_INCREMENT column never
   * exists without a key (ER 1075), in safe mode or otherwise. A demoted key
   * column loses AUTO_INCREMENT in the same statement (pre-flight guarantees
   * its model no longer declares increment). Called on an empty table or one
   * whose rows satisfy the new key (`countKeyViolations`).
   */
  async rebuildPrimaryKey(change: TPrimaryKeyChange): Promise<void> {
    const fields = new Map(this._table.fieldDescriptors.map((f) => [f.physicalName, f]));
    const to = new Set(change.to);
    const clauses: string[] = [];

    for (const name of change.to) {
      const field = fields.get(name);
      if (field) {
        clauses.push(
          `MODIFY COLUMN ${buildColumnDefinition(field, this._columnCtx("modify")).def}`,
        );
      }
    }

    if (change.from.length > 0) {
      // Changes `syncColumns` left to this statement for columns leaving the
      // key (one cannot become TEXT while still keyed, ER 1170).
      const leaving = this._leavingKeyColumns;
      this._leavingKeyColumns = new Map();
      for (const field of leaving.values()) {
        if (!to.has(field.physicalName) && !this._epochAfterRekey.has(field.physicalName)) {
          clauses.push(
            `MODIFY COLUMN ${buildColumnDefinition(field, this._columnCtx("modify")).def}`,
          );
        }
      }
      const placeholders = change.from.map(() => "?").join(", ");
      const live = await this._exec().all<{
        COLUMN_NAME: string;
        COLUMN_TYPE: string;
        EXTRA: string;
      }>(
        `SELECT COLUMN_NAME, COLUMN_TYPE, EXTRA FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())
           AND COLUMN_NAME IN (${placeholders})`,
        [this._table.tableName, this._schema, ...change.from],
      );
      for (const col of live) {
        if (
          to.has(col.COLUMN_NAME) ||
          leaving.has(col.COLUMN_NAME) ||
          !/auto_increment/i.test(col.EXTRA ?? "")
        ) {
          continue;
        }
        const field = fields.get(col.COLUMN_NAME);
        // A demoted column that left the model is dropped right after the
        // swap — re-declare it from its live type, minus AUTO_INCREMENT.
        const def = field
          ? buildColumnDefinition(field, this._columnCtx("modify")).def
          : `${qi(col.COLUMN_NAME)} ${col.COLUMN_TYPE.toUpperCase()} NOT NULL`;
        clauses.push(`MODIFY COLUMN ${def}`);
      }
      clauses.push("DROP PRIMARY KEY");
    }

    if (change.to.length > 0) {
      clauses.push(`ADD PRIMARY KEY (${change.to.map((c) => qi(c)).join(", ")})`);
    }
    const epochAfter = this._epochAfterRekey;
    this._epochAfterRekey = new Map();
    if (clauses.length === 0 && epochAfter.size === 0) {
      return;
    }
    const tableName = this.resolveTableName();
    const ddl = `ALTER TABLE ${quoteTableName(tableName)} ${clauses.join(", ")}`;
    await this._withStrictSession(async (conn) => {
      if (clauses.length > 0) {
        this._log(ddl);
        await conn.exec(ddl);
      }
      // Columns that left the key, now droppable: epoch ms → TIMESTAMP.
      for (const { field, fromText } of epochAfter.values()) {
        await this._migrateEpochColumnToTemporal(
          conn,
          tableName,
          field,
          this.typeMapper(field),
          fromText,
        );
      }
    });
  }

  private async _ensureView(): Promise<void> {
    const view = this._table as AtscriptDbView;
    const sql = buildCreateView(
      this.resolveTableName(),
      view.viewPlan,
      view.getViewColumnMappings(),
      (ref) => view.resolveFieldRef(ref, qi),
    );
    this._log(sql);
    await this._exec().exec(sql);
  }

  /**
   * INFORMATION_SCHEMA reports a 4-byte character (an emoji) of a literal
   * default as `?` — the column stores it intact. In an expression default
   * MariaDB reports a `?` per byte, MySQL the character.
   */
  override reportedDefault(desired: string, field: TDbFieldMeta): string {
    const mark = needsExpressionDefault(this.typeMapper(field)) ? "????" : "?";
    return desired.replace(/[\u{10000}-\u{10FFFF}]/gu, mark);
  }

  async getExistingColumns(): Promise<TExistingColumn[]> {
    return this.getExistingColumnsForTable(this._table.tableName);
  }

  async getExistingColumnsForTable(tableName: string): Promise<TExistingColumn[]> {
    return this._readColumns(this._exec(), tableName);
  }

  /** Live columns of `tableName`, read through `exec` (a held connection, or the pool). */
  private async _readColumns(
    exec: Pick<TMysqlDriver, "all">,
    tableName: string,
  ): Promise<TExistingColumn[]> {
    // `COLUMN_KEY = 'PRI'` also flags the first NOT NULL UNIQUE index of a
    // table WITHOUT a primary key (documented SHOW COLUMNS behaviour) — the
    // PRIMARY constraint (KEY_COLUMN_USAGE) is the only trustworthy source,
    // joined in so introspection is one round trip per table.
    const rows = await exec.all<{
      COLUMN_NAME: string;
      COLUMN_TYPE: string;
      IS_NULLABLE: string;
      COLUMN_DEFAULT: string | null;
      COLLATION_NAME: string | null;
      SRS_ID: number | null;
      EXTRA: string | null;
      IS_MARIADB: number | null;
      IS_PK: number | boolean | null;
    }>(
      `SELECT c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.COLLATION_NAME, c.EXTRA,
              /*!80003 c.SRS_ID */ /*M! NULL */ AS SRS_ID, ${IS_MARIADB},
              (k.COLUMN_NAME IS NOT NULL) AS IS_PK
       FROM INFORMATION_SCHEMA.COLUMNS c
       LEFT JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
         ON k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME
        AND k.COLUMN_NAME = c.COLUMN_NAME AND k.CONSTRAINT_NAME = 'PRIMARY'
       WHERE c.TABLE_NAME = ? AND c.TABLE_SCHEMA = COALESCE(?, DATABASE())
       ORDER BY c.ORDINAL_POSITION`,
      [tableName, this._schema],
    );
    const mariaDbTypes = rows[0]?.IS_MARIADB
      ? await this._mariaDbTypes(exec, tableName, rows)
      : undefined;
    return rows.map((r) => {
      const type = mariaDbTypes?.get(r.COLUMN_NAME) ?? r.COLUMN_TYPE.toUpperCase();
      const column: TExistingColumn = {
        name: r.COLUMN_NAME,
        // Geometry columns report SRID separately (COLUMN_TYPE is just "point") —
        // fold it back in to match `mysqlTypeFromField` ("POINT SRID 4326").
        type: r.SRS_ID == null ? type : `${type} SRID ${r.SRS_ID}`,
        notnull: r.IS_NULLABLE === "NO",
        pk: Boolean(Number(r.IS_PK ?? 0)),
        dflt_value: normalizeMysqlDefault(r.COLUMN_DEFAULT, r.EXTRA, r.IS_MARIADB),
        collation: r.COLLATION_NAME ?? undefined,
      };
      // `VIRTUAL GENERATED` / `STORED GENERATED` (MySQL and MariaDB) — not
      // `DEFAULT_GENERATED`, which marks an expression default.
      if (/\b(VIRTUAL|STORED) GENERATED\b/i.test(r.EXTRA ?? "")) {
        column.generated = true;
      }
      return column;
    });
  }

  /**
   * Column → type in the words of the DDL, where MariaDB's `COLUMN_TYPE` differs: a display
   * width (`int(11)`), `JSON`, which is `LONGTEXT CHECK (json_valid(col))` there, and the SRID
   * of a geometry column.
   */
  private async _mariaDbTypes(
    exec: Pick<TMysqlDriver, "all">,
    tableName: string,
    columns: ReadonlyArray<{ COLUMN_NAME: string; COLUMN_TYPE: string }>,
  ): Promise<Map<string, string>> {
    const types = new Map<string, string>();
    const table = [tableName, this._schema];
    const checks = await exec.all<{ CHECK_CLAUSE: string }>(
      `SELECT CHECK_CLAUSE FROM INFORMATION_SCHEMA.CHECK_CONSTRAINTS
       WHERE TABLE_NAME = ? AND CONSTRAINT_SCHEMA = COALESCE(?, DATABASE())`,
      table,
    );
    const clauses = new Set(checks.map((c) => c.CHECK_CLAUSE));
    for (const { COLUMN_NAME: name, COLUMN_TYPE: type } of columns) {
      if (clauses.has(`json_valid(${qi(name)})`)) types.set(name, "JSON");
      // TINYINT(1) is a boolean on MySQL too
      else if (type !== "tinyint(1)") {
        types.set(name, type.toUpperCase().replace(/^(\w*INT|YEAR)\(\d+\)/, "$1"));
      }
    }
    if (columns.some((c) => GEOMETRY_RE.test(c.COLUMN_TYPE))) {
      const srids = await exec.all<{ name: string; srid: number }>(
        `SELECT G_GEOMETRY_COLUMN AS name, SRID AS srid FROM INFORMATION_SCHEMA.GEOMETRY_COLUMNS
         WHERE G_TABLE_NAME = ? AND G_TABLE_SCHEMA = COALESCE(?, DATABASE())`,
        table,
      );
      for (const { name, srid } of srids) {
        if (Number(srid) !== 0) types.set(name, `${types.get(name)} SRID ${srid}`);
      }
    }
    return types;
  }

  /** The default collation, `utf8mb4_unicode_ci`, ignores case and accents. */
  override readonly comparesTextExactly = false;

  /** Of the collations of MySQL only the `_bin` ones tell every two texts apart. */
  override declaresExactText(field: TAtscriptAnnotatedType): boolean | undefined {
    const native = field.metadata.get("db.mysql.collate" as never) as string | undefined;
    return native === undefined
      ? super.declaresExactText(field)
      : /(^|_)(bin|binary)$/i.test(native);
  }

  override columnCollation(field: TDbFieldMeta): string | undefined {
    const { collateClause } = mysqlColumnCharsetClauses(
      field,
      this.typeMapper(field),
      this._columnCtx("modify"),
    );
    // (the server reports the set `utf8` as `utf8mb3`)
    return /COLLATE\s+`?(\w+)`?/i.exec(collateClause)?.[1]?.replace(/^utf8_/i, "utf8mb3_");
  }

  async syncColumns(diff: TColumnDiff): Promise<TSyncColumnResult> {
    // One strict-mode connection: a MODIFY or backfill whose values do not
    // convert fails instead of being coerced (see `_withStrictSession`).
    return this._withStrictSession(async (conn) => {
      const tableName = this.resolveTableName();
      const added: string[] = [];
      const renamed: string[] = [];
      const keyChange = diff.primaryKeyChanged;
      const entering = new Set(keyChange?.to ?? []);
      const leaving = new Set(keyChange?.from.filter((c) => !entering.has(c)) ?? []);

      // An epoch-ms column converted through a temp column is dropped and
      // re-added: refused, before any DDL, for a column keyed before and after.
      for (const { field, existingType } of diff.typeChanged ?? []) {
        const name = field.physicalName;
        const keyed = keyChange
          ? keyChange.from.includes(name) && entering.has(name)
          : field.isPrimaryKey;
        if (keyed && epochSource(field, existingType) !== undefined) {
          throw new Error(
            `Cannot convert primary-key column "${name}" from epoch milliseconds to ${this.typeMapper(field)} — migrate it manually.`,
          );
        }
      }

      // Renames first
      for (const { field, oldName } of diff.renamed ?? []) {
        const ddl = `ALTER TABLE ${quoteTableName(tableName)} RENAME COLUMN ${qi(oldName)} TO ${qi(field.physicalName)}`;
        this._log(ddl);
        await conn.exec(ddl);
        renamed.push(field.physicalName);
      }

      const quotedTable = quoteTableName(tableName);

      // Adds — a required column without a model default gets an invented type
      // default so existing rows are filled, then loses it again immediately:
      // the live column must end in the canonical "no default" state or the
      // next diff would try to remove a default the adapter itself invented.
      // An increment column is added WITHOUT AUTO_INCREMENT (it would need a key
      // in the same statement) — the primary-key rebuild declares it.
      for (const field of diff.added) {
        if (field.defaultValue?.kind === "fn" && field.defaultValue.fn === "uuid") {
          // An ADD with DEFAULT (UUID()) is refused (ER 1674, unsafe for the binary log): added
          // empty, filled, then declared
          const bare = { ...field, optional: true, defaultValue: undefined };
          const col = qi(field.physicalName);
          const run = async (change: string) => {
            this._log(change);
            await conn.exec(change);
          };
          await run(
            `ALTER TABLE ${quotedTable} ADD COLUMN ${buildColumnDefinition(bare, this._columnCtx("add")).def}`,
          );
          try {
            await run(`UPDATE ${quotedTable} SET ${col} = UUID()`);
            await run(
              `ALTER TABLE ${quotedTable} MODIFY COLUMN ${buildColumnDefinition(field, this._columnCtx("modify")).def}`,
            );
          } catch (error) {
            // The next run would take a column that stays, empty, as done
            await run(`ALTER TABLE ${quotedTable} DROP COLUMN ${col}`).catch(() => undefined);
            throw error;
          }
          added.push(field.physicalName);
          continue;
        }
        const { def, inventedDefault } = buildColumnDefinition(field, this._columnCtx("add"));
        const ddl = `ALTER TABLE ${quotedTable} ADD COLUMN ${def}`;
        this._log(ddl);
        await conn.exec(ddl);
        if (inventedDefault) {
          const drop = `ALTER TABLE ${quotedTable} ALTER COLUMN ${qi(field.physicalName)} DROP DEFAULT`;
          this._log(drop);
          await conn.exec(drop);
        }
        added.push(field.physicalName);
      }

      // Modifications — type, nullability and default changes on one column
      // collapse into ONE `MODIFY COLUMN <full definition>` (the definition
      // carries DEFAULT / COLLATE / ON UPDATE / AUTO_INCREMENT, so nothing is
      // silently reset by a partial MODIFY). Columns entering or leaving a
      // pending primary key are left to `rebuildPrimaryKey`, which re-declares
      // them in the swap statement (an entering AUTO_INCREMENT needs the key in
      // the same statement; a leaving column cannot become TEXT while still
      // keyed). A derived column never appears in these lists — its drift is a
      // derived rebuild (`TColumnDiff.derivedChanged`), drop + add.
      this._leavingKeyColumns = new Map();
      this._epochAfterRekey = new Map();
      const rekeyed = (field: TDbFieldMeta): boolean => {
        if (leaving.has(field.physicalName)) {
          this._leavingKeyColumns.set(field.physicalName, field);
          return true;
        }
        return entering.has(field.physicalName);
      };
      const modified = new Map<string, TDbFieldMeta>();
      // MySQL refuses to change the type of a column a live foreign key uses,
      // on either side (ER 1832 / 1833 / 3780): those constraints are dropped
      // around the MODIFYs (see `_withForeignKeysLifted`).
      const retyped: TDbFieldMeta[] = [];
      for (const { field, existingType } of diff.typeChanged ?? []) {
        const epoch = epochSource(field, existingType);
        if (epoch) {
          // epoch ms → TIMESTAMP / DATETIME (a field gaining `@db.default.now`,
          // e.g. `number.timestamp.created` since 0.1.155, also from the text
          // column of a `number.timestamp.created | null`). MODIFY would read
          // the number as YYYYMMDDhhmmss — go through a temp column. A column
          // entering the key is not keyed yet: converted now, the swap keeps
          // its type; one leaving it is converted after the swap.
          if (leaving.has(field.physicalName)) {
            this._epochAfterRekey.set(field.physicalName, { field, fromText: epoch.fromText });
          } else {
            await this._migrateEpochColumnToTemporal(
              conn,
              tableName,
              field,
              this.typeMapper(field),
              epoch.fromText,
            );
          }
          continue;
        }
        if (rekeyed(field)) {
          continue;
        }
        const sqlType = this.typeMapper(field);
        if (field.isGeoPoint && !field.encrypted && sqlType.startsWith("POINT")) {
          // v1 JSON '[lng, lat]' → native POINT SRID 4326. MODIFY can't convert
          // JSON to geometry — go through a temp column, preserving NULLs.
          await this._migrateJsonColumnToPoint(conn, tableName, field);
          continue;
        }
        modified.set(field.physicalName, field);
        retyped.push(field);
      }
      for (const { field } of diff.nullableChanged ?? []) {
        if (rekeyed(field)) {
          continue;
        }
        if (!field.optional) {
          // NULLs would make the NOT NULL MODIFY fail under strict sql_mode —
          // backfill with the model default (or a type default) first.
          const sqlType = this.typeMapper(field);
          const fallback =
            field.defaultValue?.kind === "value"
              ? mysqlDefaultLiteral(sqlType, field.designType, field.defaultValue.value)
              : mysqlTypeDefault(sqlType, field);
          const backfill = `UPDATE ${quotedTable} SET ${qi(field.physicalName)} = ${fallback} WHERE ${qi(field.physicalName)} IS NULL`;
          this._log(backfill);
          await conn.exec(backfill);
        }
        modified.set(field.physicalName, field);
      }
      for (const { field } of diff.collationChanged ?? []) {
        if (rekeyed(field)) continue;
        modified.set(field.physicalName, field);
        retyped.push(field);
      }
      for (const { field } of diff.defaultChanged ?? []) {
        if (!rekeyed(field)) {
          modified.set(field.physicalName, field);
        }
      }
      await this._dropIndexesOutgrown(conn, [...modified.values()]);
      await this._withForeignKeysLifted(conn, retyped, async () => {
        for (const field of modified.values()) {
          const ddl = `ALTER TABLE ${quotedTable} MODIFY COLUMN ${buildColumnDefinition(field, this._columnCtx("modify")).def}`;
          this._log(ddl);
          await conn.exec(ddl);
        }
      });

      return { added, renamed };
    });
  }

  /**
   * Runs `fn` (the MODIFYs of `fields`) with the live foreign keys over those
   * columns dropped — this table's own and those of any table referencing
   * them, its own included — and re-creates them, as they were, after: also
   * when `fn` throws. Nothing is dropped when a constraint could not be
   * re-created over the new types (see {@link _liftable}): MySQL then refuses
   * the MODIFY as it always did. A constraint that cannot be re-created is
   * named, with its DDL, in the error (after `fn`'s own).
   */
  private async _withForeignKeysLifted(
    conn: TMysqlConnection,
    fields: readonly TDbFieldMeta[],
    fn: () => Promise<void>,
  ): Promise<void> {
    if (fields.length === 0) return fn();
    const found = await this._foreignKeysOver(
      conn,
      fields.map((f) => f.physicalName),
    );
    const followers = found.length > 0 ? await this._liftable(conn, found, fields) : undefined;
    const lifted = followers ? found : [];
    const dropped: TLiveForeignKey[] = [];
    let failure: Error | undefined;
    try {
      for (const fk of lifted) {
        const ddl = `ALTER TABLE ${fk.table} DROP FOREIGN KEY ${qi(fk.name)}`;
        this._log(ddl);
        await conn.exec(ddl);
        dropped.push(fk);
        this.logger.info(
          `[mysql] foreign key ${qi(fk.name)} on ${fk.table} dropped for the type change of ${quoteTableName(this.resolveTableName())}`,
        );
      }
      await fn();
      for (const ddl of followers ?? []) {
        this._log(ddl);
        await conn.exec(ddl);
      }
    } catch (error) {
      failure = error as Error;
    }
    const { lost, restoreError } = await this._restoreForeignKeys(conn, dropped);
    if (lost.length > 0) {
      const named = lost
        .map(
          (fk) =>
            `${qi(fk.name)} on ${fk.table} (re-create it with: ${addForeignKeysSql(fk.table, [fk])})`,
        )
        .join("; ");
      const message = failure
        ? `${failure.message} — and foreign keys not restored: ${named}`
        : `Foreign keys not restored after the type change: ${named}`;
      throw new Error(message, { cause: failure });
    }
    // `fn`'s error wins over a `foreign_key_checks` restore that failed
    if (failure) throw failure;
    if (restoreError) throw restoreError;
  }

  /**
   * Re-creates `fks` (dropped by {@link _withForeignKeysLifted}) — one
   * `ALTER TABLE` per table, with `foreign_key_checks` off on this connection
   * so MySQL adds them in place instead of rebuilding the table (the rows
   * met them before the change). A table whose statement fails has its
   * constraints re-tried one by one. Returns those that could not be
   * re-created (`lost`) and the error of a `foreign_key_checks` restore
   * that failed (`restoreError`; the connection is then closed, not pooled —
   * see {@link withSessionRestore}). Never throws, so the caller can report
   * the lost constraints next to its own failure.
   */
  private async _restoreForeignKeys(
    conn: TMysqlConnection,
    fks: readonly TLiveForeignKey[],
  ): Promise<{ lost: TLiveForeignKey[]; restoreError?: unknown }> {
    if (fks.length === 0) return { lost: [] };
    const byTable = new Map<string, TLiveForeignKey[]>();
    for (const fk of fks) {
      const group = byTable.get(fk.table);
      if (group) group.push(fk);
      else byTable.set(fk.table, [fk]);
    }
    // Re-creates `group` on `table`; MySQL's error when it refuses
    const add = async (table: string, group: readonly TLiveForeignKey[]) => {
      const ddl = addForeignKeysSql(table, group);
      this._log(ddl);
      try {
        await conn.exec(ddl);
      } catch (error) {
        return error as Error;
      }
      for (const fk of group) {
        this.logger.info(`[mysql] foreign key ${qi(fk.name)} on ${fk.table} restored`);
      }
      return undefined;
    };
    const lost: TLiveForeignKey[] = [];
    // Collects its failures in `lost`; never throws
    const recreate = async () => {
      for (const [table, group] of byTable) {
        const error = await add(table, group);
        if (!error) continue;
        for (const fk of group) {
          const single = group.length === 1 ? error : await add(table, [fk]);
          if (single) {
            this.logger.error(
              `[mysql] foreign key ${qi(fk.name)} on ${table} could not be re-created: ${single.message}`,
            );
            lost.push(fk);
          }
        }
      }
    };
    try {
      await conn.exec(
        "SET @atscript_fk_checks = @@SESSION.foreign_key_checks, SESSION foreign_key_checks = 0",
      );
    } catch {
      // The switch only spares MySQL the row check: the constraints are
      // re-created with the checks on (a failure must not leave a dropped
      // constraint dropped)
      await recreate();
      return { lost };
    }
    try {
      await withSessionRestore(
        conn,
        "SET SESSION foreign_key_checks = @atscript_fk_checks",
        recreate,
      );
    } catch (restoreError) {
      return { lost, restoreError };
    }
    return { lost };
  }

  /**
   * Whether every constraint of `fks` can be re-created once `fields` have
   * their new types: each column pair of a constraint that the change touches
   * stays compatible — the new type against the other side's live column (or
   * its new type, on this table): integers of the same type and signedness,
   * `CHAR` / `VARCHAR` either way with the same collation, anything else the
   * same type. Otherwise nothing is lifted (and MySQL refuses the change, as
   * it did before foreign keys were lifted) — a dropped constraint must
   * never be lost to a column outside this run.
   *
   * A string column at the other end whose collation alone differs follows: the result is the
   * statements that give it the new one (`undefined`: not liftable).
   */
  private async _liftable(
    conn: TMysqlConnection,
    fks: readonly TLiveForeignKey[],
    fields: readonly TDbFieldMeta[],
  ): Promise<string[] | undefined> {
    const changed = new Map(fields.map((f) => [f.physicalName, f]));
    const columns = new Set(changed.keys());
    // The two ends of every touched column pair
    const pairs: Array<[TFkEnd, TFkEnd]> = [];
    for (const fk of fks) {
      fk.columns.forEach((column, i) => {
        const { child, parent } = touchedEnds(fk, i, columns);
        if (!child && !parent) return;
        pairs.push([
          { schema: fk.schema, table: fk.tableName, column, ours: child },
          { schema: fk.refSchema, table: fk.refTableName, column: fk.refColumns[i], ours: parent },
        ]);
      });
    }
    // The live columns at the other ends, each once
    const liveEnds = new Map<string, TFkEnd>();
    for (const end of pairs.flat()) if (!end.ours) liveEnds.set(columnKey(end), end);
    const live = [...liveEnds.values()];
    const liveRows =
      live.length === 0
        ? []
        : await conn.all<{
            TABLE_SCHEMA: string;
            TABLE_NAME: string;
            COLUMN_NAME: string;
            COLUMN_TYPE: string;
            COLLATION_NAME: string | null;
            IS_NULLABLE: string;
            COLUMN_DEFAULT: string | null;
            EXTRA: string | null;
            IS_MARIADB: number | null;
            FKS: number | string;
          }>(
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME,
                    IS_NULLABLE, COLUMN_DEFAULT, EXTRA, ${IS_MARIADB},
                    (SELECT COUNT(*) FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
                      WHERE k.REFERENCED_TABLE_NAME IS NOT NULL
                        AND ((k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME)
                          OR (k.REFERENCED_TABLE_SCHEMA = c.TABLE_SCHEMA AND k.REFERENCED_TABLE_NAME = c.TABLE_NAME AND k.REFERENCED_COLUMN_NAME = c.COLUMN_NAME))) AS FKS
             FROM INFORMATION_SCHEMA.COLUMNS c
             WHERE ${live.map(() => "(TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?)").join(" OR ")}`,
            live.flatMap((end) => [end.schema, end.table, end.column]),
          );
    const liveOf = new Map(
      liveRows.map((r) => [
        columnKey({ schema: r.TABLE_SCHEMA, table: r.TABLE_NAME, column: r.COLUMN_NAME }),
        { type: r.COLUMN_TYPE, collation: r.COLLATION_NAME ?? undefined, row: r },
      ]),
    );
    // A collation matters only for a string column of this table's
    const collations = await this._newCollations(conn, [
      ...new Set(
        pairs
          .flat()
          .flatMap((end) => (end.ours ? [changed.get(end.column)!] : []))
          .filter((field) => CHAR_TYPE_RE.test(this.typeMapper(field).trim())),
      ),
    ]);
    const typeOf = (end: TFkEnd) => {
      if (!end.ours) return liveOf.get(columnKey(end));
      const field = changed.get(end.column)!;
      return { type: this.typeMapper(field), collation: collations.get(field.physicalName) };
    };
    const followers = new Map<string, string>();
    for (const [child, parent] of pairs) {
      const a = typeOf(child);
      const b = typeOf(parent);
      if (!a || !b || fkTypeKey(a) !== fkTypeKey(b)) {
        // The constraint must be the only one on the column that follows
        const [end, collation] = child.ours ? [parent, a?.collation] : [child, b?.collation];
        const row = liveOf.get(columnKey(end))?.row;
        if (
          !end.ours &&
          row &&
          collation &&
          Number(row.FKS) === 1 &&
          a &&
          b &&
          fkTypeKey({ ...a, collation }) === fkTypeKey({ ...b, collation })
        ) {
          // MariaDB reports a default as the SQL that sets it
          const literal = row.IS_MARIADB
            ? row.COLUMN_DEFAULT
            : /DEFAULT_GENERATED/i.test(row.EXTRA ?? "")
              ? `(${row.COLUMN_DEFAULT})`
              : `'${(row.COLUMN_DEFAULT ?? "").replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
          followers.set(
            columnKey(end),
            `ALTER TABLE ${qi(end.schema)}.${qi(end.table)} MODIFY COLUMN ${qi(end.column)} ${row.COLUMN_TYPE} COLLATE ${collation}` +
              (row.IS_NULLABLE === "NO" ? " NOT NULL" : "") +
              (row.COLUMN_DEFAULT == null ? "" : ` DEFAULT ${literal}`),
          );
          continue;
        }
        this.logger.warn(
          `[mysql] ${qi(child.table)}.${qi(child.column)} → ${qi(parent.table)}.${qi(parent.column)} would not match after the type change (${a?.type ?? "?"} / ${b?.type ?? "?"}) — its foreign key stays in place, and MySQL decides on the change`,
        );
        return undefined;
      }
    }
    return [...followers.values()];
  }

  /**
   * The collation each of `fields` (string columns) has after its MODIFY:
   * the definition's own `COLLATE`, else the default of its `CHARACTER SET`,
   * else the table's.
   */
  private async _newCollations(
    conn: TMysqlConnection,
    fields: readonly TDbFieldMeta[],
  ): Promise<Map<string, string | undefined>> {
    const out = new Map<string, string | undefined>();
    if (fields.length === 0) return out;
    const ctx = this._columnCtx("modify");
    const charsetDefaults = new Map<string, string | undefined>();
    let tableCollation: string | undefined | null = null;
    for (const field of fields) {
      const { charsetClause, collateClause } = mysqlColumnCharsetClauses(
        field,
        this.typeMapper(field),
        ctx,
      );
      const collate = /COLLATE\s+`?(\w+)`?/i.exec(collateClause)?.[1];
      const charset = /CHARACTER SET\s+`?(\w+)`?/i.exec(charsetClause)?.[1];
      if (collate) {
        out.set(field.physicalName, collate);
      } else if (charset) {
        if (!charsetDefaults.has(charset)) {
          const row = await conn.get<{ COLLATION_NAME: string }>(
            `SELECT COLLATION_NAME FROM INFORMATION_SCHEMA.COLLATIONS
             WHERE CHARACTER_SET_NAME = ? AND IS_DEFAULT = 'Yes'`,
            [charset],
          );
          charsetDefaults.set(charset, row?.COLLATION_NAME);
        }
        out.set(field.physicalName, charsetDefaults.get(charset));
      } else {
        if (tableCollation === null) {
          const row = await conn.get<{ TABLE_COLLATION: string | null }>(
            `SELECT TABLE_COLLATION FROM INFORMATION_SCHEMA.TABLES
             WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())`,
            [this._table.tableName, this._schema],
          );
          tableCollation = row?.TABLE_COLLATION ?? undefined;
        }
        out.set(field.physicalName, tableCollation);
      }
    }
    return out;
  }

  /**
   * The live foreign keys over any of `columns` of this table: its own (by
   * their columns) and those referencing them (by the referenced columns),
   * each with every column, in key order.
   */
  private async _foreignKeysOver(
    conn: TMysqlConnection,
    columns: readonly string[],
  ): Promise<TLiveForeignKey[]> {
    const target = [this._schema, this._table.tableName];
    const rows = await conn.all<{
      TABLE_SCHEMA: string;
      TABLE_NAME: string;
      CONSTRAINT_NAME: string;
      COLUMN_NAME: string;
      REFERENCED_TABLE_SCHEMA: string;
      REFERENCED_TABLE_NAME: string;
      REFERENCED_COLUMN_NAME: string;
      UPDATE_RULE: string;
      DELETE_RULE: string;
      IS_OWN: number | boolean;
      IS_REF: number | boolean;
    }>(
      `SELECT k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME,
              k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
              r.UPDATE_RULE, r.DELETE_RULE,
              (k.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND k.TABLE_NAME = ?) AS IS_OWN,
              (k.REFERENCED_TABLE_SCHEMA = COALESCE(?, DATABASE()) AND k.REFERENCED_TABLE_NAME = ?) AS IS_REF
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
       JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        AND r.TABLE_NAME = k.TABLE_NAME
       WHERE k.REFERENCED_TABLE_NAME IS NOT NULL
         AND ((k.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND k.TABLE_NAME = ?)
          OR (k.REFERENCED_TABLE_SCHEMA = COALESCE(?, DATABASE()) AND k.REFERENCED_TABLE_NAME = ?))
       ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [...target, ...target, ...target, ...target],
    );
    const byConstraint = new Map<string, TLiveForeignKey>();
    for (const r of rows) {
      const key = `${r.TABLE_SCHEMA}\0${r.TABLE_NAME}\0${r.CONSTRAINT_NAME}`;
      let fk = byConstraint.get(key);
      if (!fk) {
        fk = {
          schema: r.TABLE_SCHEMA,
          tableName: r.TABLE_NAME,
          table: `${qi(r.TABLE_SCHEMA)}.${qi(r.TABLE_NAME)}`,
          name: r.CONSTRAINT_NAME,
          columns: [],
          refSchema: r.REFERENCED_TABLE_SCHEMA,
          refTableName: r.REFERENCED_TABLE_NAME,
          refTable: `${qi(r.REFERENCED_TABLE_SCHEMA)}.${qi(r.REFERENCED_TABLE_NAME)}`,
          refColumns: [],
          onDelete: r.DELETE_RULE,
          onUpdate: r.UPDATE_RULE,
          own: Boolean(Number(r.IS_OWN)),
          ref: Boolean(Number(r.IS_REF)),
        };
        byConstraint.set(key, fk);
      }
      fk.columns.push(r.COLUMN_NAME);
      fk.refColumns.push(r.REFERENCED_COLUMN_NAME);
    }
    const over = new Set(columns);
    return [...byConstraint.values()].filter((fk) =>
      fk.columns.some((_, i) => {
        const { child, parent } = touchedEnds(fk, i, over);
        return child || parent;
      }),
    );
  }

  /**
   * Before `fields` are modified: drops the managed indexes that key more of
   * a column than its new type allows — a full key on a column becoming
   * TEXT (ER 1170), or on a VARCHAR growing past the key-part limit (ER
   * 1071). Index sync re-creates them with the prefix the new type needs.
   * Primary keys, FULLTEXT and unmanaged indexes are left alone.
   */
  private async _dropIndexesOutgrown(
    conn: TMysqlConnection,
    fields: TDbFieldMeta[],
  ): Promise<void> {
    const limits = new Map<string, number>();
    for (const field of fields) {
      const prefix = this._indexPrefix(field);
      if (prefix !== undefined) limits.set(field.physicalName, prefix);
    }
    if (limits.size === 0) return;
    const columns = [...limits.keys()];
    const rows = await conn.all<{
      INDEX_NAME: string;
      COLUMN_NAME: string;
      SUB_PART: number | null;
      INDEX_TYPE: string;
    }>(
      `SELECT INDEX_NAME, COLUMN_NAME, SUB_PART, INDEX_TYPE FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())
         AND COLUMN_NAME IN (${columns.map(() => "?").join(", ")})`,
      [this._table.tableName, this._schema, ...columns],
    );
    const outgrown = new Set<string>();
    for (const r of rows) {
      if (
        r.INDEX_TYPE !== "FULLTEXT" &&
        r.INDEX_NAME.startsWith("atscript__") &&
        (r.SUB_PART === null || r.SUB_PART > limits.get(r.COLUMN_NAME)!)
      ) {
        outgrown.add(r.INDEX_NAME);
      }
    }
    for (const name of outgrown) await this._dropIndex(name, conn);
  }

  /** `DROP INDEX name` on this table (logged). */
  private async _dropIndex(name: string, conn: TMysqlExecutor = this._exec()): Promise<void> {
    const ddl = `DROP INDEX ${qi(name)} ON ${quoteTableName(this.resolveTableName())}`;
    this._log(ddl);
    await conn.exec(ddl);
  }

  /**
   * Refuses a rebuild of a table with triggers or CHECK constraints: they are
   * not in the model and would go with the old table, and MySQL cannot roll
   * back when one does not fit the new one. The `json_valid` CHECK is MariaDB's
   * own: `JSON` is `LONGTEXT CHECK (json_valid(col))` there.
   */
  private async _refuseOwnRules(conn: TMysqlExecutor): Promise<void> {
    const own = await conn.all<{ kind: string; name: string }>(
      `SELECT 'trigger' AS kind, TRIGGER_NAME AS name FROM INFORMATION_SCHEMA.TRIGGERS
       WHERE EVENT_OBJECT_TABLE = ? AND EVENT_OBJECT_SCHEMA = COALESCE(?, DATABASE())
       UNION ALL
       SELECT 'constraint', CONSTRAINT_NAME
       FROM /*!80003 INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE CONSTRAINT_TYPE = 'CHECK' */
            /*M! INFORMATION_SCHEMA.CHECK_CONSTRAINTS WHERE CHECK_CLAUSE NOT LIKE 'json_valid(\`%\`)' */
         AND TABLE_NAME = ? AND CONSTRAINT_SCHEMA = COALESCE(?, DATABASE())`,
      [this._table.tableName, this._schema, this._table.tableName, this._schema],
    );
    if (own.length === 0) return;
    const list = own.map(({ kind, name }) => `the ${kind} "${name}"`).join(", ");
    throw new Error(
      `"${this.resolveTableName()}" has ${list}, not in the model: a new table would not have them. Drop them, sync, and create them again.`,
    );
  }

  async recreateTable(): Promise<void> {
    const tableName = this.resolveTableName();
    // In the table's database, like the table itself
    const tempTable = `${tableName}__tmp_${Date.now()}`;

    // `SET FOREIGN_KEY_CHECKS` and `sql_mode` are session-scoped: every
    // statement of the recreate runs on the SAME connection (the pool would
    // hand the DROP to a connection where checks are still on), in strict mode
    // so a copied value that does not convert fails the copy.
    return this._withStrictSession(async (conn) => {
      await this._refuseOwnRules(conn);
      await conn.exec("SET FOREIGN_KEY_CHECKS = 0");
      await withSessionRestore(conn, "SET FOREIGN_KEY_CHECKS = 1", async () => {
        // MySQL DDL auto-commits, so nothing rolls the temp table back: a failure
        // before the original is dropped drops it here. After that the temp table
        // holds the only copy of the rows and is left in place.
        let originalDropped = false;
        try {
          // 1. Create new table with temp name
          const createSql = buildCreateTable(
            tempTable,
            this._table.fieldDescriptors,
            this._table.foreignKeys,
            this._tableOptions(),
          );
          this._log(createSql);
          await conn.exec(createSql);

          // 2. Get columns that exist in both old and new
          // Read on the held connection: a second pool checkout could wait forever
          // on a one-connection pool.
          // Generated (derived) columns are computed, never inserted — the new
          // table recomputes them from the copied JSON source.
          const oldCols = (await this._readColumns(conn, this._table.tableName)).map((c) => c.name);
          const newCols = this._table.storedDescriptors.map((f) => f.physicalName);
          const oldColSet = new Set(oldCols);
          const commonCols = newCols.filter((c) => oldColSet.has(c));

          if (commonCols.length > 0) {
            // 3. Copy data
            const fieldsByName = new Map(
              this._table.fieldDescriptors.map((f) => [f.physicalName, f]),
            );
            const colNames = commonCols.map((c) => qi(c)).join(", ");
            const selectExprs = commonCols
              .map((c) => {
                const field = fieldsByName.get(c);
                if (field && !field.optional && !field.isPrimaryKey) {
                  const fallback =
                    field.defaultValue?.kind === "value"
                      ? mysqlValueLiteral(field.designType, field.defaultValue.value)
                      : emptyValueLiteral(field);
                  return `COALESCE(${qi(c)}, ${fallback}) AS ${qi(c)}`;
                }
                return qi(c);
              })
              .join(", ");
            const copySql = `INSERT INTO ${quoteTableName(tempTable)} (${colNames}) SELECT ${selectExprs} FROM ${quoteTableName(tableName)}`;
            this._log(copySql);
            await conn.exec(copySql);
          }

          // 4. The unique indexes: foreign keys to these columns, of other tables or of
          //    this one, need them the moment the copy takes the name. Values that are
          //    not unique fail here, while the original still stands.
          for (const index of this._table.indexes.values()) {
            if (index.type === "unique") await this._createIndex(index, tempTable, conn);
          }

          // 5. Drop old, rename new. Not an atomic `RENAME TABLE t TO old, tmp TO t`:
          //    InnoDB would re-point other tables' foreign keys at the renamed original.
          await conn.exec(`DROP TABLE IF EXISTS ${quoteTableName(tableName)}`);
          originalDropped = true;
          await conn.exec(
            `RENAME TABLE ${quoteTableName(tempTable)} TO ${quoteTableName(tableName)}`,
          );
        } catch (error) {
          if (originalDropped) {
            throw new Error(
              `Recreate of "${tableName}" failed after the original table was dropped; its rows are in "${tempTable}"`,
              { cause: error },
            );
          }
          await conn
            .exec(`DROP TABLE IF EXISTS ${quoteTableName(tempTable)}`)
            .catch(() => undefined);
          throw error;
        }
      });
    });
  }

  async dropTable(): Promise<void> {
    // The bare name: `dropTableByName` qualifies it with the table's database
    return this.dropTableByName(this._table.tableName);
  }

  async copyFromJsonColumn(source: string, targets: readonly TJsonCopyTarget[]): Promise<void> {
    const temporal = targets.find((t) => mysqlTemporalFsp(t.field) !== undefined);
    if (temporal) {
      throw new Error(
        `"${temporal.column}" is a TIMESTAMP / DATETIME column — its epoch-ms JSON values cannot be copied into it`,
      );
    }
    const sql = buildJsonColumnCopy(mysqlDialect, this.resolveTableName(), source, targets);
    // Strict session: a value that does not convert to its column fails the
    // sync instead of being coerced.
    await this._withStrictSession(async (conn) => {
      this._log(sql);
      await conn.exec(sql);
    });
  }

  async jsonifyTextColumn(column: string): Promise<void> {
    const sql = buildJsonifyText(mysqlDialect, this.resolveTableName(), column);
    this._log(sql);
    await this._exec().exec(sql);
  }

  async dropColumns(columns: string[]): Promise<void> {
    const tableName = this.resolveTableName();
    // MySQL supports multi-column drop in a single ALTER TABLE
    const drops = columns.map((col) => `DROP COLUMN ${qi(col)}`).join(", ");
    const ddl = `ALTER TABLE ${quoteTableName(tableName)} ${drops}`;
    this._log(ddl);
    await this._exec().exec(ddl);
  }

  async dropIndexesForColumns(columns: string[]): Promise<void> {
    const placeholders = columns.map(() => "?").join(", ");
    const rows = await this._exec().all<{ name: string }>(
      `SELECT DISTINCT INDEX_NAME AS name FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())
         AND INDEX_NAME LIKE 'atscript\\_\\_%' AND COLUMN_NAME IN (${placeholders})`,
      [this._table.tableName, this._schema, ...columns],
    );
    for (const row of rows) await this._dropIndex(row.name);
  }

  /** In `schema` — its database — else the bound table's, else `DATABASE()`. */
  override async dropTableByName(tableName: string, schema?: string): Promise<void> {
    const ddl = `DROP TABLE IF EXISTS ${this._qualify(tableName, schema)}`;
    this._log(ddl);
    // Every failure hands the connection back (a failing `SET … = 0` or
    // restore included); the first error wins. A failing
    // restore closes it: the session may still skip foreign-key checks.
    try {
      await this._onDedicatedConnection((conn) =>
        withSessionRestore(conn, "SET FOREIGN_KEY_CHECKS = 1", async () => {
          await conn.exec("SET FOREIGN_KEY_CHECKS = 0");
          await conn.exec(ddl);
        }),
      );
    } catch (error) {
      // Its own connection, not `_exec()`'s: contention (a metadata lock) is
      // the retryable DbError here too
      throw mapContention(error);
    }
  }

  /** In `schema` — its database — else the bound table's, else `DATABASE()`. */
  override async dropViewByName(viewName: string, schema?: string): Promise<void> {
    const ddl = `DROP VIEW IF EXISTS ${this._qualify(viewName, schema)}`;
    this._log(ddl);
    await this._exec().exec(ddl);
  }

  async renameTable(oldName: string): Promise<void> {
    const newName = this.resolveTableName();
    // Already renamed by an earlier run that stopped before recording it.
    if (!(await this.getObjectKind(oldName)) && (await this.getObjectKind(this._table.tableName))) {
      return;
    }
    // The old name lives in the table's `@db.schema` too
    const ddl = `RENAME TABLE ${this._qualify(oldName)} TO ${quoteTableName(newName)}`;
    this._log(ddl);
    await this._exec().exec(ddl);
  }

  /** Keeps the space: {@link typeMapper} asks it which fields a foreign key references. */
  override registerSpace(space: DbSpace): void {
    this._space = space;
  }

  typeMapper(field: TDbFieldMeta): string {
    if (field.encrypted) {
      // Ciphertext envelope: unbounded text, plaintext-length-dependent.
      return "TEXT";
    }
    // Vector fields → VECTOR(N) on MySQL 9+, JSON otherwise
    if (this._vectorFields.has(field.path)) {
      const vec = this._vectorFields.get(field.path)!;
      return this._supportsVector ? `VECTOR(${vec.dimensions})` : "JSON";
    }
    // A referencing column takes the referenced one's type (see mysqlTypeFromField)
    const referenced =
      !field.fkTargetField &&
      this._space !== undefined &&
      this._table !== undefined &&
      this._space.getReferencedFields(this._table.tableName, this._table.schema).has(field.path);
    return mysqlTypeFromField(field, referenced);
  }

  // ── Index sync ────────────────────────────────────────────────────────────

  protected override async _syncIndexes(dryRun: boolean): Promise<TIndexChange[]> {
    const tableName = this._table.tableName;
    const schema = this._schema;
    if (!dryRun) {
      for (const index of this._table.indexes.values()) {
        if (index.type === "fulltext" && index.language !== undefined) {
          this.logger.warn(
            `[mysql] fulltext index "${index.name}": @db.index.fulltext.language "${index.language}" is ignored — MySQL FULLTEXT has no per-index language`,
          );
        }
      }
    }

    // Key-length prefixes are a function of the MAPPED column type and the
    // column's character set (its own, a foreign-key column's referenced
    // one, else the table's). Live key parts are rendered the same way — with
    // a SUB_PART equal to the column's declared length normalised to "no
    // prefix" — so the definition-drift check rebuilds an index exactly once
    // when its prefix must change.
    const fields = new Map(this._table.fieldDescriptors.map((f) => [f.physicalName, f]));
    const mappedType = (column: string): string | undefined => {
      const field = fields.get(column);
      return field ? this.typeMapper(field) : undefined;
    };
    const desiredPrefix = (column: string): number | undefined => {
      const field = fields.get(column);
      return field && this._indexPrefix(field);
    };
    const renderPart = (column: string, prefix: number | undefined): string =>
      prefix === undefined ? column : `${column}(${prefix})`;

    return this.syncIndexesWithDiff({
      dryRun,
      // MySQL requires NOT NULL columns for SPATIAL indexes. Optional
      // geoPoint fields stay searchable (scan-based) — warn and skip.
      skipIndex: (index) => {
        if (index.type !== "geo") return undefined;
        const fieldMeta = this._table.fieldDescriptors.find(
          (f) => f.physicalName === index.fields[0]?.name,
        );
        return fieldMeta?.optional
          ? `[mysql] geo index "${index.name}" skipped — SPATIAL indexes require a NOT NULL column; make "${fieldMeta.path}" required to index it`
          : undefined;
      },
      listExisting: async () => {
        const rows = await this._exec().all<{
          INDEX_NAME: string;
          COLUMN_NAME: string;
          SUB_PART: number | null;
          SEQ_IN_INDEX: number;
        }>(
          `SELECT INDEX_NAME, COLUMN_NAME, SUB_PART, SEQ_IN_INDEX
           FROM INFORMATION_SCHEMA.STATISTICS
           WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE())
           ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
          [tableName, schema],
        );
        const byName = new Map<string, string[]>();
        for (const r of rows) {
          let subPart = r.SUB_PART ?? undefined;
          const type = mappedType(r.COLUMN_NAME);
          if (subPart !== undefined && type !== undefined && mysqlCharLength(type) === subPart) {
            subPart = undefined;
          }
          const parts = byName.get(r.INDEX_NAME) ?? [];
          parts.push(renderPart(r.COLUMN_NAME, subPart));
          byName.set(r.INDEX_NAME, parts);
        }
        return [...byName].map(([name, columns]) => ({ name, columns }));
      },
      renderDesiredColumn: (_index, f) => renderPart(f.name, desiredPrefix(f.name)),
      createIndex: (index: TDbIndex) => this._createIndex(index),
      dropIndex: (name: string) => this._dropIndex(name),
    });
  }

  /** `CREATE INDEX` of `index` on `table` (logged). */
  private async _createIndex(
    index: TDbIndex,
    table: string = this.resolveTableName(),
    conn: TMysqlExecutor = this._exec(),
  ): Promise<void> {
    let kind = "";
    let cols: string;
    if (index.type === "geo") {
      kind = "SPATIAL ";
      cols = qi(index.fields[0].name);
    } else if (index.type === "fulltext") {
      kind = "FULLTEXT ";
      // Integer members are matched by number, never part of the FULLTEXT index
      cols = splitFulltextFields(index)
        .text.map((f) => qi(f.name))
        .join(", ");
      if (cols === "") return;
    } else {
      if (index.type === "unique") kind = "UNIQUE ";
      // A key-length prefix only where the mapped type requires one (see mysqlIndexPrefix)
      cols = index.fields
        .map((f) => {
          const field = this._table.fieldDescriptors.find((d) => d.physicalName === f.name);
          const prefix = field && this._indexPrefix(field);
          return `${qi(f.name)}${prefix === undefined ? "" : `(${prefix})`} ${f.sort === "desc" ? "DESC" : "ASC"}`;
        })
        .join(", ");
    }
    const sql = `CREATE ${kind}INDEX ${qi(index.key)} ON ${quoteTableName(table)} (${cols})`;
    this._log(sql);
    await conn.exec(sql);
  }

  // ── FK sync ───────────────────────────────────────────────────────────────

  override async syncRefusals(): Promise<string[]> {
    return [...this._table.foreignKeys.values()].flatMap((fk) =>
      (["onDelete", "onUpdate"] as const)
        .filter((rule) => fk[rule] === "setDefault")
        .map(
          (rule) =>
            `@db.rel.${rule} 'setDefault' of "${fk.fields.join(", ")}": MySQL (InnoDB) has no SET DEFAULT and would refuse every change of the row it references. Use 'setNull', 'cascade' or 'restrict'.`,
        ),
    );
  }

  async syncForeignKeys(): Promise<TForeignKeyChange[]> {
    return this._syncForeignKeys(false);
  }

  /** The FK changes {@link syncForeignKeys} would make — no DDL. */
  async planForeignKeys(): Promise<TForeignKeyChange[]> {
    return this._syncForeignKeys(true);
  }

  private _syncForeignKeys(dryRun: boolean): Promise<TForeignKeyChange[]> {
    let existing: Map<string, string[]> | undefined;
    return this.syncForeignKeysWithDiff({
      dryRun,
      listExisting: async () => (existing = await this._getExistingFkConstraints()),
      dropConstraint: (name) => this._dropFkConstraint(name, existing!.get(name)!),
      addConstraint: async (fk) => {
        const ddl = `ALTER TABLE ${quoteTableName(this.resolveTableName())} ADD ${foreignKeySql(qi, fk)}`;
        this._log(ddl);
        await this._exec().exec(ddl);
      },
    });
  }

  async dropForeignKeys(fkFieldKeys: string[]): Promise<void> {
    if (fkFieldKeys.length === 0) {
      return;
    }
    const keySet = new Set(fkFieldKeys);
    for (const [constraintName, cols] of await this._getExistingFkConstraints()) {
      if (keySet.has(fkKey(cols))) {
        await this._dropFkConstraint(constraintName, cols);
      }
    }
  }

  /**
   * Drops a foreign-key constraint over `columns` (in key order), then the
   * index InnoDB created for it: an unnamed constraint gets an index named
   * after its first column, which outlives the constraint — and would block
   * that column from becoming TEXT once it no longer references anything
   * (ER 1170). An index another constraint still needs is kept (ER 1553).
   */
  private async _dropFkConstraint(name: string, columns: readonly string[]): Promise<void> {
    const ddl = `ALTER TABLE ${quoteTableName(this.resolveTableName())} DROP FOREIGN KEY ${qi(name)}`;
    this._log(ddl);
    await this._exec().exec(ddl);
    if (columns.length === 0) return;
    const indexed = (
      await this._exec().all<{ COLUMN_NAME: string }>(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_NAME = ? AND TABLE_SCHEMA = COALESCE(?, DATABASE()) AND INDEX_NAME = ?
         ORDER BY SEQ_IN_INDEX`,
        [this._table.tableName, this._schema, columns[0]],
      )
    ).map((r) => r.COLUMN_NAME);
    if (indexed.join("\0") !== columns.join("\0")) return;
    try {
      await this._dropIndex(columns[0]);
    } catch (error) {
      if ((error as { errno?: number }).errno !== 1553) throw error;
    }
  }

  /** Queries INFORMATION_SCHEMA for existing FK constraints, grouped by constraint name → column names. */
  private async _getExistingFkConstraints(): Promise<Map<string, string[]>> {
    const rows = await this._exec().all<{
      CONSTRAINT_NAME: string;
      COLUMN_NAME: string;
    }>(
      `SELECT kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
       WHERE kcu.TABLE_NAME = ? AND kcu.TABLE_SCHEMA = COALESCE(?, DATABASE())
         AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
      [this._table.tableName, this._schema],
    );
    const byName = new Map<string, string[]>();
    for (const row of rows) {
      let cols = byName.get(row.CONSTRAINT_NAME);
      if (!cols) {
        cols = [];
        byName.set(row.CONSTRAINT_NAME, cols);
      }
      cols.push(row.COLUMN_NAME);
    }
    return byName;
  }

  // ── Fulltext search ───────────────────────────────────────────────────────

  override getSearchIndexes(): TSearchIndexInfo[] {
    // Built once per table (the index set is fixed); callers get their own array.
    const src = this._table.indexes;
    let memo = this._searchIndexesMemo;
    if (memo?.src !== src) {
      memo = this._searchIndexesMemo = { src, list: this._buildSearchIndexes() };
    }
    return [...memo.list];
  }

  private _buildSearchIndexes(): TSearchIndexInfo[] {
    const indexes: TSearchIndexInfo[] = [];
    // The default text index is the first one with a TEXT member (else the first).
    const { all: ftAll, def: ftDefault } = this._fulltextIndexes();
    for (const index of ftAll) {
      indexes.push({
        name: index.name,
        aliases: [index.key],
        description: describeFulltext(index, (names) => `FULLTEXT index on ${names}`),
        type: "text",
        fields: this._indexLogicalPaths(index),
        isDefault: index === ftDefault,
      });
    }
    // Add vector indexes
    let firstVector = true;
    for (const [field, vec] of this._vectorFields) {
      indexes.push({
        name: vec.indexName,
        description: `VECTOR(${vec.dimensions}) on ${field}, ${vec.similarity}`,
        type: "vector",
        fields: [field],
        isDefault: firstVector,
      });
      firstVector = false;
    }
    return indexes;
  }

  override async search(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const combinedWhere = this._buildSearchWhere(text, query, indexName);
    const { sql, params } = buildSelect(
      this.resolveTableName(),
      combinedWhere,
      query.controls,
      undefined,
      combinedWhere.rank,
    );
    this._log(sql, params);
    return this._wrapConstraintError(() => this._exec().all(sql, params));
  }

  override async searchWithCount(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    const combinedWhere = this._buildSearchWhere(text, query, indexName);
    const tableName = this.resolveTableName();

    const selectPromise = (async () => {
      const { sql, params } = buildSelect(
        tableName,
        combinedWhere,
        query.controls,
        undefined,
        combinedWhere.rank,
      );
      this._log(sql, params);
      return this._exec().all(sql, params);
    })();

    const countPromise = (async () => {
      const sql = `SELECT COUNT(*) as cnt FROM ${quoteTableName(tableName)} WHERE ${combinedWhere.sql}`;
      this._log(sql, combinedWhere.params);
      const row = await this._exec().get<{ cnt: number }>(sql, combinedWhere.params);
      return row?.cnt ?? 0;
    })();

    const [data, count] = await this._wrapConstraintError(() =>
      Promise.all([selectPromise, countPromise]),
    );
    return { data, count };
  }

  /**
   * The search predicate (AND the request filter) and its relevance order
   * (`rank`) — used as the ORDER BY when the read has no
   * `$sort`: rows an integer arm matched first, then `MATCH … AGAINST`
   * relevance, then the primary key; the primary key alone under
   * `$rank: false`. Grouped searches use only the predicate.
   */
  private _buildSearchWhere(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): { sql: string; params: unknown[]; rank: TSqlFragment } {
    const fulltextIndex = this._getFulltextIndex(indexName);
    if (!fulltextIndex) {
      throw searchIndexNotFound(indexName);
    }
    const { text: textFields, integer: integerFields } = splitFulltextFields(fulltextIndex);
    const where = buildWhere(query.filter);
    const arms = integerSearchArms(integerFields, text, qi);
    const matchCols = textFields.map((f) => qi(f.name)).join(", ");
    // `@db.index.fulltext.match "all"`: boolean mode, every word required
    const all = fulltextIndex.match === "all";
    const matchClause = `MATCH(${matchCols}) AGAINST(? IN ${all ? "BOOLEAN" : "NATURAL LANGUAGE"} MODE)`;
    const term = all ? mysqlRequireEveryTerm(text) : searchTermFlat(text);
    // `$rank: false`: no MATCH relevance — primary-key order
    const ranked = textFields.length > 0 && query.controls?.$rank !== false;
    const rank = searchRankOrder(mysqlDialect, {
      integerArms: arms,
      textRank: ranked ? { sql: `${matchClause} DESC`, params: [term] } : undefined,
      pkColumns: this._table.primaryKeys.map((key) => this._table.physicalPath(key)),
    });
    const withWhere = (clause: string, params: unknown[]) => ({
      sql: where.sql === "1=1" ? clause : `${where.sql} AND ${clause}`,
      params: [...where.params, ...params],
      rank,
    });

    if (arms.length === 0) {
      // Text only — keeps the FULLTEXT access path (and its relevance order).
      // An integer-only index with a term that gives no integer arm matches nothing.
      return textFields.length === 0 ? withWhere(EMPTY_OR.sql, []) : withWhere(matchClause, [term]);
    }

    const branches = [
      ...(textFields.length > 0 ? [{ sql: matchClause, params: [term] }] : []),
      ...arms,
    ];
    const params = branches.flatMap((a) => a.params);
    const keys = this._table.primaryKeys.map((key) => qi(this._table.physicalPath(key)));
    if (keys.length === 0) {
      // No primary key to correlate on — a plain OR (scans next to MATCH).
      const or = orFragment(
        branches.map((a) => a.sql),
        params,
      );
      return withWhere(or.sql, or.params);
    }

    // OR with MATCH defeats index merge (full scan), so each arm gets its own
    // access path: MATCH → FULLTEXT index, an integer arm (`member = n`,
    // `member BETWEEN …`) → the member's index, combined as a primary-key set.
    const table = quoteTableName(this.resolveTableName());
    const keyList = keys.join(", ");
    const selects = branches.map((a) => `SELECT ${keyList} FROM ${table} WHERE ${a.sql}`);
    const lhs = keys.length === 1 ? keyList : `(${keyList})`;
    return withWhere(
      `${lhs} IN (SELECT ${keyList} FROM (${selects.join(" UNION ")}) AS ${qi("_atscript_search")})`,
      params,
    );
  }

  private _getFulltextIndex(indexName?: string): TDbIndex | undefined {
    const { all, def } = this._fulltextIndexes();
    return indexName ? resolveFulltextIndex(all, indexName) : def;
  }

  /** The table's fulltext indexes and the default one, built once per table. */
  private _fulltextIndexes(): { all: TDbIndex[]; def: TDbIndex | undefined } {
    const src = this._table.indexes;
    let memo = this._fulltextMemo;
    if (memo?.src !== src) {
      const all = [...src.values()].filter((i) => i.type === "fulltext");
      memo = this._fulltextMemo = { src, all, def: defaultFulltextIndex(all) };
    }
    return memo;
  }

  // ── Vector search ──────────────────────────────────────────────────────

  /**
   * Detects native VECTOR type support by inspecting the server version.
   * MySQL 9.0+ supports the VECTOR column type natively; MariaDB (`11.8.2-MariaDB`) has
   * vector functions of its own and stores vectors as JSON.
   * Caches the result for the lifetime of this adapter instance.
   */
  private async _detectVectorSupport(): Promise<boolean> {
    if (this._supportsVector !== undefined) {
      return this._supportsVector;
    }
    try {
      const row = await this.driver.get<{ v: string }>("SELECT VERSION() as v", []);
      if (row?.v) {
        // VERSION() returns e.g. '9.0.1', '8.4.3', '8.0.mysql_aurora.3.07.1'
        const major = Number.parseInt(row.v, 10);
        this._supportsVector = major >= 9 && !/mariadb/i.test(row.v);
      } else {
        this._supportsVector = false;
      }
    } catch {
      this._supportsVector = false;
    }
    return this._supportsVector;
  }

  private async _requireVectorSupport(): Promise<void> {
    if (await this._detectVectorSupport()) return;
    throw new DbError("NOT_SUPPORTED", [
      { path: "$vector", message: "Vector search requires MySQL 9.0+" },
    ]);
  }

  /** (True until the server's support is known: a process that only reads asks at its first search.) */
  override isVectorSearchable(): boolean {
    return this._supportsVector !== false && this._vectorFields.size > 0;
  }

  override async vectorSearch(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const ctx = this._prepareVectorSearch(vector, query, indexName);
    await this._requireVectorSupport();
    const { sql, params } = this._buildVectorSearchQuery(ctx);
    this._log(sql, params);
    const rows = await this._wrapConstraintError(() => this._exec().all(sql, params));
    return rows.map((row) => addVectorScore(row, ctx.metric));
  }

  override async vectorSearchWithCount(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    // One context (field, filter, threshold) for both statements.
    const ctx = this._prepareVectorSearch(vector, query, indexName);
    await this._requireVectorSupport();
    const { sql, params } = this._buildVectorSearchQuery(ctx);
    const { sql: countSql, params: countParams } = this._buildVectorSearchCountQuery(ctx);
    this._log(sql, params);
    this._log(countSql, countParams);
    const [data, countRow] = await this._wrapConstraintError(() =>
      Promise.all([
        this._exec().all(sql, params),
        this._exec().get<{ cnt: number }>(countSql, countParams),
      ]),
    );
    return {
      data: data.map((row) => addVectorScore(row, ctx.metric)),
      count: countRow?.cnt ?? 0,
    };
  }

  /** Resolves vector field and computes shared context for vector search SQL builders. */
  private _prepareVectorSearch(vector: number[], query: DbQuery, indexName?: string) {
    // Resolve target vector field
    let field: string;
    let vec: { dimensions: number; similarity: string; indexName: string };
    if (indexName) {
      let found = false;
      for (const [f, v] of this._vectorFields) {
        if (v.indexName === indexName) {
          field = f;
          vec = v;
          found = true;
          break;
        }
      }
      if (!found) {
        throw vectorIndexNotFound(indexName);
      }
    } else {
      const first = this._vectorFields.entries().next();
      if (first.done) {
        throw vectorIndexNotFound();
      }
      field = first.value[0];
      vec = first.value[1];
    }
    if (vec!.similarity === "dotProduct") {
      throw new DbError("INVALID_QUERY", [
        {
          path: vec!.indexName,
          message: `Vector index "${vec!.indexName}" uses "dotProduct", which the MySQL adapter cannot search — use "cosine" (the same order for normalized vectors) or "euclidean"`,
        },
      ]);
    }
    // VEC_DISTANCE_COSINE is 1 − cos, VEC_DISTANCE_EUCLIDEAN the straight-line distance
    const metric: TVectorMetric = vec!.similarity === "euclidean" ? "euclidean" : "cosine";
    const where = buildWhere(query.filter, {
      // vectorDistanceSource aliases the table `t` — relational predicates correlate to it.
      qualifier: mysqlDialect.quoteTable(SEARCH_SOURCE_ALIAS),
    });
    const controls = query.controls || {};
    const threshold = this._resolveVectorThreshold(
      controls as Record<string, unknown>,
      vec!.indexName,
    );
    return {
      column: this._table.physicalPath(field!),
      vec: vec!,
      distanceFn: metric === "euclidean" ? "VEC_DISTANCE_EUCLIDEAN" : "VEC_DISTANCE_COSINE",
      metric,
      where,
      controls,
      threshold,
      tableName: this.resolveTableName(),
      vectorStr: vectorToString(vector),
    };
  }

  /**
   * The row source + distance cap of a vector search: the threshold is a
   * `$score` (MongoDB Atlas scale), converted to the distance function's scale.
   */
  private _vectorSearchSource(
    ctx: ReturnType<MysqlAdapter["_prepareVectorSearch"]>,
    withRows: boolean,
  ): { source: TSqlFragment; maxDistance?: number } {
    const distExpr = {
      sql: `${ctx.distanceFn}(${qi(ctx.column)}, STRING_TO_VECTOR(?))`,
      params: [ctx.vectorStr],
    };
    return {
      source: vectorDistanceSource(mysqlDialect, ctx.tableName, ctx.where, distExpr, withRows),
      maxDistance:
        ctx.threshold === undefined ? undefined : vectorMaxDistance(ctx.metric, ctx.threshold),
    };
  }

  private _buildVectorSearchQuery(ctx: ReturnType<MysqlAdapter["_prepareVectorSearch"]>): {
    sql: string;
    params: unknown[];
  } {
    const { source, maxDistance } = this._vectorSearchSource(ctx, true);
    const skip = Number(ctx.controls.$skip) || 0;
    return buildVectorSearchSelect(mysqlDialect, source, {
      select: ctx.controls.$select,
      limit: (ctx.controls.$limit as number | undefined) ?? (skip ? 1000 : 20),
      skip,
      maxDistance,
    });
  }

  private _buildVectorSearchCountQuery(ctx: ReturnType<MysqlAdapter["_prepareVectorSearch"]>): {
    sql: string;
    params: unknown[];
  } {
    const { source, maxDistance } = this._vectorSearchSource(ctx, false);
    return buildVectorSearchCount(mysqlDialect, source, { maxDistance });
  }

  /** Resolves threshold: query-time $threshold > schema-level @db.search.vector.threshold. */
  private _resolveVectorThreshold(
    controls: Record<string, unknown>,
    indexName: string,
  ): number | undefined {
    const queryThreshold = controls.$threshold as number | undefined;
    if (queryThreshold !== undefined) {
      return queryThreshold;
    }
    return this._vectorThresholds.get(indexName);
  }

  // ── Geo search ───────────────────────────────────────────────────────────

  /** Native POINT SRID 4326 + ST_Distance_Sphere — available on MySQL 8.0+. */
  override isGeoSearchable(): boolean {
    return true;
  }

  override async geoSearch(
    point: [number, number],
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const { sql, params } = this._buildGeoSearchSelect(
      this._prepareGeoSearch(point, query, indexName),
    );
    this._log(sql, params);
    const rows = await this._wrapConstraintError(() => this._exec().all(sql, params));
    return rows.map((row) => renameGeoDistance(row));
  }

  override async geoSearchWithCount(
    point: [number, number],
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    const ctx = this._prepareGeoSearch(point, query, indexName);
    const { sql, params } = this._buildGeoSearchSelect(ctx);
    const countFrag = buildGeoSearchCount(
      mysqlDialect,
      ctx.tableName,
      ctx.where,
      ctx.dist,
      ctx.window,
    );
    this._log(sql, params);
    this._log(countFrag.sql, countFrag.params);
    const [rows, countRow] = await this._wrapConstraintError(() =>
      Promise.all([
        this._exec().all(sql, params),
        this._exec().get<{ cnt: number }>(countFrag.sql, countFrag.params),
      ]),
    );
    return {
      data: rows.map((row) => renameGeoDistance(row)),
      count: Number(countRow?.cnt ?? 0),
    };
  }

  /** Resolves the shared parts of a geo search once (column, filter, distance, window). */
  private _prepareGeoSearch(point: [number, number], query: DbQuery, indexName?: string) {
    const column = this._resolveGeoColumn(indexName);
    const controls = (query.controls ?? {}) as Record<string, unknown>;
    return {
      tableName: this.resolveTableName(),
      // The geo builders alias the table `t` — relational predicates correlate to it.
      where: buildWhere(query.filter, { qualifier: mysqlDialect.quoteTable(SEARCH_SOURCE_ALIAS) }),
      dist: mysqlGeoDistanceExpr(qi(column), point),
      window: geoWindowFromControls(controls),
      controls,
    };
  }

  private _buildGeoSearchSelect(ctx: ReturnType<MysqlAdapter["_prepareGeoSearch"]>): {
    sql: string;
    params: unknown[];
  } {
    return buildGeoSearchSelect(
      mysqlDialect,
      ctx.tableName,
      ctx.where,
      ctx.dist,
      ctx.window,
      ctx.controls as TGeoSearchControls,
      this._table.primaryKeys.map((key) => this._table.physicalPath(key)),
    );
  }

  /**
   * Migrates an epoch-ms number column to a native `TIMESTAMP` / `DATETIME`
   * via a temp column: each value becomes the UTC wall time the adapter would
   * write for it (`formatValue`), truncated to the column's precision. A value
   * the type cannot hold (before 1970 / after 2038 for `TIMESTAMP`) — or a
   * column the drop is refused for (an index it would leave with duplicates,
   * a foreign key) — fails the sync with the original column untouched (the
   * temp column is dropped again). The column keeps its position. It must
   * not be keyed (dropping it would shrink the key): `syncColumns` refuses a
   * column keyed before and after, and defers one leaving the key to
   * `rebuildPrimaryKey`. In a text column (`fromText`) only a numeric value is
   * epoch ms; other text is read as a datetime, as a plain `MODIFY` would.
   */
  private async _migrateEpochColumnToTemporal(
    conn: TMysqlConnection,
    tableName: string,
    field: TDbFieldMeta,
    sqlType: string,
    fromText = false,
  ): Promise<void> {
    const col = qi(field.physicalName);
    const tmp = qi(`${field.physicalName}__ts_mig`);
    const quotedTable = quoteTableName(tableName);
    // epoch ms → whole units of the column's precision (≤ ms), in microseconds
    const digits = Math.min(mysqlTemporalFsp(field) ?? 0, 3);
    const micros = `FLOOR(${col} / ${10 ** (3 - digits)}) * ${10 ** (6 - digits)}`;
    const epoch = `DATE_ADD(CAST('1970-01-01 00:00:00' AS DATETIME(6)), INTERVAL ${micros} MICROSECOND)`;
    const value = fromText
      ? `CASE WHEN ${col} REGEXP '^[0-9]+([.][0-9]+)?$' THEN ${epoch} ELSE CAST(${col} AS DATETIME(6)) END`
      : epoch;
    const run = async (ddl: string) => {
      this._log(ddl);
      await conn.exec(ddl);
    };
    await run(`ALTER TABLE ${quotedTable} ADD COLUMN ${tmp} ${sqlType} NULL AFTER ${col}`);
    try {
      await run(`UPDATE ${quotedTable} SET ${tmp} = ${value} WHERE ${col} IS NOT NULL`);
      await run(`ALTER TABLE ${quotedTable} DROP COLUMN ${col}`);
    } catch (error) {
      await run(`ALTER TABLE ${quotedTable} DROP COLUMN ${tmp}`).catch(() => undefined);
      throw error;
    }
    await run(`ALTER TABLE ${quotedTable} RENAME COLUMN ${tmp} TO ${col}`);
    await run(
      `ALTER TABLE ${quotedTable} MODIFY COLUMN ${buildColumnDefinition(field, this._columnCtx("modify")).def}`,
    );
  }

  /**
   * Migrates a v1 JSON `[lng, lat]` column to native `POINT SRID 4326` via a
   * temp column (MySQL has no JSON→geometry cast for MODIFY COLUMN).
   */
  private async _migrateJsonColumnToPoint(
    conn: TMysqlConnection,
    tableName: string,
    field: TDbFieldMeta,
  ): Promise<void> {
    const col = qi(field.physicalName);
    const tmp = qi(`${field.physicalName}__geo_mig`);
    const quotedTable = quoteTableName(tableName);
    const ordinate = (i: number) => `CAST(JSON_UNQUOTE(JSON_EXTRACT(${col}, '$[${i}]')) AS DOUBLE)`;
    // The internal format of a geometry: its SRID (4 bytes, little-endian), then the WKB
    const steps = [
      `ALTER TABLE ${quotedTable} ADD COLUMN ${tmp} ${mysqlTypeSql("POINT SRID 4326")} NULL`,
      `UPDATE ${quotedTable} SET ${tmp} = CONCAT(X'E6100000', ST_AsWKB(POINT(${ordinate(0)}, ${ordinate(1)}))) WHERE ${col} IS NOT NULL`,
      `ALTER TABLE ${quotedTable} DROP COLUMN ${col}`,
      `ALTER TABLE ${quotedTable} RENAME COLUMN ${tmp} TO ${col}`,
      ...(field.optional || field.isPrimaryKey
        ? []
        : [
            `ALTER TABLE ${quotedTable} MODIFY COLUMN ${buildColumnDefinition(field, this._columnCtx("modify")).def}`,
          ]),
    ];
    for (const ddl of steps) {
      this._log(ddl);
      await conn.exec(ddl);
    }
  }
}

/**
 * Normalizes MySQL INFORMATION_SCHEMA.COLUMNS.COLUMN_DEFAULT values
 * to match the format produced by `serializeDefaultValue()`.
 *
 * MySQL stores expression defaults as raw SQL (e.g., `CURRENT_TIMESTAMP`,
 * `uuid()`), but the diff engine compares against serialized form (`fn:now`,
 * `fn:uuid`). Without normalization, every table with function defaults
 * produces phantom ALTER diffs on re-plan.
 *
 * An expression default (`EXTRA` has `DEFAULT_GENERATED` — the form TEXT /
 * BLOB / JSON / GEOMETRY columns require) is reported as the printed
 * expression: possibly parenthesised, a string literal with a charset
 * introducer, escaped once more as a whole (`_utf8mb4\'it\\\'s\'` for
 * `'it''s'`). It is unwrapped to the literal's value. The value is compared type-aware by
 * `sameDefaultValue` (core), so `1` / `0.00` need no rewriting here.
 *
 * MariaDB reports every default as the SQL that sets it: `NULL` for none, a
 * text as a quoted literal (`'it''s'`), anything else as an expression.
 */
function normalizeMysqlDefault(
  value: string | null,
  extra?: string | null,
  mariaDb?: number | null,
): string | undefined {
  if (value === null || (mariaDb && value === "NULL")) {
    return undefined;
  }
  let v = value;
  const expression = mariaDb || /\bDEFAULT_GENERATED\b/i.test(extra ?? "");
  if (expression) {
    while (v.startsWith("(") && v.endsWith(")")) {
      v = v.slice(1, -1).trim();
    }
  }
  const lower = v.toLowerCase();
  // DEFAULT CURRENT_TIMESTAMP / current_timestamp() / CURRENT_TIMESTAMP(3) → fn:now
  if (/^current_timestamp(?:\(\d?\))?$/.test(lower) || EPOCH_MS_NOW_PRINTED.test(lower)) {
    return "fn:now";
  }
  // DEFAULT uuid() — MySQL 8.0 stores as "uuid()"
  if (lower === "uuid()") {
    return "fn:uuid";
  }
  if (expression) {
    // The printed expression's UTF-8 bytes come back read as Latin-1
    // (`ü` → `Ã¼`) — decoded back when that is what they are.
    if (!mariaDb) v = decodeLatin1Utf8(v);
    // The printed expression is escaped once more as a whole:
    // `_utf8mb4\'it\\\'s\'` is the literal `_utf8mb4'it\'s'`.
    const printed = /^(?:_\w+)?\\'/.test(v) ? v.replace(/\\([\s\S])/g, "$1") : v;
    const literal = /^(?:_\w+)?'([\s\S]*)'$/.exec(printed);
    return literal ? unescapeMysqlString(literal[1]) : printed;
  }
  // Strip enclosing single quotes and un-double escaped quotes
  // MySQL INFORMATION_SCHEMA returns 'it''s active' for DEFAULT 'it''s active'
  return unquoteSqlStringLiteral(v) ?? v;
}

/**
 * Whether the server is MariaDB, as a SELECT item (1 / NULL): MySQL runs what is in
 * `/*!80003 … *\/`, MariaDB what is in `/*M! … *\/`, and each skips the other.
 */
const IS_MARIADB = "/*!80003 NULL */ /*M! 1 */ AS IS_MARIADB";

/** `value`'s code units (all ≤ U+00FF) as bytes, decoded as UTF-8 — `value` unchanged otherwise. */
function decodeLatin1Utf8(value: string): string {
  // oxlint-disable-next-line no-control-regex
  if (!/[\u0080-\u00ff]/.test(value) || /[^\u0000-\u00ff]/.test(value)) {
    return value;
  }
  const decoded = Buffer.from(value, "latin1").toString("utf8");
  return decoded.includes("\uFFFD") ? value : decoded;
}

const MYSQL_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", "0": "\0", Z: "\x1a" };

/** The body of a printed MySQL string literal: `\x` escapes and doubled `''` resolved. */
function unescapeMysqlString(body: string): string {
  return body.replace(/\\([\s\S])|''/g, (match, ch: string | undefined) =>
    ch === undefined ? "'" : (MYSQL_ESCAPES[ch] ?? ch),
  );
}

/** Formats a number[] vector as MySQL's STRING_TO_VECTOR input: '[1.0, 2.0, ...]'. */
function vectorToString(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** InnoDB's default full-text stop words (`INFORMATION_SCHEMA.INNODB_FT_DEFAULT_STOPWORD`). */
const INNODB_DEFAULT_STOPWORDS: ReadonlySet<string> = new Set(
  "a about an are as at be by com de en for from how i in is it la of on or that the this to was what when where who will with und www".split(
    " ",
  ),
);

/** A word as InnoDB's full-text parser reads it: a run of {@link INNODB_WORD_CLASS}. */
const INNODB_WORD = new RegExp(`${INNODB_WORD_CLASS}+`, "gu");
/** A word character right before a run of `*` at the end of a chunk: a prefix. */
const INNODB_PREFIX = new RegExp(`${INNODB_WORD_CLASS}\\*+$`, "u");

/** `innodb_ft_min_token_size` default: shorter words are not indexed. */
const INNODB_MIN_TOKEN_SIZE = 3;

/**
 * Whether InnoDB indexes `word` (an {@link INNODB_WORD} match) by default —
 * required, it can match a row. Word characters are all in the BMP: `length`
 * counts characters.
 */
function innodbIndexes(word: string): boolean {
  return word.length >= INNODB_MIN_TOKEN_SIZE && !INNODB_DEFAULT_STOPWORDS.has(word.toLowerCase());
}

/**
 * A search text as a boolean-mode `AGAINST` term with every word required
 * (`@db.index.fulltext.match "all"`). Each token of the term
 * ({@link searchTermGroups}) is split into words the way InnoDB splits it
 * ({@link INNODB_WORD}), so the user's own boolean operators
 * (`+ - < > ( ) ~ * " @`) and punctuation are text, never syntax: `the, quick`
 * is the words `the` and `quick`. Each word becomes `+word`; a
 * `"quoted phrase"` stays one required phrase; a `*` right after a word keeps
 * its prefix meaning (`+dog*`). A word InnoDB does not index by default —
 * shorter than 3 characters (`innodb_ft_min_token_size`) or on its default
 * stop-word list — stays optional (requiring it would match no row), as does
 * a phrase made only of such words. A prefix is required whatever its length:
 * it matches the indexed words that start with it.
 *
 * A group of alternatives (`a|b`) becomes one required subexpression
 * `+(a b)`: each alternative rendered as above but optional inside it — a
 * one-part alternative loses its `+`, one of several parts (`e-mail`) is a
 * nested `(e +mail)` that keeps them. The group is required only when an
 * alternative can match (it has a required part — an indexed word, a prefix
 * or such a phrase); otherwise it stays optional, as such a word does.
 *
 * @example mysqlRequireEveryTerm("cough*|coughing dry") // "+(cough* coughing) +dry"
 */
export function mysqlRequireEveryTerm(text: string): string {
  return searchTermGroups(text)
    .flatMap((group) => {
      const alternatives = group.map(innodbTokenParts).filter((alt) => alt.length > 0);
      return alternatives.length > 1 ? [innodbAlternatives(alternatives)] : alternatives.flat();
    })
    .join(" ");
}

/**
 * One token of a `$search` term as boolean-mode parts ({@link mysqlRequireEveryTerm}):
 * a phrase as one `"…"` part, a word as one part per InnoDB word; each part
 * `+`-required when InnoDB can match it. Empty when the token has no word.
 */
function innodbTokenParts(token: string): string[] {
  const phrase = searchTermPhrase(token);
  if (phrase !== undefined) {
    const words = phrase.match(INNODB_WORD);
    return words ? [`${words.some(innodbIndexes) ? "+" : ""}"${words.join(" ")}"`] : [];
  }
  const words = token.match(INNODB_WORD) ?? [];
  const prefix = token.endsWith("*") && INNODB_PREFIX.test(token);
  return words.map((word, i) =>
    prefix && i === words.length - 1 ? `+${word}*` : `${innodbIndexes(word) ? "+" : ""}${word}`,
  );
}

/**
 * A group of alternatives (each the parts of one token, {@link innodbTokenParts})
 * as one boolean-mode subexpression `+(a b …)` — see {@link mysqlRequireEveryTerm}.
 */
function innodbAlternatives(alternatives: string[][]): string {
  const required = alternatives.some((parts) => parts.some((part) => part.startsWith("+")));
  const inner = alternatives.map((parts) =>
    parts.length === 1 ? parts[0]!.replace(/^\+/, "") : `(${parts.join(" ")})`,
  );
  return `${required ? "+" : ""}(${inner.join(" ")})`;
}

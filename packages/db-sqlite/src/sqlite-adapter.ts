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
  createChangeRecorder,
  searchIndexNotFound,
  vectorIndexNotFound,
  describeFulltext,
  splitFulltextFields,
  defaultFulltextIndex,
  tableIndexName,
  resolveDesignType,
  SNIPPET_CUT,
  SNIPPET_HIT_END,
  SNIPPET_HIT_START,
  toDecimalString,
  numericToNumber,
  exactKindOf,
} from "@atscript/db";
import { resolveAggregateSearch, resolveAlias } from "@atscript/db/agg";
import type {
  AtscriptDbView,
  TDbObjectKind,
  TDbConstraintHint,
  TEnsureTableOptions,
  TFieldOps,
  TReferencingForeignKey,
  TDbIsolationLevel,
  TExactKind,
} from "@atscript/db";
import type {
  TDbDeleteResult,
  TDbFieldMeta,
  TDbIndex,
  TDbIndexField,
  TIndexChange,
  TDbInsertManyResult,
  TDbInsertIgnoreSlot,
  TDbInsertResult,
  TDbUpdateResult,
  TDbReplaceOptions,
  TDbUpdateOptions,
  TDbDeleteManyOptions,
  TDbWriteLimit,
  TExistingColumn,
  TColumnDiff,
  TJsonCopyTarget,
  TSyncColumnResult,
  TResolvedSnippet,
  TSearchIndexInfo,
  TValueFormatterPair,
} from "@atscript/db";
import type {
  AggregateFn,
  BucketUnit,
  DbControls,
  DbQuery,
  FilterExpr,
  TReadColumnsKind,
  TViewCapability,
  UniquSelect,
} from "@atscript/db";
import {
  type TGeoSearchControls,
  type TSqlFragment,
  writeLimitWhere,
  EMPTY_AND,
  orFragment,
  integerSearchArms,
  searchRankOrder,
  buildPartitionedSelect,
  orderByList,
  stripPartitionRowNumber,
  buildGeoSearchCount,
  buildGeoSearchSelect,
  buildJsonColumnCopy,
  buildJsonifyText,
  addVectorScore,
  buildVectorSearchCount,
  buildVectorSearchSelect,
  fillReplacePayload,
  geoWindowFromControls,
  InsertSqlCache,
  numericOutOfRangeError,
  renameGeoDistance,
  replaceColumnsFor,
  SEARCH_SOURCE_ALIAS,
  fromSourceSql,
  VECTOR_DISTANCE_ALIAS,
  vectorMaxDistance,
  viewReadSource,
  type TSqlFromSource,
  type TVectorMetric,
  buildKeyViolationCount,
  isExactKeyFilter,
  likeEscape,
  longParam,
  unquoteSqlStringLiteral,
} from "@atscript/db-sql-tools";

import { buildWhere, buildPrefixedWhere } from "./filter-builder";
import {
  buildAggregateCount,
  buildAggregateSelect,
  buildCreateTable,
  buildCreateView,
  buildDelete,
  buildSelect,
  buildUpdate,
  autoIncrementKey,
  emptyValueLiteral,
  isFillValue,
  defaultValueToSqlLiteral,
  esc,
  haversineDistanceExpr,
  isIntegerKeyType,
  similarityToVecMetric,
  declaredCollations,
  sqliteCollateClause,
  sqliteDerivedClause,
  sqliteDialect,
  sqliteTypeFromDesignType,
} from "./sql-builder";
import {
  getSqliteTxGate,
  SqliteTxState,
  type SqliteAdapterOptions,
  type SqliteTxGate,
  type SqliteTxWaitOptions,
} from "./tx-gate";
import type { TSqliteDriver, TSqliteStatementOptions } from "./types";
import { registerBucketFunction } from "./calendar-bucket";
import {
  ftsLanguageWarning,
  ftsPrefixMatch,
  ftsPrefixSpec,
  ftsTokenizer,
  ftsTokenizerMatch,
  quoteFtsTerm,
  validateFtsTokenizers,
} from "./fts-term";

/** The column a search page carries each row's rowid in while `$snippet` is computed. */
const SNIPPET_ROWID = "__atscript_rowid";

/** How a search runs — see `SqliteAdapter._searchPlan`. */
interface TSearchPlan {
  index: TDbIndex;
  predicate: TSqlFragment;
  join: boolean;
  textFields: number;
  /** The index's integer members — their arms, `t.`-qualified, lead the ranked text path. */
  integer: TDbIndexField[];
}

/**
 * Whether `error` is an `SQLITE_BUSY` driver error — another connection held
 * the database lock past `busy_timeout`. Any extended busy code counts (`code`
 * starting with `SQLITE_BUSY`, or a numeric `errcode` whose primary code is
 * 5); `SQLITE_LOCKED` (6) is a conflict on the same connection, not
 * contention. A `DbError` never is.
 */
function isBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, errcode } = error as { code?: unknown; errcode?: unknown };
  return (
    (typeof code === "string" && code.startsWith("SQLITE_BUSY")) ||
    (typeof errcode === "number" && (errcode & 0xff) === 5)
  );
}

/**
 * The retryable `LOCK_TIMEOUT` of an {@link isBusy} driver error, with the
 * driver error as `cause`; any other error as is (so mapping twice is harmless).
 */
function mapBusy(error: unknown): unknown {
  return isBusy(error)
    ? new DbError("LOCK_TIMEOUT", [{ path: "", message: (error as Error).message }], undefined, {
        cause: error,
      })
    : error;
}

/**
 * A statement's driver error as the `DbError` it means: `SQLITE_BUSY` →
 * {@link mapBusy}'s `LOCK_TIMEOUT`, an `integer overflow` (a `SUM()` of a
 * `long` beyond 64 bits) → the "Arithmetic overflow" 400.
 */
function mapStatementError(error: unknown): unknown {
  return sqliteDialect.mapQueryError?.(error, false) ?? mapBusy(error);
}

/**
 * The refusal of a CHECK constraint or a trigger (`RAISE(ABORT | FAIL |
 * ROLLBACK, text)`) as `RULE_VIOLATION`, by its extended result code: `code`
 * (better-sqlite3) or `errcode` (node:sqlite) 275 / 1811. A foreign key's
 * RESTRICT carries the trigger's code too — ask for it first.
 */
function mapRuleViolation(error: Error): DbError | undefined {
  const { code, errcode, message } = error as Error & { code?: unknown; errcode?: unknown };
  if (code === "SQLITE_CONSTRAINT_CHECK" || errcode === 275) {
    // The name of the constraint, or the text of one without a name
    const name = /^CHECK constraint failed: ([\w$]+)$/.exec(message)?.[1];
    return ruleViolation(message, error, name);
  }
  return code === "SQLITE_CONSTRAINT_TRIGGER" || errcode === 1811
    ? ruleViolation(message, error)
    : undefined;
}

/** The {@link TSqliteStatementOptions} of a row read / insert of a table with a `long` column. */
const BIG_INTS: TSqliteStatementOptions = Object.freeze({ bigInts: true });

/** The most neighbours one vec0 query returns. */
const VEC0_MAX_K = 4096;

/**
 * An equality comparand as vec0 takes it for a partition column of `sqlType`,
 * `undefined` when it cannot be pushed down (no such column, an operator, a
 * value of another type).
 */
function vecPartitionValue(sqlType: string | undefined, value: unknown): unknown {
  if (sqlType === "TEXT") return typeof value === "string" ? value : undefined;
  if (sqlType !== "INTEGER") return undefined;
  if (typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1n : 0n;
  return typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
}

/** One key part of an index, as the drift comparison reads it. */
function indexPart(column: string, desc: boolean): string {
  return desc ? `${column} DESC` : column;
}

/** Runs the synchronous `fn`, rethrowing an `SQLITE_BUSY` as {@link mapBusy}'s `LOCK_TIMEOUT`. */
function busyMapped<R>(fn: () => R): R {
  try {
    return fn();
  } catch (error) {
    throw mapBusy(error);
  }
}

/**
 * A vector as sqlite-vec's compact form: float32, 4 bytes per number, in the
 * host's byte order — the order sqlite-vec reads a BLOB in. The stored
 * vector, its decode and the KNN query vector all use it.
 */
function float32Blob(values: readonly number[]): Buffer {
  return Buffer.from(new Float32Array(values).buffer);
}

/**
 * Whether `field` is a JSON-stored array of numbers — a column that may hold
 * a vector this adapter stored as a Float32 BLOB without being declared one
 * (see `formatValue`).
 */
function isNumberArrayField(field: TDbFieldMeta): boolean {
  const type = field.type.type;
  return (
    field.storage === "json" &&
    type.kind === "array" &&
    type.of.type.kind === "" &&
    type.of.type.designType === "number"
  );
}

/**
 * The numbers of a {@link float32Blob}; any other read value as is — JSON
 * text is the mapper's to parse, and a blob whose length is not a multiple
 * of 4 is no vector this adapter wrote. The bytes are copied into a fresh
 * buffer first: a driver's blob is often a slice of a pooled `ArrayBuffer` at
 * an offset a `Float32Array` view cannot start at (it needs 4-byte alignment).
 */
function decodeFloat32Blob(value: unknown): unknown {
  if (!(value instanceof Uint8Array) || value.byteLength % 4 !== 0) return value;
  return Array.from(new Float32Array(new Uint8Array(value).buffer));
}

/** A number to a `TEXT` column: bound as a REAL, SQLite would keep it as `"5.0"`. */
function numberToText(value: unknown): unknown {
  return typeof value === "number" ? String(value) : value;
}

/**
 * A decimal to its `REAL` column: numeric text as its number
 * — the REAL SQLite stores for it — so a filter's text comparand compares by
 * value against a column without the `REAL` affinity too (an aggregation
 * view's `SUM`).
 */
function decimalToReal(value: unknown): unknown {
  if (typeof value !== "string" || value.trim() === "") return value;
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

/**
 * A COMPUTED decimal — a `sum` / `avg` of a `REAL` decimal column — as its
 * text with 15 significant digits, the digits a double holds exactly, so the
 * sum of `0.1` and `0.2` reads `"0.3"`, not `"0.30000000000000004"`; the
 * number, or its text when the core read the column first. A
 * stored decimal reads with every digit its double has.
 */
function roundComputedDecimal(value: unknown): unknown {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n)
    ? toDecimalString(Number(n.toPrecision(15)))
    : value;
}

/**
 * The aliases of an aggregate level holding a computed decimal
 * ({@link roundComputedDecimal}): a `sum` / `avg` of a decimal, an `avg` of a
 * `long` (a `REAL`; a long's `sum` is an exact INTEGER) and,
 * at the outer level of a two-level aggregate, a `min` / `max` / `first` /
 * `last` or group key over an inner one.
 */
function computedDecimals(controls: DbControls): Set<string> {
  const select = controls.$select;
  const inner = controls.$from ? computedDecimals(controls.$from) : undefined;
  const out = new Set<string>();
  for (const expr of select?.aggregates ?? []) {
    const field = expr.$field;
    if (typeof field !== "string") continue;
    const designType = select!.sources.get(field)?.designType;
    if (!exactKindOf(designType)) continue;
    const pick = expr.$fn === "min" || expr.$fn === "max";
    const computed = expr.$fn === "avg" || (expr.$fn === "sum" && designType === "decimal");
    if (computed || (pick && inner?.has(field))) {
      out.add(resolveAlias(expr));
    }
  }
  if (inner?.size) {
    for (const fl of select?.firstLast ?? []) if (inner.has(fl.column)) out.add(fl.alias);
    for (const key of (controls.$groupBy ?? []) as string[]) if (inner.has(key)) out.add(key);
  }
  return out;
}

/** The numbers of JSON text holding an array of numbers, else `undefined`. */
function jsonNumberArray(text: string): number[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return Array.isArray(parsed) && parsed.every((n) => typeof n === "number") ? parsed : undefined;
}

/**
 * SQLite adapter for {@link AtscriptDbTable}.
 *
 * Accepts any {@link TSqliteDriver} implementation — the actual SQLite engine
 * is fully swappable (better-sqlite3, node:sqlite, sql.js, etc.).
 *
 * Usage:
 * ```typescript
 * import { BetterSqlite3Driver } from '@atscript/db-sqlite'
 *
 * const driver = new BetterSqlite3Driver(':memory:')
 * const adapter = new SqliteAdapter(driver)
 * const users = new AtscriptDbTable(UsersType, adapter)
 * ```
 */
export class SqliteAdapter extends BaseDbAdapter {
  override supportsNativeValueDefaults(): boolean {
    return true;
  }

  /**
   * Every calendar-bucket unit when the driver could register the
   * `atscript_bucket` UDF (at construction — see {@link registerBucketFunction}),
   * none otherwise (`BUCKET_NOT_SUPPORTED`, a clean 400).
   */
  override calendarBucketUnits(): ReadonlySet<BucketUnit> {
    return this._hasBucketFn ? ALL_BUCKET_UNITS : super.calendarBucketUnits();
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

  /** `$nulls` / `@db.sort.nulls` NULL placement — `NULLS FIRST` / `NULLS LAST`. */
  override supportsNullsPlacement(): boolean {
    return true;
  }

  override readonly emptyValues = "unknown";

  /**
   * Locking reads are accepted as a no-op: every transaction
   * starts with `BEGIN IMMEDIATE`, which holds the database write lock, so
   * reads inside it are current and no other writer can run until it ends.
   */
  override supportsReadLocks(): boolean {
    return true;
  }

  /** Every level — a `BEGIN IMMEDIATE` transaction is serializable. */
  override isolationLevels(): ReadonlySet<TDbIsolationLevel> {
    return ALL_ISOLATION_LEVELS;
  }

  protected override _inherentIsolation(): TDbIsolationLevel {
    return "serializable";
  }

  /** Computed view columns and first-row joins. */
  override viewCapabilities(): ReadonlySet<TViewCapability> {
    return ALL_VIEW_CAPABILITIES;
  }

  /**
   * See BaseDbAdapter.viewRenderRevision. "1", and the columns: a view that counts the
   * different texts of a `'nocase'` field with a condition. Any other view has none.
   */
  override viewRenderRevision(): string | undefined {
    const view = this._table.isView ? (this._table as unknown as AtscriptDbView) : undefined;
    if (!view || view.isExternal) return undefined;
    const loose = view
      .getViewColumnMappings()
      .filter((c) => c.aggFn === "countDistinct" && c.aggFilter && c.collate === "nocase");
    return loose.length > 0 ? "1:" + loose.map((c) => c.viewColumn).join(",") : undefined;
  }

  /** INSERT text per column signature (rows of one table share a handful of shapes). */
  private readonly _insertSql = new InsertSqlCache(sqliteDialect);
  private _pkColumnsMemo?: { src: readonly string[]; cols: string[] };
  private _searchIndexesMemo?: { src: Map<string, TDbIndex>; list: TSearchIndexInfo[] };

  // ── Vector search state ─────────────────────────────────────────────────
  /** Whether the SQLite connection has the sqlite-vec extension loaded. */
  private _supportsVector: boolean | undefined;
  /** Whether SQLite math functions (radians/asin/...) are available — geo search. */
  private _supportsMathFns: boolean | undefined;
  /** Vector fields: field path → { dimensions, similarity, indexName }. */
  private _vectorFields = new Map<
    string,
    { dimensions: number; similarity: string; indexName: string }
  >();
  /** Default similarity thresholds per vector index (from @db.search.vector.threshold). */
  private _vectorThresholds = new Map<string, number>();
  /** Partition filter fields per vector index (from @db.search.filter). Field paths. */
  private _vectorPartitionFields = new Map<string, string[]>();

  /** Per-driver transaction gate (shared by every adapter over this driver). */
  private readonly _gate: SqliteTxGate;
  /** Open {@link _atomically} units of the current (synchronous) call. */
  private _unitDepth = 0;
  private readonly _txOptions: SqliteAdapterOptions;
  /** `ftsTokenizers` — the FTS5 tokenizer per fulltext language. */
  private readonly _ftsTokenizers: SqliteAdapterOptions["ftsTokenizers"];
  /** `ftsPrefix` as the FTS5 `prefix` value (`"2 3"`), `undefined` when unset. */
  private readonly _ftsPrefix: string | undefined;
  /** Whether the driver has the calendar-bucket UDF — fixed at construction, when it is registered. */
  private readonly _hasBucketFn: boolean;

  constructor(
    protected readonly driver: TSqliteDriver,
    options?: SqliteAdapterOptions,
  ) {
    super();
    this._gate = getSqliteTxGate(driver);
    const { viewJoinPruning, ftsTokenizers, ftsPrefix, ...txOptions } = options ?? {};
    validateFtsTokenizers(ftsTokenizers);
    this._txOptions = txOptions;
    this._ftsTokenizers = ftsTokenizers;
    this._ftsPrefix = ftsPrefixSpec(ftsPrefix);
    this.viewJoinPruning = viewJoinPruning !== false;
    this.driver.exec("PRAGMA foreign_keys = ON");
    // Eager and once per driver: tables sharing a driver may be created and
    // queried in any order, so the UDF (and the capability answer) must not
    // depend on which adapter aggregates first.
    this._hasBucketFn = registerBucketFunction(driver);
  }

  /**
   * Whether a scanned field is a `long` — the table's INTEGERs
   * are then read as bigints ({@link _rowOpts}), so its `number` fields read
   * through a `fromStorage` ({@link formatValue}). Known before the
   * formatters are built; a superset of `longFields` (a long inside a JSON or
   * encrypted value counts too), so a bigint never reaches a number field.
   */
  private _hasLong = false;

  override onFieldScanned(
    field: string,
    type: unknown,
    metadata: TMetadataMap<AtscriptMetadata>,
  ): void {
    if (type && resolveDesignType(type as TAtscriptAnnotatedType) === "long") this._hasLong = true;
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
      const threshold = metadata.get("db.search.vector.threshold") as number | undefined;
      if (threshold !== undefined) {
        this._vectorThresholds.set(indexName, threshold);
      }
    }
    // @db.search.filter (generic) — each entry is a plain string (the index name)
    for (const indexName of metadata.get("db.search.filter") || []) {
      const list = this._vectorPartitionFields.get(indexName);
      if (list) {
        list.push(field);
      } else {
        this._vectorPartitionFields.set(indexName, [field]);
      }
    }
  }

  /**
   * A `$having` comparand of an exact-kind alias: a decimal
   * as its number (a `REAL`, like the column — an aggregate has no affinity,
   * so text never equals it), a long as a BigInt (an `INTEGER`; integer
   * text beyond int64 — a `sum` of longs may compare with one — as a decimal,
   * never a silent `BigInt("")` `0n`).
   */
  override exactComparand(kind: TExactKind, text: string): unknown {
    const long = kind === "long" ? longParam(text) : undefined;
    return typeof long === "bigint" ? long : decimalToReal(text);
  }

  /**
   * A vector field: with sqlite-vec a Float32 BLOB
   * ({@link float32Blob}), the column type `typeMapper` gives it — the mapper
   * hands the formatter JSON text, converted when it holds an array of
   * numbers (anything else is stored as is); without sqlite-vec, JSON text.
   * Rows written before hold JSON text and are not rewritten; a vector
   * changed by an array patch operator is stored as JSON text too
   * (`resolveArrayOps` writes without `toStorage`). Reads take both forms.
   * The extension is probed per value, not here — metadata is built where a
   * busy probe must not run (see {@link _detectVectorSupport}) — so a busy
   * probe fails the write with `LOCK_TIMEOUT`, never stores JSON text.
   *
   * Any other JSON `number[]` column reads a BLOB the same way: a view column
   * reading a vector (the annotation is not passed to a referring field), or
   * a field whose annotation was removed.
   *
   * A `decimal` column is a `REAL`: its numeric text is written and
   * compared as the number ({@link decimalToReal}); an
   * aggregation view's `sum` / `avg` of one reads to 15 significant digits
   * ({@link roundComputedDecimal}).
   *
   * A union of scalars (`string | number`) is a `TEXT` column: a number is
   * written and compared as its plain text ({@link numberToText}).
   *
   * A `long` column is an INTEGER: its canonical text is
   * written and compared as a bigint ({@link longParam}) — exact, and by
   * value against a column without the INTEGER affinity too (a view's
   * `SUM`). On a table or view with a long, INTEGERs are read as bigints
   * ({@link _rowOpts}): its `number` fields read them back as numbers.
   */
  override formatValue(
    field: TDbFieldMeta,
  ): TValueFormatterPair | ((value: unknown) => unknown) | undefined {
    if (field.designType === "decimal" && field.storage !== "json") {
      const computed =
        field.type.metadata.has("db.agg.sum") || field.type.metadata.has("db.agg.avg");
      return computed
        ? { toStorage: decimalToReal, fromStorage: roundComputedDecimal }
        : decimalToReal;
    }
    if (field.storage !== "json" && !field.encrypted) {
      if (field.designType === "long") {
        return longParam;
      }
      if (field.designType === "union") {
        return numberToText;
      }
      if (this._hasLong && (field.designType === "number" || field.designType === "integer")) {
        return { fromStorage: numericToNumber };
      }
    }
    if (!this._vectorFields.has(field.path)) {
      return isNumberArrayField(field) ? { fromStorage: decodeFloat32Blob } : undefined;
    }
    return {
      toStorage: (value: unknown) => {
        if (typeof value === "string") {
          if (!this._detectVectorSupport()) return value;
          const values = jsonNumberArray(value);
          return values ? float32Blob(values) : value;
        }
        if (!Array.isArray(value)) return value;
        return this._detectVectorSupport() ? float32Blob(value as number[]) : JSON.stringify(value);
      },
      fromStorage: decodeFloat32Blob,
    };
  }

  override isVectorSearchable(): boolean {
    if (this._vectorFields.size === 0) {
      return false;
    }
    return this._detectVectorSupport();
  }

  /**
   * Whether sqlite-vec is loaded: the driver's `hasVectorExt`, else a probe,
   * answered once. A busy probe answers nothing — it throws the retryable
   * `LOCK_TIMEOUT` (the caller's write, search or sync fails, the next call
   * probes again).
   */
  private _detectVectorSupport(): boolean {
    if (this._supportsVector !== undefined) {
      return this._supportsVector;
    }
    // Prefer the driver's authoritative capability flag; fall back to a probe for drivers
    // that don't expose `hasVectorExt`.
    if (this.driver.hasVectorExt !== undefined) {
      this._supportsVector = this.driver.hasVectorExt;
    } else {
      try {
        this.driver.get("SELECT vec_version()");
        this._supportsVector = true;
      } catch (error) {
        if (isBusy(error)) throw mapBusy(error);
        this._supportsVector = false;
      }
    }
    if (!this._supportsVector && this._vectorFields.size > 0) {
      this._log(
        "[atscript-db-sqlite] sqlite-vec extension not available — vector fields will be stored as JSON TEXT (no similarity search).",
      );
    }
    return this._supportsVector;
  }

  // ── Transaction primitives ────────────────────────────────────────────────
  //
  // One synchronous connection per driver → at most one transaction may be
  // open at a time, and no statement from another async context may run
  // while it is (it would execute INSIDE that transaction). `_beginTransaction`
  // takes the per-driver FIFO gate before `BEGIN IMMEDIATE`; every CRUD /
  // read / aggregate / search statement goes through `_stmt`, which waits
  // for the gate unless the current context owns the transaction (or holds
  // the connection exclusively). The same rule applies to schema methods:
  // a method whose body is synchronous from the gate check to its last
  // statement goes through `_stmt` too (nothing can interleave with a
  // synchronous segment); only methods that `await` between statements or
  // flip connection-level PRAGMAs hold the connection with
  // `_withExclusiveConnection`.
  //
  // Busy: `_stmt`, `_withExclusiveConnection`, `BEGIN` and `COMMIT` turn
  // `SQLITE_BUSY` into the retryable `LOCK_TIMEOUT` (`mapBusy`; `this.driver` stays raw — it is the
  // gate key). The failing statement did not run; earlier statements of a
  // non-transactional schema call may have applied. Code inside them that
  // catches and classifies errors (the index diff's failure collector, the
  // capability probes) must map — or test `isBusy` — first: it sees the raw error.

  private _waitOpts(): SqliteTxWaitOptions {
    return { ...this._txOptions, logger: this.logger };
  }

  /** Every adapter over this driver shares one transaction — and one gate. */
  protected override _transactionOwner(): unknown {
    return this.driver;
  }

  /** Inside our own transaction, or holding the connection exclusively. */
  private _ownsConnection(): boolean {
    return this._getTransactionState() !== undefined || this._gate.heldByCurrentContext;
  }

  /**
   * Runs one synchronous driver statement. Inside our own transaction (or an
   * exclusive hold) it runs immediately; otherwise it waits until no
   * transaction is open on the connection. The `held` check and the statement
   * run in the same synchronous segment, so they cannot interleave with a
   * `BEGIN` from another context. A busy statement rejects with `LOCK_TIMEOUT`.
   */
  private async _stmt<R>(fn: () => R): Promise<R> {
    try {
      // Fast path first: when nothing holds the gate there is no ownership
      // question to answer (no async-local lookups).
      if (!this._gate.held || this._ownsConnection()) {
        return fn();
      }
      return await this._gate.runWhenFree(fn, this._waitOpts());
    } catch (error) {
      throw mapStatementError(error);
    }
  }

  /**
   * The statement options of a row read or an insert of this table / view:
   * {@link BIG_INTS} when it has a `long` column
   * (`TableMetadata.longFields`) — its INTEGERs read exactly, as bigints
   * (the core reads a long as its text, a `number` through {@link formatValue}'s
   * `fromStorage`) — else none, so every other statement runs as before.
   */
  private _rowOpts(): TSqliteStatementOptions | undefined {
    this._bigInts ??= this._table.getMetadata().longFields.size > 0;
    return this._bigInts ? BIG_INTS : undefined;
  }

  /** {@link _rowOpts}' answer, once the table's metadata is built. */
  private _bigInts?: boolean;

  /**
   * Holds the connection for the duration of `fn` WITHOUT opening a
   * transaction: no other context's statement or transaction can interleave.
   * Meant for the schema entry points that `await` mid-body or toggle
   * connection-level PRAGMAs (`ensureTable`, `recreateTable`, `dropColumns`,
   * `dropTablesByName`, `syncIndexes`) — their DDL must not land inside a
   * request's transaction (PRAGMA changes are no-ops inside one). Inside our
   * own transaction `fn` runs directly; re-entrant for the same async
   * context; nested `withTransaction` calls inside `fn` still BEGIN/COMMIT
   * on the held connection. A busy step rejects with `LOCK_TIMEOUT`, after
   * `fn`'s own `finally` blocks restored the connection's PRAGMAs.
   */
  protected async _withExclusiveConnection<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return this._getTransactionState() !== undefined
        ? await fn()
        : await this._gate.runExclusive(fn, this._waitOpts());
    } catch (error) {
      throw mapBusy(error);
    }
  }

  protected override async _beginTransaction(): Promise<SqliteTxState> {
    // Inside an exclusive hold the connection is already ours — no re-acquire.
    const holdsGate = !this._gate.heldByCurrentContext;
    if (holdsGate) {
      await this._gate.acquire(this._waitOpts());
    }
    const state = new SqliteTxState(this._gate, holdsGate);
    try {
      // IMMEDIATE: take the RESERVED lock up front so a cross-process writer
      // waits on busy_timeout instead of failing mid-transaction on upgrade.
      this._log("BEGIN IMMEDIATE");
      this.driver.exec("BEGIN IMMEDIATE");
    } catch (error) {
      // A busy BEGIN opened nothing and ran nothing: free the gate and report
      // the retryable LOCK_TIMEOUT
      state.release();
      throw mapBusy(error);
    }
    return state;
  }

  // The base class only ever hands back the state `_beginTransaction` returned
  // for THIS driver (transaction state is branded by owner).
  protected override async _commitTransaction(state: unknown): Promise<void> {
    try {
      this._log("COMMIT");
      this.driver.exec("COMMIT");
    } catch (error) {
      // A failed COMMIT (SQLITE_BUSY: a reader holds SHARED in rollback-journal
      // mode) leaves the transaction open: the gate stays held until
      // `withTransaction`'s ROLLBACK releases it, so no waiter enters meanwhile.
      throw mapBusy(error);
    }
    (state as SqliteTxState).release();
  }

  protected override async _rollbackTransaction(state: unknown): Promise<void> {
    try {
      this._log("ROLLBACK");
      this.driver.exec("ROLLBACK");
    } finally {
      (state as SqliteTxState).release();
    }
  }

  /** SQLite does not use schemas — override to always exclude schema. */
  override resolveTableName(): string {
    return super.resolveTableName(false);
  }

  /**
   * The FROM source of a read of this adapter's table or view: a managed
   * view read that needs only some of its LEFT joins reads an inline,
   * pruned definition (`viewReadSource`) — SQLite omits an
   * unused LEFT JOIN only in a non-aggregate query, so a view's `COUNT(*)`
   * and aggregates otherwise probe every join. Off with `viewJoinPruning: false`.
   */
  private _readSource(
    query: DbQuery,
    kind: TReadColumnsKind,
    partitionBy?: readonly string[],
  ): TSqlFromSource {
    const name = this.resolveTableName();
    return this.viewJoinPruning
      ? viewReadSource(sqliteDialect, this._table, name, query, kind, partitionBy)
      : name;
  }

  /**
   * Relational predicates (`$some` / `$none`) render as correlated
   * `[NOT] EXISTS` subqueries — in reads and in mutation filters alike.
   */
  override supportsRelationFilters(_mode: "read" | "write"): boolean {
    return true;
  }

  /** SQLite enforces FK constraints natively via PRAGMA foreign_keys. */
  override supportsNativeForeignKeys(): boolean {
    return true;
  }

  // ── ID preparation ─────────────────────────────────────────────────────────

  override prepareId(id: unknown, _fieldType: unknown): unknown {
    // SQLite uses integer or text PKs — no transformation needed
    return id;
  }

  /**
   * Wraps a write operation to catch native SQLite constraint errors
   * and rethrow as structured `DbError`.
   */
  private _wrapConstraintError<R>(fn: () => R, row?: Record<string, unknown>): R {
    try {
      return fn();
    } catch (error: unknown) {
      if (error instanceof Error) {
        if (error.message.includes("FOREIGN KEY constraint failed")) {
          // SQLite never names the failing key: probe the written row's keys.
          const hint = row ? this._probeFkViolation(row) : {};
          throw constraintViolation("FK_VIOLATION", hint, error.message);
        }
        // A key of the INTEGER PRIMARY KEY that is no 64-bit integer (any other
        // INTEGER column stores such a number as REAL).
        if (error.message.includes("datatype mismatch")) throw numericOutOfRangeError();
        // `UNIQUE constraint failed: t.a, t.b` — every column of the key.
        const unique = error.message.match(/UNIQUE constraint failed:\s*(.+)$/);
        if (unique) {
          const columns = unique[1]!
            .split(",")
            .map((c) => c.trim().replace(/^.*\./, ""))
            .filter(Boolean);
          throw constraintViolation("CONFLICT", { columns }, error.message);
        }
        throw mapRuleViolation(error) ?? error;
      }
      throw error;
    }
  }

  /**
   * What SQLite's `FOREIGN KEY constraint failed` leaves out: the physical
   * columns of the first foreign key whose (non-null) value in `row` names no
   * target row, or, when every key of `row` has its target, `restrict` — other
   * rows reference the one written. Empty when that cannot be told. Runs only
   * on that error path.
   */
  private _probeFkViolation(row: Record<string, unknown>): TDbConstraintHint {
    let restrict = true;
    for (const fk of this._table.foreignKeys.values()) {
      const columns = fk.physicalFields ?? fk.fields;
      const values = columns.map((c) => row[c]);
      if (values.some((v) => v === null || v === undefined)) {
        // a composite key changed in part: the other part is not in `row`
        if (values.some((v) => v !== null && v !== undefined)) {
          restrict &&= !values.includes(undefined);
        }
        continue;
      }
      const targets = fk.physicalTargetFields ?? fk.targetFields;
      const where = targets.map((c) => `"${esc(c)}" = ?`).join(" AND ");
      const sql = `SELECT 1 AS hit FROM "${esc(fk.targetTable)}" WHERE ${where} LIMIT 1`;
      try {
        if (!this.driver.get(sql, values)) return { columns: [...columns] };
      } catch {
        // A probe failure leaves the error unattributed.
        restrict = false;
      }
    }
    return restrict ? { restrict } : {};
  }

  // ── CRUD: Insert ───────────────────────────────────────────────────────────

  async insertOne(data: Record<string, unknown>): Promise<TDbInsertResult> {
    const { sql, params } = this._insertSql.build(this.resolveTableName(), data);
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params, this._rowOpts()), data),
    );
    return { insertedId: this._resolveInsertedId(data, result.lastInsertRowid) };
  }

  async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    // One row is one statement — atomic on its own, no transaction needed.
    if (data.length === 1) {
      const { insertedId } = await this.insertOne(data[0]!);
      return { insertedCount: 1, insertedIds: [insertedId] };
    }
    return this.withTransaction(async () => {
      const tableName = this.resolveTableName();
      // Inside the transaction the connection is ours: one synchronous run
      // inserts every row (single-row INSERTs — RETURNING order of a
      // multi-row INSERT is unspecified, and it is not faster here).
      const ids = await this._stmt(() => {
        const out: unknown[] = [];
        for (const row of data) {
          const { sql, params } = this._insertSql.build(tableName, row);
          this._log(sql, params);
          const result = this._wrapConstraintError(
            () => this.driver.run(sql, params, this._rowOpts()),
            row,
          );
          out.push(this._resolveInsertedId(row, result.lastInsertRowid));
        }
        return out;
      });
      return { insertedCount: ids.length, insertedIds: ids };
    });
  }

  override supportsInsertIgnore(): boolean {
    return true;
  }

  /**
   * Per row `INSERT … ON CONFLICT DO NOTHING` (covers the primary key and every
   * unique index; NOT NULL / CHECK / FK still raise — never `INSERT OR IGNORE`).
   * `changes === 0` marks a skipped row.
   */
  override async insertManyIgnore(
    data: Array<Record<string, unknown>>,
  ): Promise<TDbInsertIgnoreSlot[]> {
    // One synchronous run inserts every row (as insertMany); one row is one
    // statement — atomic on its own, no transaction needed.
    const run = () =>
      this._stmt(() => {
        const tableName = this.resolveTableName();
        return data.map((row): TDbInsertIgnoreSlot => {
          const built = this._insertSql.build(tableName, row);
          const sql = `${built.sql} ON CONFLICT DO NOTHING`;
          const params = built.params;
          this._log(sql, params);
          const result = this._wrapConstraintError(
            () => this.driver.run(sql, params, this._rowOpts()),
            row,
          );
          return result.changes === 0
            ? null
            : { insertedId: this._resolveInsertedId(row, result.lastInsertRowid) };
        });
      });
    return data.length === 1 ? run() : this.withTransaction(run);
  }

  // ── CRUD: Read ─────────────────────────────────────────────────────────────

  async findOne(query: DbQuery): Promise<Record<string, unknown> | null> {
    const where = buildWhere(query.filter);
    const controls = { ...query.controls, $limit: 1 };
    const { sql, params } = buildSelect(this._readSource(query, "rows"), where, controls);
    this._log(sql, params);
    return this._stmt(() => this.driver.get(sql, params, this._rowOpts()));
  }

  async findMany(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    const where = buildWhere(query.filter);
    const { sql, params } = buildSelect(this._readSource(query, "rows"), where, query.controls);
    this._log(sql, params);
    return this._stmt(() => this.driver.all(sql, params, this._rowOpts()));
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
      sqliteDialect,
      this._readSource(query, "rows", partitionBy),
      where,
      query.controls,
      partitionBy,
    );
    this._log(sql, params);
    return stripPartitionRowNumber(
      await this._stmt(() => this.driver.all(sql, params, this._rowOpts())),
    );
  }

  /**
   * Page + total in one synchronous segment: the filter's WHERE is built once
   * for both statements, and both read the same snapshot. A subclass that
   * overrides `findMany` / `count` keeps the base behaviour (both through them).
   */
  override async findManyWithCount(
    query: DbQuery,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    if (
      this.findMany !== SqliteAdapter.prototype.findMany ||
      this.count !== SqliteAdapter.prototype.count
    ) {
      return super.findManyWithCount(query);
    }
    const where = buildWhere(query.filter);
    const { sql, params } = buildSelect(this._readSource(query, "rows"), where, query.controls);
    const countSql = this._countSql(query, where);
    this._log(sql, params);
    this._log(countSql, where.params);
    return this._stmt(() => ({
      data: this.driver.all(sql, params, this._rowOpts()),
      count: this.driver.get<{ cnt: number }>(countSql, where.params)?.cnt ?? 0,
    }));
  }

  /** `SELECT COUNT(*) as cnt FROM <source> WHERE <where>` of a count read. */
  private _countSql(query: DbQuery, where: TSqlFragment): string {
    const source = fromSourceSql(sqliteDialect, this._readSource(query, "count"));
    return `SELECT COUNT(*) as cnt FROM ${source} WHERE ${where.sql}`;
  }

  async count(query: DbQuery): Promise<number> {
    const where = buildWhere(query.filter);
    const sql = this._countSql(query, where);
    this._log(sql, where.params);
    const row = await this._stmt(() => this.driver.get<{ cnt: number }>(sql, where.params));
    return row?.cnt ?? 0;
  }

  async aggregate(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    // Grouped-search contract: see `resolveAggregateSearch`. The FTS5 predicate
    // goes in the pre-aggregation WHERE rather than a JOIN, because the
    // aggregate builders render their own unaliased FROM.
    const search = resolveAggregateSearch(query.controls);
    // A grouped search correlates its FTS rows with the view's own name
    const tableName: TSqlFromSource = search
      ? this.resolveTableName()
      : this._readSource(query, "aggregate");
    const where = search
      ? andWhere(
          this._buildSearchPredicate(search.text, search.indexName),
          buildWhere(query.filter),
        )
      : buildWhere(query.filter);

    if (query.controls.$count) {
      const { sql, params } = buildAggregateCount(tableName, where, query.controls);
      this._log(sql, params);
      const row = await this._stmt(() => this.driver.get<{ count: number }>(sql, params));
      return [{ count: row?.count ?? 0 }];
    }

    const { sql, params } = buildAggregateSelect(tableName, where, query.controls);
    this._log(sql, params);
    const rows = await this._stmt(() => this.driver.all(sql, params, this._rowOpts()));
    const computed = computedDecimals(query.controls);
    if (computed.size > 0) {
      for (const row of rows) {
        for (const alias of computed) row[alias] = roundComputedDecimal(row[alias]);
      }
    }
    return rows;
  }

  // ── CRUD: Update ───────────────────────────────────────────────────────────

  // oxlint-disable-next-line max-params
  async updateOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    expectedVersion?: number,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const where = this._oneRowWhere(filter);
    const versionColumn = this._versionColumnFor(opts, expectedVersion);
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      data,
      where,
      ops,
      versionColumn,
      expectedVersion,
    );
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params), data),
    );
    return { matchedCount: result.changes, modifiedCount: result.changes };
  }

  /**
   * Bounded writes through an ordered, limited rowid subquery
   * (`rowid IN (SELECT rowid … ORDER BY … LIMIT n)`) — no
   * `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` build needed.
   */
  override supportsWriteLimit(): boolean {
    return true;
  }

  /** One writer at a time: the rowid pick and the write run as one statement, never interleaved. */
  override writeLimitIsAtomic(): boolean {
    return true;
  }

  /**
   * The WHERE of a single-row write: `filter`'s narrowed to its first row —
   * `rowid = (SELECT rowid … LIMIT 1)` — or `filter`'s own when it is an
   * exact primary key, which pins at most one row already.
   */
  private _oneRowWhere(filter: FilterExpr): TSqlFragment {
    const where = buildWhere(filter);
    // before the key read: an adapter without a table throws its own error
    const tableName = this.resolveTableName();
    if (isExactKeyFilter(filter, this._pkColumns())) return where;
    return {
      sql: `rowid = (SELECT rowid FROM "${esc(tableName)}" WHERE ${where.sql} LIMIT 1)`,
      params: where.params,
    };
  }

  /** `where` narrowed to a bounded write's rows, or `where` itself when unbounded. */
  private _boundedWhere(where: TSqlFragment, bound: TDbWriteLimit | undefined): TSqlFragment {
    if (!bound) return where;
    const quotedTable = `"${esc(this.resolveTableName())}"`;
    return writeLimitWhere(sqliteDialect, quotedTable, ["rowid"], where, bound);
  }

  async updateMany(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const where = this._boundedWhere(buildWhere(filter), opts?.limit);
    const versionColumn = this._versionColumnFor(opts);
    const { sql, params } = buildUpdate(this.resolveTableName(), data, where, ops, versionColumn);
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params), data),
    );
    return { matchedCount: result.changes, modifiedCount: result.changes };
  }

  // ── CRUD: Replace ──────────────────────────────────────────────────────────

  override supportsReplaceKeep(): boolean {
    return true;
  }

  async replaceOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    expectedVersion?: number,
    opts?: TDbReplaceOptions,
  ): Promise<TDbUpdateResult> {
    const where = this._oneRowWhere(filter);
    const versionColumn = this._table.versionColumnPhysical;
    // Use UPDATE instead of DELETE+INSERT to avoid triggering CASCADE deletes.
    // Full replace: every column is assigned — omitted ones
    // become NULL — so the result matches the whole-row replace of the
    // document adapters instead of silently merging with the old row.
    const full = fillReplacePayload(
      data,
      replaceColumnsFor(this._table.fieldDescriptors, this.nativeDefaultFns()),
      versionColumn,
      [...this._table.onUpdateIncPhysical, ...(opts?.keep ?? [])],
    );
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      full,
      where,
      this._onUpdateIncOps(),
      versionColumn,
      expectedVersion,
    );
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params), full),
    );
    return { matchedCount: result.changes, modifiedCount: result.changes };
  }

  async replaceMany(filter: FilterExpr, data: Record<string, unknown>): Promise<TDbUpdateResult> {
    // For replaceMany we do a full UPDATE (set all columns)
    const where = buildWhere(filter);
    const versionColumn = this._table.versionColumnPhysical;
    const { sql, params } = buildUpdate(
      this.resolveTableName(),
      data,
      where,
      this._onUpdateIncOps(),
      versionColumn,
    );
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params), data),
    );
    return { matchedCount: result.changes, modifiedCount: result.changes };
  }

  // ── CRUD: Delete ───────────────────────────────────────────────────────────

  async deleteOne(filter: FilterExpr): Promise<TDbDeleteResult> {
    const where = this._oneRowWhere(filter);
    const { sql, params } = buildDelete(this.resolveTableName(), where);
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params)),
    );
    return { deletedCount: result.changes };
  }

  async deleteMany(filter: FilterExpr, opts?: TDbDeleteManyOptions): Promise<TDbDeleteResult> {
    const where = this._boundedWhere(buildWhere(filter), opts?.limit);
    const { sql, params } = buildDelete(this.resolveTableName(), where);
    this._log(sql, params);
    const result = await this._stmt(() =>
      this._wrapConstraintError(() => this.driver.run(sql, params)),
    );
    return { deletedCount: result.changes };
  }

  // ── Schema ─────────────────────────────────────────────────────────────────

  /**
   * SQLite accepts forward FK references, so a foreign-key cycle is created
   * inline in any order — `opts.deferForeignKeysTo` is accepted and ignored.
   */
  async ensureTable(_opts?: TEnsureTableOptions): Promise<void> {
    return this._withExclusiveConnection(async () => {
      // Structural check (never `instanceof`): a bundle may carry two copies of
      // @atscript/db, and a false `instanceof` would create an empty table here.
      if (this._table.isView) {
        return this.ensureView();
      }
      const sql = buildCreateTable(
        this.resolveTableName(),
        this._table.fieldDescriptors,
        this._table.foreignKeys,
        { typeMapper: (field) => this.typeMapper(field) },
      );
      this._log(sql);
      this.driver.exec(sql);

      // Seed sqlite_sequence for @db.default.increment with start value
      this._seedIncrementStart();
    });
  }

  private _incrementSeeded = false;

  /**
   * Seeds the sqlite_sequence table for auto-increment fields that have a start value,
   * when the table has no entry yet. Runs once per adapter instance and recreate.
   * The flag is set once the seed ran: a failed (busy) seed is retried by the
   * next `ensureTable`.
   */
  private _seedIncrementStart(): void {
    if (this._incrementSeeded) {
      return;
    }
    const tableName = this.resolveTableName();
    const def = autoIncrementKey(this._table.fieldDescriptors)?.defaultValue;
    if (def?.kind === "fn" && typeof def.start === "number") {
      // (sqlite_sequence has no unique key: OR IGNORE alone would add a second row)
      const seedSql = `INSERT OR IGNORE INTO sqlite_sequence(name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)`;
      const params = [tableName, def.start - 1, tableName];
      this._log(seedSql, params);
      this.driver.run(seedSql, params);
    }
    this._incrementSeeded = true;
  }

  /**
   * Gives `newTable`, which takes the place of `table`, its auto-increment
   * position: the copied rows alone would give the start value (no rows) or
   * the ids of deleted newest rows again.
   */
  private _keepSequence(table: string, newTable: string): void {
    if (!autoIncrementKey(this._table.fieldDescriptors)) return;
    const last = this.driver.get<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM sqlite_sequence WHERE name = ?",
      [table],
    )?.seq;
    if (last === null || last === undefined) return;
    this.driver.run("DELETE FROM sqlite_sequence WHERE name = ?", [newTable]);
    this.driver.run("INSERT INTO sqlite_sequence(name, seq) VALUES(?, ?)", [newTable, last]);
  }

  async ensureView(): Promise<void> {
    return this._stmt(() => {
      const view = this._table as AtscriptDbView;
      const sql = buildCreateView(
        this.resolveTableName(),
        view.viewPlan,
        view.getViewColumnMappings(),
        (ref) => view.resolveFieldRef(ref),
      );
      this._log(sql);
      this.driver.exec(sql);
    });
  }

  async getExistingColumns(): Promise<TExistingColumn[]> {
    return this.getExistingColumnsForTable(this.resolveTableName());
  }

  async syncColumns(diff: TColumnDiff): Promise<TSyncColumnResult> {
    // One transaction: a column whose rows cannot be filled is not added, or
    // the next run would take it as done.
    return this.withTransaction(async () => {
      const tableName = this.resolveTableName();
      const added: string[] = [];
      const renamed: string[] = [];

      // Renames first (before adds, in case a renamed column is referenced)
      for (const { field, oldName } of diff.renamed ?? []) {
        const ddl = `ALTER TABLE "${esc(tableName)}" RENAME COLUMN "${esc(oldName)}" TO "${esc(field.physicalName)}"`;
        this._log(ddl);
        this.driver.exec(ddl);
        renamed.push(field.physicalName);
      }

      // Adds
      for (const field of diff.added) {
        const sqlType = this.typeMapper(field);
        let ddl = `ALTER TABLE "${esc(tableName)}" ADD COLUMN "${esc(field.physicalName)}" ${sqlType}`;
        if (field.derived) {
          // A VIRTUAL generated column is the only kind ADD COLUMN accepts —
          // and it needs no backfill: existing rows compute it on read.
          ddl += sqliteDerivedClause(field);
        } else {
          if (!field.optional && !field.isPrimaryKey) {
            ddl += " NOT NULL";
          }
          // SQLite ADD COLUMN with NOT NULL requires a DEFAULT; also emit explicit @db.default
          if (field.defaultValue?.kind === "value") {
            ddl += ` DEFAULT ${defaultValueToSqlLiteral(field.designType, field.defaultValue.value)}`;
          } else if (!field.optional && !field.isPrimaryKey) {
            ddl += ` DEFAULT ${emptyValueLiteral(field)}`;
          }
          ddl += sqliteCollateClause(field);
        }
        this._log(ddl);
        this.driver.exec(ddl);
        const generated = generatedValueSql(field);
        if (generated) {
          // The rows that exist get what an insert would have given them
          const fill = `UPDATE "${esc(tableName)}" SET "${esc(field.physicalName)}" = ${generated}`;
          this._log(fill);
          this.driver.exec(fill);
        }
        added.push(field.physicalName);
      }

      return { added, renamed };
    });
  }

  async recreateTable(): Promise<void> {
    return this._withExclusiveConnection(async () => {
      const tableName = this.resolveTableName();
      const tempName = `${tableName}__tmp_${Date.now()}`;

      // Disable FK checks during recreation — referenced tables may be mid-sync.
      // Set outside the transaction: `PRAGMA foreign_keys` is a no-op inside one.
      this.driver.exec("PRAGMA foreign_keys = OFF");
      this.driver.exec("PRAGMA legacy_alter_table = ON");
      try {
        // One transaction: a failed step rolls every step back, so the table
        // keeps its rows and search indexes and no temp table is left behind.
        await this.withTransaction(async () => {
          // Drop FTS / vec shadow tables before rebuild — syncIndexes() will recreate them
          this._dropAllFtsTables(tableName);
          this._dropAllVecTables(tableName);

          // 1. Create new table with temp name
          const createSql = buildCreateTable(
            tempName,
            this._table.fieldDescriptors,
            this._table.foreignKeys,
            { typeMapper: (field) => this.typeMapper(field) },
          );
          this._log(createSql);
          this.driver.exec(createSql);

          // 2. Get columns that exist in both old and new
          // Generated (derived) columns are computed, never inserted — the
          // new table recomputes them from the copied JSON source.
          const existing = await this.getExistingColumns();
          const oldCols = existing.map((c) => c.name);
          const newCols = this._table.storedDescriptors.map((f) => f.physicalName);
          const oldColSet = new Set(oldCols);
          const commonCols = newCols.filter((c) => oldColSet.has(c));

          if (commonCols.length > 0) {
            // 3. Copy data — use COALESCE for columns that became NOT NULL
            const fieldsByName = new Map(
              this._table.fieldDescriptors.map((f) => [f.physicalName, f]),
            );
            const colNames = commonCols.map((c) => `"${esc(c)}"`).join(", ");
            const selectExprs = commonCols
              .map((c) => {
                const field = fieldsByName.get(c);
                if (field && !field.optional && !field.isPrimaryKey) {
                  const fallback =
                    field.defaultValue?.kind === "value"
                      ? defaultValueToSqlLiteral(field.designType, field.defaultValue.value)
                      : emptyValueLiteral(field);
                  return `COALESCE("${esc(c)}", ${fallback}) AS "${esc(c)}"`;
                }
                return `"${esc(c)}"`;
              })
              .join(", ");
            const copySql = `INSERT INTO "${esc(tempName)}" (${colNames}) SELECT ${selectExprs} FROM "${esc(tableName)}"`;
            this._log(copySql);
            this.driver.exec(copySql);

            this._checkNumbers(
              tempName,
              existing
                .filter((c) => c.type === "TEXT" || c.type === "REAL")
                .map((c) => fieldsByName.get(c.name)),
            );
          }

          this._keepSequence(tableName, tempName);
          this._checkUniqueIndexes(tableName, tempName);

          // 4. Drop old, rename new into place. The indexes and triggers somebody added by hand
          // go with the old table: the model's are made again by syncIndexes(), nobody makes these.
          const own = this.driver
            .all<{ type: string; name: string; sql: string }>(
              "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL",
              [tableName],
            )
            // (the triggers of a full-text index begin with the table's name, an old one after a rename)
            .filter((o) => !o.name.startsWith("atscript__") && !/__(fts|vec)__/.test(o.name));
          this.driver.exec(`DROP TABLE IF EXISTS "${esc(tableName)}"`);
          this.driver.exec(`ALTER TABLE "${esc(tempName)}" RENAME TO "${esc(tableName)}"`);
          for (const { type, name, sql } of own) {
            try {
              this.driver.exec(sql);
            } catch (error) {
              throw new Error(
                `The ${type} "${name}" of "${tableName}" is not in the model and does not fit the new table: ${(error as Error).message}. Drop it, then sync again.`,
                { cause: error },
              );
            }
          }
          this._incrementSeeded = false;
          this._seedIncrementStart();
        });
      } finally {
        this.driver.exec("PRAGMA legacy_alter_table = OFF");
        this.driver.exec("PRAGMA foreign_keys = ON");
      }
    });
  }

  /**
   * Fails when a number column of `fields` holds a text, or a whole-number one
   * a fraction: SQLite keeps what does not fit the type.
   */
  private _checkNumbers(table: string, fields: Array<TDbFieldMeta | undefined>): void {
    for (const field of fields) {
      if (!field || field.designType === "boolean") continue;
      const type = this.typeMapper(field);
      if (type !== "REAL" && type !== "INTEGER") continue;
      const name = field.physicalName;
      const misfit = type === "REAL" ? "('text')" : "('text', 'real')";
      const bad = this.driver.get<{ v: unknown }>(
        `SELECT "${esc(name)}" AS v FROM "${esc(table)}" WHERE typeof("${esc(name)}") IN ${misfit} LIMIT 1`,
      );
      if (bad) {
        const kind = typeof bad.v === "string" ? "a number" : "a whole number";
        throw new Error(
          `column "${name}" of "${this.resolveTableName()}" becomes ${kind}, but holds ${JSON.stringify(bad.v)}`,
        );
      }
    }
  }

  /**
   * Fails a rebuild whose rows (another type or collation) a unique index of the table no longer
   * takes: found after it, the table would be left without that index.
   */
  private _checkUniqueIndexes(tableName: string, tempName: string): void {
    const live = this.driver.all<{ name: string; unique: number; origin: string }>(
      `PRAGMA index_list("${esc(tableName)}")`,
    );
    const columnsOf = (name: string) =>
      this.driver
        .all<{ name: string }>(`PRAGMA index_info("${esc(name)}")`)
        .map((c) => `"${esc(c.name)}"`)
        .join(", ");
    const kept = new Set(
      live.filter((i) => i.unique === 1 && i.origin === "c").map((i) => columnsOf(i.name)),
    );
    for (const index of this._table.indexes.values()) {
      const columns = index.fields.map((f) => `"${esc(f.name)}"`).join(", ");
      if (index.type !== "unique" || !kept.has(columns)) continue;
      const probe = `"${esc(tempName)}__unique"`;
      try {
        this.driver.exec(`CREATE UNIQUE INDEX ${probe} ON "${esc(tempName)}" (${columns})`);
        this.driver.exec(`DROP INDEX ${probe}`);
      } catch (error) {
        throw new Error((error as Error).message.replaceAll(tempName, tableName), { cause: error });
      }
    }
  }

  /**
   * With foreign keys off: `DROP TABLE` would apply the delete rule of the
   * tables that refer to this one to their rows.
   */
  async dropTable(): Promise<void> {
    return this.dropTablesByName([this.resolveTableName()]);
  }

  async copyFromJsonColumn(source: string, targets: readonly TJsonCopyTarget[]): Promise<void> {
    // One transaction: a value that does not fit leaves the targets empty, for the next sync
    return this.withTransaction(async () => {
      const tableName = this.resolveTableName();
      const sql = buildJsonColumnCopy(sqliteDialect, tableName, source, targets);
      this._log(sql);
      this.driver.exec(sql);
      this._checkNumbers(
        tableName,
        targets.map((t) => t.field),
      );
    });
  }

  async jsonifyTextColumn(column: string): Promise<void> {
    return this._stmt(() => {
      const sql = buildJsonifyText(sqliteDialect, this.resolveTableName(), column);
      this._log(sql);
      this.driver.exec(sql);
    });
  }

  async dropColumns(columns: string[]): Promise<void> {
    return this._withExclusiveConnection(async () => {
      await this.withTransaction(async () => {
        const tableName = this.resolveTableName();
        for (const col of columns) {
          const ddl = `ALTER TABLE "${esc(tableName)}" DROP COLUMN "${esc(col)}"`;
          this._log(ddl);
          this.driver.exec(ddl);
        }
      });
    });
  }

  async dropIndexesForColumns(columns: string[]): Promise<void> {
    return this._stmt(() => {
      const tableName = this.resolveTableName();
      const dropped = new Set(columns);
      const indexes = this.driver
        .all<{ name: string }>(`PRAGMA index_list("${esc(tableName)}")`)
        .filter((i) => i.name.startsWith("atscript__"));
      for (const index of indexes) {
        const cols = this.driver.all<{ name: string | null }>(
          `PRAGMA index_info("${esc(index.name)}")`,
        );
        if (cols.some((c) => c.name !== null && dropped.has(c.name))) {
          const sql = `DROP INDEX IF EXISTS "${esc(index.name)}"`;
          this._log(sql);
          this.driver.exec(sql);
        }
      }

      // FTS5 shadow tables: their sync triggers reference indexed columns as
      // new."col"/old."col", which makes SQLite reject the column drop. Drop
      // any FTS artifacts touching a dropped column — _syncFtsIndexes recreates
      // (and rebuilds) whatever the model still declares.
      for (const name of this._listShadowTables(tableName, "fts")) {
        const cols = this.driver.all<{ name: string }>(`PRAGMA table_info("${esc(name)}")`);
        if (cols.some((c) => dropped.has(c.name))) {
          this._dropFtsTable(name);
        }
      }

      // vec0 shadow tables: same trigger problem. The source column appears only
      // in the trigger SQL (the vec table's own column is always "embedding"),
      // so match against the AFTER INSERT trigger body.
      for (const name of this._listShadowTables(tableName, "vec")) {
        const trigger = this.driver.all<{ sql: string }>(
          `SELECT sql FROM sqlite_master WHERE type='trigger' AND name = ?`,
          [`${name}__ai`],
        );
        const triggerSql = trigger[0]?.sql ?? "";
        if (columns.some((c) => triggerSql.includes(`"${esc(c)}"`))) {
          this._dropVecTable(name);
        }
      }
    });
  }

  override async dropTableByName(tableName: string): Promise<void> {
    return this._stmt(() => {
      this._dropAllFtsTables(tableName);
      this._dropAllVecTables(tableName);
      const ddl = `DROP TABLE IF EXISTS "${esc(tableName)}"`;
      this._log(ddl);
      this.driver.exec(ddl);
    });
  }

  override async dropViewByName(viewName: string): Promise<void> {
    return this._stmt(() => {
      const ddl = `DROP VIEW IF EXISTS "${esc(viewName)}"`;
      this._log(ddl);
      this.driver.exec(ddl);
    });
  }

  // ── Schema sync primitives ─────────────────────────────

  /**
   * Drops a group of mutually referencing tables with FK enforcement off for
   * the duration (`PRAGMA foreign_keys` is a no-op inside a transaction, so
   * the exclusive connection hold — not a `BEGIN` — keeps another context's
   * transaction from overlapping it). Schema sync passes groups whose referrers
   * are all inside the group, and a table it creates again ({@link dropTable}).
   */
  override async dropTablesByName(tableNames: string[]): Promise<void> {
    return this._withExclusiveConnection(async () => {
      this.driver.exec("PRAGMA foreign_keys = OFF");
      try {
        for (const name of tableNames) {
          await this.dropTableByName(name);
        }
      } finally {
        this.driver.exec("PRAGMA foreign_keys = ON");
      }
    });
  }

  async hasRows(tableName?: string): Promise<boolean> {
    return this._stmt(() => {
      const sql = `SELECT 1 AS one FROM "${esc(tableName ?? this.resolveTableName())}" LIMIT 1`;
      this._log(sql);
      return this.driver.get<{ one: number }>(sql) != null;
    });
  }

  async holdsPlainText(column: string, tableName: string): Promise<boolean> {
    return this._stmt(() => {
      const c = `"${esc(column)}"`;
      const sql =
        `SELECT 1 AS one FROM "${esc(tableName)}" WHERE ${c} IS NOT NULL AND ` +
        `CASE WHEN json_valid(${c}) THEN json_type(${c}) NOT IN ('array', 'object') ELSE 1 END LIMIT 1`;
      this._log(sql);
      return this.driver.get<{ one: number }>(sql) != null;
    });
  }

  async countKeyViolations(columns: readonly string[], tableName?: string): Promise<number> {
    return this._stmt(() => {
      const target = `"${esc(tableName ?? this.resolveTableName())}"`;
      const sql = buildKeyViolationCount(sqliteDialect, target, columns);
      this._log(sql);
      return this.driver.get<{ violations: number }>(sql)?.violations ?? 0;
    });
  }

  /**
   * Live foreign keys referencing `tableName`: `PRAGMA foreign_key_list` is
   * outbound-only, so the tables in `sqlite_master` are scanned (a loop
   * rather than the `pragma_foreign_key_list` table-valued function, which
   * not every bundled SQLite exposes). Only tables whose CREATE text contains
   * `REFERENCES` can declare a foreign key — the prefilter is a superset, a
   * false positive just costs one PRAGMA.
   */
  async getReferencingForeignKeys(tableName: string): Promise<TReferencingForeignKey[]> {
    return this._stmt(() => {
      const out: TReferencingForeignKey[] = [];
      const tables = this.driver.all<{ name: string }>(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql LIKE '%REFERENCES%'`,
      );
      for (const { name } of tables) {
        const rows = this.driver.all<{ id: number; table: string; from: string; to: string }>(
          `PRAGMA foreign_key_list("${esc(name)}")`,
        );
        const byId = new Map<number, TReferencingForeignKey>();
        for (const row of rows) {
          if (row.table !== tableName) {
            continue;
          }
          let fk = byId.get(row.id);
          if (!fk) {
            fk = { table: name, fields: [], targetFields: [] };
            byId.set(row.id, fk);
          }
          fk.fields.push(row.from);
          fk.targetFields.push(row.to);
        }
        out.push(...byId.values());
      }
      return out;
    });
  }

  async getObjectKind(name: string): Promise<TDbObjectKind | undefined> {
    return this._stmt(() => {
      const row = this.driver.get<{ type: string }>(
        `SELECT type FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')`,
        [name],
      );
      if (!row) {
        return undefined;
      }
      return row.type === "view" ? "view" : "table";
    });
  }

  async renameTable(oldName: string): Promise<void> {
    return this._stmt(() => {
      const newName = this.resolveTableName();
      // Already renamed by an earlier run that stopped before recording it.
      const exists = (name: string) =>
        this.driver.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, [name]) !==
        null;
      if (!exists(oldName) && exists(newName)) return;
      const ddl = `ALTER TABLE "${esc(oldName)}" RENAME TO "${esc(newName)}"`;
      this._log(ddl);
      this.driver.exec(ddl);
    });
  }

  typeMapper(field: TDbFieldMeta): string {
    if (field.encrypted) {
      // Ciphertext envelope: unbounded text, plaintext-length-dependent.
      return "TEXT";
    }
    if (this._vectorFields.has(field.path)) {
      return this._detectVectorSupport() ? "BLOB" : "TEXT";
    }
    // Numeric primary keys must be INTEGER (not REAL) for SQLite rowid alias
    if (field.isPrimaryKey && isIntegerKeyType(field.designType)) {
      return "INTEGER";
    }
    return sqliteTypeFromDesignType(field.designType);
  }

  override columnCollation(field: TDbFieldMeta): string {
    return sqliteCollateClause(field).split(" ").at(-1) || "BINARY";
  }

  /**
   * `PRAGMA table_xinfo` (not `table_info`): it lists
   * generated columns too (`hidden` 2 = VIRTUAL, 3 = STORED — `table_info`
   * omits them, so a `@db.column.derived` column would be re-added on every
   * sync). A virtual table's hidden columns (`hidden` 1) are skipped.
   */
  async getExistingColumnsForTable(tableName: string): Promise<TExistingColumn[]> {
    return this._stmt(() => {
      const rows = this.driver.all<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
        dflt_value: string | null;
        hidden: number;
      }>(`PRAGMA table_xinfo("${esc(tableName)}")`);
      // (a field that this sync renames is still there under its old name)
      const fields = new Map(
        this._table?.fieldDescriptors.flatMap((f) =>
          [f.physicalName, f.renamedFrom].filter((n) => n !== undefined).map((n) => [n, f]),
        ),
      );
      const collations = [...fields.values()].some((f) => f.collate)
        ? declaredCollations(
            this.driver.get<{ sql: string | null }>(
              "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
              [tableName],
            )?.sql ?? "",
          )
        : undefined;
      return rows
        .filter((r) => r.hidden !== 1)
        .map((r) => {
          // The default `syncColumns` had to give an added NOT NULL column stays in the DDL. The
          // model has none, and dropping it would rebuild the table.
          const field = fields.get(r.name);
          const dflt = normalizeSqliteDefault(r.dflt_value);
          const invented =
            r.notnull === 1 && dflt !== undefined && field && isFillValue(field, dflt);
          const column: TExistingColumn = {
            name: r.name,
            type: r.type,
            notnull: r.notnull === 1,
            pk: r.pk > 0,
            dflt_value: invented ? undefined : dflt,
            collation: collations && (collations.get(r.name) ?? "BINARY"),
          };
          if (r.hidden === 2 || r.hidden === 3) {
            column.generated = true;
          }
          return column;
        });
    });
  }

  override async syncIndexes(): Promise<TIndexChange[]> {
    return this._withExclusiveConnection(() => this._syncIndexes(false));
  }

  /**
   * The plan reads the live index state (`PRAGMA index_list` / `index_info`)
   * through the gate like {@link syncIndexes}: never inside another context's
   * open transaction, and a busy read rejects with `LOCK_TIMEOUT`.
   */
  override async planIndexes(): Promise<TIndexChange[]> {
    return this._withExclusiveConnection(() => this._syncIndexes(true));
  }

  protected override async _syncIndexes(dryRun: boolean): Promise<TIndexChange[]> {
    const tableName = this.resolveTableName();

    const changes = await this.syncIndexesWithDiff({
      dryRun,
      // Index names are unique per database
      indexName: (index) => tableIndexName(tableName, index.key),
      listExisting: async () =>
        this.driver
          .all<{ name: string }>(`PRAGMA index_list("${esc(tableName)}")`)
          .filter((i) => !i.name.startsWith("sqlite_"))
          .map((i) => ({
            name: i.name,
            // (`key` 0: the rowid SQLite appends; no name: an expression)
            columns: this.driver
              .all<{ name: string | null; desc: number; key: number }>(
                `PRAGMA index_xinfo("${esc(i.name)}")`,
              )
              .filter((c) => c.key === 1 && c.name !== null)
              .map((c) => indexPart(c.name!, c.desc === 1)),
          })),
      renderDesiredColumn: (_index, f) => indexPart(f.name, f.sort === "desc"),
      createIndex: async (index: TDbIndex, name: string) => {
        const unique = index.type === "unique" ? "UNIQUE " : "";
        // Field names are already resolved to physical names by the generic layer
        const cols = index.fields
          .map((f) => `"${esc(f.name)}" ${f.sort === "desc" ? "DESC" : "ASC"}`)
          .join(", ");
        const sql = `CREATE ${unique}INDEX "${esc(name)}" ON "${esc(tableName)}" (${cols})`;
        this._log(sql);
        // Mapped here: the diff's collector rethrows only a retryable DbError
        busyMapped(() => this.driver.exec(sql));
      },
      dropIndex: async (name: string) => {
        const sql = `DROP INDEX IF EXISTS "${esc(name)}"`;
        this._log(sql);
        busyMapped(() => this.driver.exec(sql));
      },
      // fulltext → FTS5 shadow tables (below); geo → no physical artifact,
      // geoSearch/$geoWithin run a haversine scan over the JSON tuple.
      skipIndex: (index) => (index.type === "fulltext" || index.type === "geo" ? null : undefined),
    });

    // Sync FTS5 virtual tables for fulltext indexes
    changes.push(...(await this._syncFtsIndexes(tableName, dryRun)));

    changes.push(...(await this._syncVecIndexes(tableName, dryRun)));
    return changes;
  }

  // ── FTS5 Full-Text Search ─────────────────────────────────────────────────

  override getSearchIndexes(): TSearchIndexInfo[] {
    // Built once per table (the index set is fixed); callers get their own copies.
    const src = this._table.indexes;
    let memo = this._searchIndexesMemo;
    if (memo?.src !== src) {
      memo = this._searchIndexesMemo = { src, list: this._buildSearchIndexes() };
    }
    // The spread is the point: each caller owns its entries (in place would share them).
    // oxlint-disable-next-line no-map-spread
    return memo.list.map((entry) => ({ ...entry, fields: entry.fields && [...entry.fields] }));
  }

  private _buildSearchIndexes(): TSearchIndexInfo[] {
    const indexes: TSearchIndexInfo[] = [];
    // The first index of each type answers a request naming none.
    const ftAll = this._getFulltextIndexes();
    const ftDefault = defaultFulltextIndex(ftAll);
    for (const idx of ftAll) {
      indexes.push({
        name: idx.name,
        description: describeFulltext(idx, (names) => `FTS5 index (${names})`),
        type: "text",
        fields: this._indexLogicalPaths(idx),
        isDefault: idx === ftDefault,
      });
    }
    let firstVector = true;
    for (const [field, vec] of this._vectorFields) {
      indexes.push({
        name: vec.indexName,
        description: `vec0 index on ${field} (${vec.dimensions}, ${vec.similarity})`,
        type: "vector",
        fields: [field],
        isDefault: firstVector,
      });
      firstVector = false;
    }
    return indexes;
  }

  /** Every FTS5 index answers `$snippet` — see {@link _withSnippets}. */
  override supportsSearchSnippets(): boolean {
    return true;
  }

  override async search(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    if (!text.trim()) {
      return [];
    }
    const plan = this._searchPlan(text, indexName);
    const rows = await this._searchPage(text, query, plan);
    const snippet = query.controls?.$snippet;
    return snippet ? this._withSnippets(rows, text, plan.index, snippet) : rows;
  }

  /** The rows of a search; with `$snippet` each carries its rowid as {@link SNIPPET_ROWID}. */
  private async _searchPage(
    text: string,
    query: DbQuery,
    plan: TSearchPlan,
  ): Promise<Array<Record<string, unknown>>> {
    const controls = query.controls || {};
    const rowid = controls.$snippet !== undefined;
    const sorted = orderByList(sqliteDialect, controls.$sort, controls.$nulls, "t.");
    if (controls.$rank === false || (!plan.join && (sorted || plan.textFields === 0))) {
      // Unranked (`$rank: false`), or a numeric branch (or no
      // text members) with its own order: the predicate form through the
      // shared builder — `$sort`, else the primary key.
      const { sql, params } = buildSelect(
        this.resolveTableName(),
        andWhere(plan.predicate, buildWhere(query.filter)),
        query.controls,
        searchRankOrder(sqliteDialect, { pkColumns: this._pkColumns() }),
        rowid ? `rowid AS "${SNIPPET_ROWID}"` : undefined,
      );
      this._log(sql, params);
      return this._stmt(() => this.driver.all(sql, params, this._rowOpts()));
    }

    const fts = this._ftsTableName(plan.index.name);
    let head: string;
    let params: unknown[];
    let textRank: TSqlFragment;
    let arms: TSqlFragment[] = [];
    if (plan.join) {
      const base = this._buildFtsBase(text, query.filter, plan.index);
      head = base.fromWhere;
      params = [...base.params];
      textRank = { sql: `${this._bm25Expr(`fts."${esc(fts)}"`, plan.index)} ASC`, params: [] };
    } else {
      // Text matches next to integer-arm hits, ranked: the MATCH runs ONCE
      // (materialized — a correlated per-row bm25 lookup re-ran it for every
      // hit, quadratic in the matches) and is joined back by rowid.
      const where = buildPrefixedWhere("t", query.filter);
      arms = integerSearchArms(plan.integer, text, (name) => `t."${esc(name)}"`);
      head =
        `FROM "${esc(this.resolveTableName())}" AS t LEFT JOIN m ON m.__atscript_r = t.rowid` +
        ` WHERE (m.__atscript_r IS NOT NULL OR ${arms.map((a) => a.sql).join(" OR ")})` +
        (where.sql === "1=1" ? "" : ` AND (${where.sql})`);
      params = [
        this._ftsMatch(text, plan.index),
        ...arms.flatMap((a) => a.params),
        ...where.params,
      ];
      // A row matched by number only has no bm25 (NULL): after the text matches.
      textRank = { sql: "m.__atscript_s IS NULL, m.__atscript_s ASC", params: [] };
    }
    const order = sorted
      ? { sql: sorted, params: [] as unknown[] }
      : searchRankOrder(sqliteDialect, {
          integerArms: arms,
          textRank,
          pkColumns: this._pkColumns(),
          prefix: "t.",
        });

    let cols = "t.*";
    if (controls.$select?.asArray?.length) {
      cols = controls.$select.asArray.map((c: string) => `t."${esc(c)}"`).join(", ");
    }
    if (rowid) cols += `, t.rowid AS "${SNIPPET_ROWID}"`;
    const cte = plan.join
      ? ""
      : `WITH m AS MATERIALIZED (SELECT rowid AS __atscript_r, ${this._bm25Expr(`"${esc(fts)}"`, plan.index)} AS __atscript_s FROM "${esc(fts)}" WHERE "${esc(fts)}" MATCH ?) `;
    let sql = `${cte}SELECT ${cols} ${head} ORDER BY ${order.sql}`;
    params.push(...order.params);
    if (controls.$limit !== undefined) {
      sql += ` LIMIT ?`;
      params.push(controls.$limit);
    }
    if (controls.$skip !== undefined) {
      if (controls.$limit === undefined) {
        sql += ` LIMIT -1`;
      }
      sql += ` OFFSET ?`;
      params.push(controls.$skip);
    }

    this._log(sql, params);
    return this._stmt(() => this.driver.all(sql, params, this._rowOpts()));
  }

  override async searchWithCount(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    if (!text.trim()) {
      return { data: [], count: 0 };
    }
    const data = await this.search(text, query, indexName);

    // Count query reuses the same FROM+WHERE base, without limit/skip
    const plan = this._searchPlan(text, indexName);
    let countSql: string;
    let countParams: unknown[];
    if (plan.join) {
      const base = this._buildFtsBase(text, query.filter, plan.index);
      countSql = `SELECT COUNT(*) as cnt ${base.fromWhere}`;
      countParams = base.params;
    } else {
      const where = andWhere(plan.predicate, buildWhere(query.filter));
      countSql = `SELECT COUNT(*) as cnt FROM "${esc(this.resolveTableName())}" WHERE ${where.sql}`;
      countParams = where.params;
    }
    this._log(countSql, countParams);
    const row = await this._stmt(() => this.driver.get<{ cnt: number }>(countSql, countParams));
    return { data, count: row?.cnt ?? 0 };
  }

  /**
   * Puts `$snippet` on the rows of a search page and takes their rowid off:
   * FTS5's `snippet()` in a second statement, a MATCH on the index's FTS5
   * table restricted to the page's rowids. An auxiliary function only runs in a
   * MATCH query on its own table, and the ranked read computes its result
   * columns for every match before the sort — so the page is read first and
   * only its rows are snippeted. A row the text MATCH did not find (an
   * integer-arm hit) gets none.
   */
  private async _withSnippets(
    rows: Array<Record<string, unknown>>,
    text: string,
    index: TDbIndex,
    snippet: TResolvedSnippet,
  ): Promise<Array<Record<string, unknown>>> {
    const ids = rows.map((row) => {
      const id = row[SNIPPET_ROWID];
      delete row[SNIPPET_ROWID];
      return id;
    });
    const excerpts = new Map<string, string | null>();
    if (ids.length > 0) {
      const column = splitFulltextFields(index).text.findIndex((f) => f.name === snippet.field);
      const fts = `"${esc(this._ftsTableName(index.name))}"`;
      // The page's rowids as ONE JSON array parameter: any page size stays
      // within SQLite's bound-parameter limit, and the ids read back as INTEGER
      // (a JS number binds as REAL, which an FTS5 rowid constraint ignores).
      const sql =
        `SELECT rowid AS r, snippet(${fts}, ${column}, ?, ?, ?, ?) AS s FROM ${fts}` +
        ` WHERE ${fts} MATCH ? AND rowid IN (SELECT value FROM json_each(?))`;
      const params = [
        SNIPPET_HIT_START,
        SNIPPET_HIT_END,
        SNIPPET_CUT,
        snippet.size,
        this._ftsMatch(text, index),
        `[${ids.map((id) => String(id)).join(",")}]`,
      ];
      this._log(sql, params);
      const found = await this._stmt(() =>
        this.driver.all<{ r: unknown; s: string | null }>(sql, params),
      );
      for (const row of found) excerpts.set(String(row.r), row.s);
    }
    for (let i = 0; i < rows.length; i++) rows[i]!.$snippet = excerpts.get(String(ids[i]));
    return rows;
  }

  // ── FTS5 internals ────────────────────────────────────────────────────────

  /** Builds FTS table name from index name: `<table>__fts__<indexName>`. */
  private _ftsTableName(indexName: string): string {
    return `${this.resolveTableName()}__fts__${indexName}`;
  }

  /** Returns fulltext indexes from table metadata. */
  private _getFulltextIndexes(): TDbIndex[] {
    const result: TDbIndex[] = [];
    for (const index of this._table.indexes.values()) {
      if (index.type === "fulltext") {
        result.push(index);
      }
    }
    return result;
  }

  /** Resolves a fulltext index by name, or returns the first available. */
  private _resolveFtsIndex(indexName?: string): TDbIndex {
    const ftIndexes = this._getFulltextIndexes();
    if (ftIndexes.length === 0) {
      throw searchIndexNotFound();
    }
    if (indexName) {
      const found = ftIndexes.find((idx) => idx.name === indexName);
      if (!found) {
        throw searchIndexNotFound(indexName);
      }
      return found;
    }
    return defaultFulltextIndex(ftIndexes)!;
  }

  /**
   * The search restated as a standalone WHERE fragment: the FTS5 match
   * `rowid IN (SELECT rowid FROM "<table>__fts__<idx>" WHERE "<table>__fts__<idx>" MATCH ?)`
   * OR the integer arms (`integerSearchArms` — the exact number, or prefix
   * ranges) the term gives the integer members.
   *
   * The external-content FTS5 tables this adapter creates carry
   * `content_rowid='rowid'`, so the virtual table's `rowid` IS the content
   * table's rowid, and the unqualified `rowid` outside the subquery resolves
   * against the aggregate's single FROM table. {@link _buildFtsBase} is the
   * leaf path's JOIN form, which the unaliased aggregate builders cannot take.
   * SQLite's multi-index OR optimization serves each arm from its own index
   * (the FTS5 rowid lookup and the member's btree).
   *
   * Index resolution goes through {@link _resolveFtsIndex}, as the leaf path
   * does, so a named `$index` and its "not found" error behave identically.
   */
  private _buildSearchPredicate(text: string, indexName?: string): TSqlFragment {
    return this._searchPlan(text, indexName).predicate;
  }

  /**
   * How a search runs: the standalone predicate, and whether the leaf path
   * may keep its FTS5 JOIN form (text members and no integer arm — zero
   * behavior change for text-only searches).
   */
  private _searchPlan(text: string, indexName?: string): TSearchPlan {
    const index = this._resolveFtsIndex(indexName);
    const { text: textFields, integer: integerFields } = splitFulltextFields(index);
    const arms = integerSearchArms(integerFields, text, (name) => `"${esc(name)}"`);
    const parts: string[] = [];
    const params: unknown[] = [];
    if (textFields.length > 0) {
      const quoted = `"${esc(this._ftsTableName(index.name))}"`;
      parts.push(`rowid IN (SELECT rowid FROM ${quoted} WHERE ${quoted} MATCH ?)`);
      params.push(this._ftsMatch(text, index));
    }
    for (const arm of arms) {
      parts.push(arm.sql);
      params.push(...arm.params);
    }
    // An integer-only index with a term that gives no integer arm matches nothing.
    return {
      index,
      predicate: orFragment(parts, params),
      join: textFields.length > 0 && arms.length === 0,
      textFields: textFields.length,
      integer: integerFields,
    };
  }

  /**
   * `bm25(<hidden column>[, w…])` over an index's text members (lower = better). The
   * per-column weights follow the FTS5 table's column order; omitted when
   * every member has the default weight.
   */
  private _bm25Expr(hidden: string, index: TDbIndex): string {
    const weights = splitFulltextFields(index).text.map((f) => f.weight ?? 1);
    return weights.every((w) => w === 1)
      ? `bm25(${hidden})`
      : `bm25(${hidden}, ${weights.map((w) => String(w)).join(", ")})`;
  }

  /**
   * The physical primary-key columns — the relevance tie-breaker and the key
   * of a single-row write — built once per table.
   */
  private _pkColumns(): string[] {
    const src = this._table.primaryKeys;
    let memo = this._pkColumnsMemo;
    if (memo?.src !== src) {
      memo = this._pkColumnsMemo = { src, cols: src.map((key) => this._table.physicalPath(key)) };
    }
    return memo.cols;
  }

  /**
   * Builds the shared FROM+JOIN+WHERE fragment for FTS5 queries.
   * Both data and count queries reuse this to avoid duplicating index resolution and filter translation.
   */
  private _buildFtsBase(
    text: string,
    filter: FilterExpr,
    ftsIndex: TDbIndex,
  ): { fromWhere: string; params: unknown[] } {
    const ftsTable = this._ftsTableName(ftsIndex.name);
    const tableName = this.resolveTableName();
    const where = buildPrefixedWhere("t", filter);

    let fromWhere = `FROM "${esc(tableName)}" AS t`;
    fromWhere += ` JOIN "${esc(ftsTable)}" AS fts ON t.rowid = fts.rowid`;
    fromWhere += ` WHERE fts."${esc(ftsTable)}" MATCH ?`;
    const params: unknown[] = [this._ftsMatch(text, ftsIndex)];

    if (where.sql !== "1=1") {
      fromWhere += ` AND (${where.sql})`;
      params.push(...where.params);
    }

    return { fromWhere, params };
  }

  /**
   * The FTS5 settings adapter options give the index — its language's
   * `ftsTokenizers` entry and `ftsPrefix` (`"trigram; prefix=2 3"`) — part of
   * the schema hash. `undefined` when neither is set.
   */
  override fulltextEngineConfig(index: TDbIndex): string | undefined {
    const tokenizer = this._configuredFtsTokenizer(index);
    if (this._ftsPrefix === undefined) return tokenizer;
    const prefix = `prefix=${this._ftsPrefix}`;
    return tokenizer === undefined ? prefix : `${tokenizer}; ${prefix}`;
  }

  /** The `ftsTokenizers` entry of the index's language. */
  private _configuredFtsTokenizer(index: TDbIndex): string | undefined {
    return index.language === undefined ? undefined : this._ftsTokenizers?.[index.language];
  }

  /** The FTS5 MATCH expression of a `$search` term on an index ({@link quoteFtsTerm}), for its match mode and tokenizer. */
  private _ftsMatch(text: string, index: TDbIndex): string {
    return quoteFtsTerm(
      text,
      index.match,
      ftsTokenizer(index, this._configuredFtsTokenizer(index)),
    );
  }

  /**
   * Creates/drops FTS5 virtual tables and sync triggers to match desired fulltext indexes.
   */
  private async _syncFtsIndexes(tableName: string, dryRun: boolean): Promise<TIndexChange[]> {
    const { changes, apply } = createChangeRecorder<TIndexChange>(dryRun);
    // Integer-only indexes have no FTS5 table (their members are matched by number)
    const ftIndexes = this._getFulltextIndexes().filter(
      (idx) => splitFulltextFields(idx).text.length > 0,
    );
    const desiredFtsTables = new Set(ftIndexes.map((idx) => this._ftsTableName(idx.name)));
    if (!dryRun) {
      for (const index of ftIndexes) {
        const warning = ftsLanguageWarning(index, this._configuredFtsTokenizer(index));
        if (warning) this.logger.warn(warning);
      }
    }

    // Existing FTS virtual tables for this content table (not their _data, _idx shadow tables)
    const existingFts = this._shadowTableSql(tableName, "fts");

    // Drop stale FTS tables
    for (const name of existingFts.keys()) {
      if (!desiredFtsTables.has(name)) {
        await apply({ name, action: "drop" }, name, () => this._dropFtsTable(name));
      }
    }

    // Create missing FTS tables
    for (const index of ftIndexes) {
      const ftsTable = this._ftsTableName(index.name);
      const liveSql = existingFts.get(ftsTable);
      if (liveSql === undefined) {
        await apply({ name: ftsTable, action: "add" }, ftsTable, () => {
          this._probeFtsTokenizer(index);
          this._createFtsTable(tableName, ftsTable, index);
        });
      } else if (
        !this._ftsColumnsMatch(ftsTable, index) ||
        !ftsTokenizerMatch(liveSql, index, this._configuredFtsTokenizer(index)) ||
        !ftsPrefixMatch(liveSql, this._ftsPrefix)
      ) {
        // Column drift (e.g. a table built when integer members were indexed as
        // text), a changed tokenizer (`@db.index.fulltext.language`, `ftsTokenizers`)
        // or changed prefix indexes (`ftsPrefix`)
        await apply({ name: ftsTable, action: "rebuild" }, ftsTable, () => {
          // before the drop: a missing tokenizer must not leave the index gone
          this._probeFtsTokenizer(index);
          // one unit: a failed create keeps the old index
          this._atomically(() => {
            this._dropFtsTable(ftsTable);
            this._createFtsTable(tableName, ftsTable, index);
          });
        });
      }
    }
    return changes;
  }

  /**
   * Throws a clear error when SQLite lacks the index's configured tokenizer
   * — a tokenizer FTS5 does not ship (`snowball`, …) comes
   * from an extension. Creates and drops a `temp` FTS5 table with it, so a
   * rebuild fails before it drops the live table.
   */
  private _probeFtsTokenizer(index: TDbIndex): void {
    const tokenizer = this._configuredFtsTokenizer(index);
    if (!tokenizer) return;
    const probe = `temp."__atscript_fts_probe"`;
    try {
      this.driver.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${probe} USING fts5(x, tokenize='${tokenizer}')`,
      );
    } catch (error) {
      const message = (error as Error)?.message ?? "";
      if (!/no such tokenizer/i.test(message)) throw error;
      throw new Error(
        `[sqlite] fulltext index "${index.name}": FTS5 tokenizer "${tokenizer}" is not available (${message}) — load the SQLite extension that provides it with the driver's loadExtensions option`,
        { cause: error },
      );
    }
    this.driver.exec(`DROP TABLE IF EXISTS ${probe}`);
  }

  /** Whether an existing FTS5 table has exactly the index's text columns, in order. */
  private _ftsColumnsMatch(ftsTable: string, index: TDbIndex): boolean {
    const live = this.driver
      .all<{ name: string }>(`PRAGMA table_info("${esc(ftsTable)}")`)
      .map((c) => c.name);
    const desired = splitFulltextFields(index).text.map((f) => f.name);
    return live.length === desired.length && live.every((name, i) => name === desired[i]);
  }

  /**
   * Creates an FTS5 virtual table with sync triggers and rebuilds the index —
   * all or nothing (see {@link _atomically}).
   */
  private _createFtsTable(tableName: string, ftsTable: string, index: TDbIndex): void {
    this._atomically(() => {
      // Text members only — integer members are matched by number
      const fields = splitFulltextFields(index).text;
      const fieldNames = fields.map((f) => `"${esc(f.name)}"`);
      const fieldList = fieldNames.join(", ");

      // Create external-content FTS5 virtual table
      const tokenizer = ftsTokenizer(index, this._configuredFtsTokenizer(index));
      const tokenize = tokenizer ? `, tokenize='${tokenizer}'` : "";
      const prefix = this._ftsPrefix ? `, prefix='${this._ftsPrefix}'` : "";
      const createSql = `CREATE VIRTUAL TABLE IF NOT EXISTS "${esc(ftsTable)}" USING fts5(${fieldList}, content='${tableName.replace(/'/g, "''")}', content_rowid='rowid'${tokenize}${prefix})`;
      this._log(createSql);
      this.driver.exec(createSql);

      // Create sync triggers
      const newFields = fields.map((f) => `new."${esc(f.name)}"`).join(", ");
      const oldFields = fields.map((f) => `old."${esc(f.name)}"`).join(", ");
      const ef = esc(ftsTable);

      // AFTER INSERT
      const aiSql = `CREATE TRIGGER IF NOT EXISTS "${esc(ftsTable + "__ai")}" AFTER INSERT ON "${esc(tableName)}" BEGIN INSERT INTO "${ef}"(rowid, ${fieldList}) VALUES (new.rowid, ${newFields}); END`;
      this._log(aiSql);
      this.driver.exec(aiSql);

      // AFTER DELETE
      const adSql = `CREATE TRIGGER IF NOT EXISTS "${esc(ftsTable + "__ad")}" AFTER DELETE ON "${esc(tableName)}" BEGIN INSERT INTO "${ef}"("${ef}", rowid, ${fieldList}) VALUES ('delete', old.rowid, ${oldFields}); END`;
      this._log(adSql);
      this.driver.exec(adSql);

      // AFTER UPDATE
      const auSql = `CREATE TRIGGER IF NOT EXISTS "${esc(ftsTable + "__au")}" AFTER UPDATE ON "${esc(tableName)}" BEGIN INSERT INTO "${ef}"("${ef}", rowid, ${fieldList}) VALUES ('delete', old.rowid, ${oldFields}); INSERT INTO "${ef}"(rowid, ${fieldList}) VALUES (new.rowid, ${newFields}); END`;
      this._log(auSql);
      this.driver.exec(auSql);

      // Rebuild index to pick up any existing rows
      const rebuildSql = `INSERT INTO "${ef}"("${ef}") VALUES ('rebuild')`;
      this._log(rebuildSql);
      this.driver.exec(rebuildSql);
    });
  }

  /** Drops an FTS5 virtual table and its sync triggers — all or nothing. */
  private _dropFtsTable(ftsTable: string): void {
    this._atomically(() => {
      for (const suffix of ["__ai", "__ad", "__au"]) {
        this.driver.exec(`DROP TRIGGER IF EXISTS "${esc(ftsTable + suffix)}"`);
      }
      const sql = `DROP TABLE IF EXISTS "${esc(ftsTable)}"`;
      this._log(sql);
      this.driver.exec(sql);
    });
  }

  /**
   * Runs the synchronous `fn` as one all-or-nothing unit —
   * the FTS5 / vec0 shadow-table steps: a statement failing between a
   * `CREATE VIRTUAL TABLE` and its triggers left the table without them, and
   * the next sync, seeing the table, kept it: the index silently stopped
   * following writes.
   *
   * - The unit opens the transaction itself (none is open, no unit around
   *   it): `BEGIN IMMEDIATE` … `COMMIT`, and on any failure — a `COMMIT`
   *   refused while another connection reads (rollback-journal mode)
   *   included — a full `ROLLBACK`, which ends the transaction. IMMEDIATE
   *   takes the write lock up front, waiting on `busy_timeout`: a read-only
   *   first statement (`DROP TRIGGER IF EXISTS` of a missing trigger) cannot
   *   pin a WAL snapshot that a later write then fails on without waiting
   *   (`SQLITE_BUSY_SNAPSHOT`).
   * - Inside a transaction (the adapter's own: `recreateTable`, a caller's
   *   `withTransaction` around a schema call) or another unit (the FTS
   *   rebuild wraps a drop and a create): a `SAVEPOINT`, rolled back to on
   *   failure. Nothing commits there, so nothing waits on another connection.
   *
   * "Open" is the adapter's view — its transaction state and the unit depth;
   * the driver interface has no in-transaction flag. Every caller runs under
   * `_stmt` or `_withExclusiveConnection`, so another context's transaction
   * is never open on the connection meanwhile; one opened behind the
   * adapter's back makes `BEGIN IMMEDIATE` fail without running the unit.
   *
   * Errors propagate as thrown: the caller's boundary maps SQLITE_BUSY —
   * at `BEGIN`, `COMMIT` or any statement — to `LOCK_TIMEOUT`. A failing
   * rollback never replaces the original error; it is logged as an error,
   * because the connection may then still be in the transaction (the next
   * `BEGIN` fails, autocommit statements would join it).
   */
  private _atomically(fn: () => void): void {
    const nested = this._unitDepth > 0 || this._getTransactionState() !== undefined;
    const [begin, end, undo] = nested
      ? [
          `SAVEPOINT "atscript_unit"`,
          `RELEASE "atscript_unit"`,
          [`ROLLBACK TO "atscript_unit"`, `RELEASE "atscript_unit"`],
        ]
      : ["BEGIN IMMEDIATE", "COMMIT", ["ROLLBACK"]];
    this.driver.exec(begin);
    this._unitDepth++;
    try {
      fn();
      this.driver.exec(end);
    } catch (error) {
      try {
        for (const sql of undo) this.driver.exec(sql);
      } catch (undoError) {
        this.logger.error(
          `[atscript-db-sqlite] ${undo.join("; ")} failed after a failed schema step — the connection may still be in its transaction: ${(undoError as Error)?.message}`,
        );
      }
      throw error;
    } finally {
      this._unitDepth--;
    }
  }

  /** Lists FTS5/vec0 shadow virtual tables for a content table. */
  private _listShadowTables(tableName: string, kind: "fts" | "vec"): string[] {
    return [...this._shadowTableSql(tableName, kind).keys()];
  }

  /** {@link _listShadowTables} with each virtual table's `CREATE` statement. */
  private _shadowTableSql(tableName: string, kind: "fts" | "vec"): Map<string, string> {
    return new Map(
      this.driver
        .all<{ name: string; sql: string }>(
          `SELECT name, sql FROM sqlite_master WHERE type='table' AND name LIKE ? ESCAPE '\\'`,
          [`${likeEscape(`${tableName}__${kind}__`)}%`],
        )
        .filter((r) => r.sql.startsWith("CREATE VIRTUAL TABLE"))
        .map((r) => [r.name, r.sql]),
    );
  }

  /** Drops all FTS virtual tables and triggers for a content table. */
  private _dropAllFtsTables(tableName: string): void {
    for (const name of this._listShadowTables(tableName, "fts")) {
      this._dropFtsTable(name);
    }
  }

  // ── Vector search ─────────────────────────────────────────────────────────

  override async vectorSearch(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const base = this._buildVectorSearchBase(vector, query, indexName);
    if (!this._detectVectorSupport()) {
      throw new Error(
        "Vector search requires the sqlite-vec extension. Construct BetterSqlite3Driver with { vector: true }.",
      );
    }
    return this._stmt(() => this._runVectorSearch(base));
  }

  override async vectorSearchWithCount(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    const base = this._buildVectorSearchBase(vector, query, indexName);
    if (!this._detectVectorSupport()) {
      throw new Error(
        "Vector search requires the sqlite-vec extension. Construct BetterSqlite3Driver with { vector: true }.",
      );
    }
    // The page's source holds its own rows only: the count reads as far as any page can (`v.k`)
    const { sql, params } = base.source;
    const all = { sql, params: params.with(1, VEC0_MAX_K) };
    const count = buildVectorSearchCount(sqliteDialect, all, base);
    return this._stmt(() => {
      const data = this._runVectorSearch(base);
      this._log(count.sql, count.params);
      const row = this.driver.get<{ cnt: number }>(count.sql, count.params);
      return { data, count: row?.cnt ?? 0 };
    });
  }

  private _runVectorSearch(
    base: ReturnType<SqliteAdapter["_buildVectorSearchBase"]>,
  ): Array<Record<string, unknown>> {
    const { sql, params } = buildVectorSearchSelect(sqliteDialect, base.source, base);
    this._log(sql, params);
    return this.driver
      .all(sql, params, this._rowOpts())
      .map((row) => addVectorScore(row, base.metric));
  }

  /**
   * Resolves a vector index (by name or first available) and the partition
   * columns an equality is pushed down to (name → SQL type). Not a collated
   * one: vec0 compares exactly, the column by its `@db.column.collate`.
   */
  private _resolveVectorIndex(indexName?: string): {
    field: string;
    vec: { dimensions: number; similarity: string; indexName: string };
    partition: ReadonlyMap<string, string>;
  } {
    let entry: [string, { dimensions: number; similarity: string; indexName: string }] | undefined;
    if (indexName) {
      for (const [f, v] of this._vectorFields) {
        if (v.indexName === indexName) {
          entry = [f, v];
          break;
        }
      }
      if (!entry) {
        throw vectorIndexNotFound(indexName);
      }
    } else {
      const first = this._vectorFields.entries().next();
      if (first.done) {
        throw vectorIndexNotFound();
      }
      entry = first.value;
    }
    const [field, vec] = entry;
    const partition = new Map(
      this._vecPartitionColumns(vec.indexName)
        .filter((c) => !c.collated)
        .map((c) => [c.physicalName, c.sqlType]),
    );
    return { field, vec, partition };
  }

  /**
   * The partition columns of an index's vec0 table: its `@db.search.filter`
   * fields stored as TEXT or INTEGER, the only types vec0 partitions by. A
   * `number` is a REAL: a condition on one filters the search's results.
   */
  private _vecPartitionColumns(
    indexName: string,
  ): Array<{ physicalName: string; sqlType: string; collated: boolean }> {
    const columns: Array<{ physicalName: string; sqlType: string; collated: boolean }> = [];
    for (const logicalPath of this._vectorPartitionFields.get(indexName) ?? []) {
      const descriptor = this._table.fieldDescriptors.find((f) => f.path === logicalPath);
      if (!descriptor) {
        this._log(
          `[atscript-db-sqlite] vec0 partition field "${logicalPath}" not found for index "${indexName}", defaulting to TEXT`,
        );
        columns.push({ physicalName: logicalPath, sqlType: "TEXT", collated: false });
        continue;
      }
      const sqlType = this.typeMapper(descriptor);
      if (sqlType !== "TEXT" && sqlType !== "INTEGER") continue;
      const collated = descriptor.collate !== undefined && descriptor.collate !== "binary";
      columns.push({ physicalName: descriptor.physicalName, sqlType, collated });
    }
    return columns;
  }

  /** Query-time `$threshold` overrides the schema-level threshold (mirrors postgres precedence). */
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

  /**
   * Splits the (already physical-name) filter into partition equality push-down
   * vs. residual filter. Only primitive equality that always holds is pushed
   * down: at the top level, or in a member of a top-level `$and`. A second
   * condition on the same key stays in the residual filter.
   */
  private _splitVectorFilter(
    filter: FilterExpr,
    columns: ReadonlyMap<string, string>,
  ): { partition: Array<{ name: string; value: unknown }>; residual: FilterExpr } {
    const partition: Array<{ name: string; value: unknown }> = [];
    if (!filter || typeof filter !== "object") {
      return { partition, residual: filter };
    }
    const split = (part: FilterExpr): FilterExpr => {
      const residual: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(part as Record<string, unknown>)) {
        if (key === "$and") {
          const members = (value as FilterExpr[])
            .map(split)
            .filter((m) => Object.keys(m).length > 0);
          if (members.length > 0) residual.$and = members;
          continue;
        }
        const bound = vecPartitionValue(columns.get(key), value);
        if (bound === undefined || partition.some(({ name }) => name === key))
          residual[key] = value;
        else partition.push({ name: key, value: bound });
      }
      return residual as FilterExpr;
    };
    return { partition, residual: split(filter) };
  }

  /**
   * Builds the shared parts of a vec0 KNN query: the row source (the vec0
   * index joined to the table), the threshold, the residual filter and the
   * page. `vectorSearch` pages it (`buildVectorSearchSelect`),
   * `vectorSearchWithCount` also counts it (`buildVectorSearchCount`).
   */
  private _buildVectorSearchBase(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): {
    source: TSqlFragment;
    limit: number;
    skip: number;
    maxDistance?: number;
    residual: TSqlFragment;
    select?: UniquSelect;
    metric: TVectorMetric;
  } {
    const { vec, partition } = this._resolveVectorIndex(indexName);
    if (vector.length !== vec.dimensions) {
      throw new Error(
        `Vector dimension mismatch: index "${vec.indexName}" expects ${vec.dimensions}, got ${vector.length}`,
      );
    }
    const vecBuf = float32Blob(vector);

    const controls = (query.controls || {}) as Record<string, unknown>;
    const limit = (controls.$limit as number | undefined) ?? 20;
    const skip = (controls.$skip as number | undefined) ?? 0;
    const threshold = this._resolveVectorThreshold(controls, vec.indexName);

    const split = this._splitVectorFilter(query.filter, partition);
    const residual = buildPrefixedWhere("_v", split.residual);
    const hasResidual = residual.sql !== "1=1";
    const hasThreshold = threshold !== undefined;

    if (limit + skip > VEC0_MAX_K) {
      throw new DbError("INVALID_QUERY", [
        {
          path: "$limit",
          message: `A vector search on SQLite reads at most ${VEC0_MAX_K} rows ($skip + $limit), got ${limit + skip}`,
        },
      ]);
    }
    // vec0 filters by its partition keys only. What the rest of the filter drops comes off the
    // nearest `k` rows, so a page could end short of rows the count promises: read them all.
    const k = hasResidual ? VEC0_MAX_K : limit + skip;

    const tableName = this.resolveTableName();
    const vecTable = this._vecTableName(vec.indexName);

    const innerWhereParts = ["v.embedding MATCH ?", "v.k = ?"];
    const params: unknown[] = [vecBuf, k];
    for (const p of split.partition) {
      innerWhereParts.push(`v."${esc(p.name)}" = ?`);
      params.push(p.value);
    }
    // vec0 runs dotProduct as cosine (`similarityToVecMetric`), so it is scored as cosine
    const metric: TVectorMetric =
      similarityToVecMetric(vec.similarity) === "l2" ? "euclidean" : "cosine";

    return {
      source: {
        sql: `SELECT t.*, v.distance AS "${VECTOR_DISTANCE_ALIAS}" FROM "${esc(vecTable)}" v JOIN "${esc(tableName)}" t ON t.rowid = v.rowid WHERE ${innerWhereParts.join(" AND ")}`,
        params,
      },
      limit,
      skip,
      maxDistance: hasThreshold ? vectorMaxDistance(metric, threshold) : undefined,
      residual,
      select: query.controls?.$select,
      metric,
    };
  }

  // ── Geo search ───────────────────────────────────────────────────────────

  /**
   * Geo search is available when SQLite has math functions
   * (`SQLITE_ENABLE_MATH_FUNCTIONS` — on by default in better-sqlite3 builds).
   * Distance is computed per row via haversine; declared geo indexes have no
   * physical artifact on SQLite. Probed once; a busy probe throws the
   * retryable `LOCK_TIMEOUT` and the next call probes again (a `false` would
   * turn into a non-retryable `GEO_NOT_SUPPORTED`).
   */
  override isGeoSearchable(): boolean {
    return this._detectMathFns();
  }

  private _detectMathFns(): boolean {
    if (this._supportsMathFns === undefined) {
      try {
        this.driver.get("SELECT radians(0) AS r");
        this._supportsMathFns = true;
      } catch (error) {
        if (isBusy(error)) throw mapBusy(error);
        this._supportsMathFns = false;
        this._log(
          "[atscript-db-sqlite] SQLite math functions unavailable — geo search disabled (rebuild SQLite with SQLITE_ENABLE_MATH_FUNCTIONS).",
        );
      }
    }
    return this._supportsMathFns;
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
    const rows = await this._stmt(() => this.driver.all(sql, params, this._rowOpts()));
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
      sqliteDialect,
      ctx.tableName,
      ctx.where,
      ctx.dist,
      ctx.window,
    );
    this._log(sql, params);
    this._log(countFrag.sql, countFrag.params);
    const { rows, countRow } = await this._stmt(() => ({
      rows: this.driver.all(sql, params, this._rowOpts()),
      countRow: this.driver.get<{ cnt: number }>(countFrag.sql, countFrag.params),
    }));
    return {
      data: rows.map((row) => renameGeoDistance(row)),
      count: countRow?.cnt ?? 0,
    };
  }

  /** Resolves the shared parts of a geo search once (column, filter, distance, window). */
  private _prepareGeoSearch(point: [number, number], query: DbQuery, indexName?: string) {
    if (!this._detectMathFns()) {
      throw new DbError("GEO_NOT_SUPPORTED", [
        { path: "", message: "Geo search requires SQLite math functions" },
      ]);
    }
    const column = this._resolveGeoColumn(indexName);
    const controls = (query.controls ?? {}) as Record<string, unknown>;
    return {
      tableName: this.resolveTableName(),
      where: buildWhere(query.filter, { qualifier: sqliteDialect.quoteTable(SEARCH_SOURCE_ALIAS) }),
      dist: haversineDistanceExpr(`"${esc(column)}"`, point),
      window: geoWindowFromControls(controls),
      controls,
    };
  }

  private _buildGeoSearchSelect(ctx: ReturnType<SqliteAdapter["_prepareGeoSearch"]>): {
    sql: string;
    params: unknown[];
  } {
    return buildGeoSearchSelect(
      sqliteDialect,
      ctx.tableName,
      ctx.where,
      ctx.dist,
      ctx.window,
      ctx.controls as TGeoSearchControls,
      this._pkColumns(),
    );
  }

  // ── Vector search internals ───────────────────────────────────────────────

  /** Builds vec0 shadow table name from index name: `<table>__vec__<indexName>`. */
  private _vecTableName(indexName: string): string {
    return `${this.resolveTableName()}__vec__${indexName}`;
  }

  /**
   * Creates/drops vec0 virtual shadow tables and sync triggers to match desired vector fields.
   */
  private async _syncVecIndexes(tableName: string, dryRun: boolean): Promise<TIndexChange[]> {
    const { changes, apply } = createChangeRecorder<TIndexChange>(dryRun);
    if (this._vectorFields.size === 0) {
      return changes;
    }
    if (!this._detectVectorSupport()) {
      this._log(
        "[atscript-db-sqlite] sqlite-vec not available, skipping vec0 shadow table sync (vector fields stored as JSON)",
      );
      return changes;
    }

    const desiredVecTables = new Map<
      string,
      { field: string; meta: { dimensions: number; similarity: string; indexName: string } }
    >();
    for (const [fieldPath, meta] of this._vectorFields.entries()) {
      desiredVecTables.set(this._vecTableName(meta.indexName), { field: fieldPath, meta });
    }

    const existingVec = this._shadowTableSql(tableName, "vec");

    for (const name of existingVec.keys()) {
      if (!desiredVecTables.has(name)) {
        await apply({ name, action: "drop" }, name, () => this._dropVecTable(name));
      }
    }

    for (const [vecTable, { field, meta }] of desiredVecTables.entries()) {
      const liveSql = existingVec.get(vecTable);
      if (liveSql === undefined) {
        await apply({ name: vecTable, action: "add" }, vecTable, () =>
          this._createVecTable(tableName, vecTable, field, meta),
        );
      } else if (!liveSql.endsWith(this._vecTableUsing(meta))) {
        // Other dimensions, another metric or other partition fields
        await apply({ name: vecTable, action: "rebuild" }, vecTable, () =>
          // one unit: a failed create keeps the old index
          this._atomically(() => {
            this._dropVecTable(vecTable);
            this._createVecTable(tableName, vecTable, field, meta);
          }),
        );
      }
    }
    return changes;
  }

  /** The definition of an index's vec0 table (its `CREATE` after the name); {@link _createVecTable} checks the names in it. */
  private _vecTableUsing(vec: {
    dimensions: number;
    similarity: string;
    indexName: string;
  }): string {
    const columns = this._vecPartitionColumns(vec.indexName).map(
      (c) => `${c.physicalName} ${c.sqlType} partition key`,
    );
    columns.push(
      `embedding float[${vec.dimensions}] distance_metric=${similarityToVecMetric(vec.similarity)}`,
    );
    return `USING vec0(${columns.join(", ")})`;
  }

  /** Creates a vec0 virtual shadow table with sync triggers and seeds it from existing rows. */
  private _createVecTable(
    tableName: string,
    vecTable: string,
    field: string,
    vec: { dimensions: number; similarity: string; indexName: string },
  ): void {
    const embeddingDescriptor = this._table.fieldDescriptors.find((f) => f.path === field);
    const embeddingCol = embeddingDescriptor?.physicalName ?? field;

    const partitionCols = this._vecPartitionColumns(vec.indexName);
    // vec0's DDL parser rejects double-quoted partition column names, so they
    // must be emitted bare. Validate as a safe identifier here — `@db.column`
    // accepts arbitrary strings upstream, and bare interpolation would otherwise
    // open a SQL-injection hole on this one path.
    for (const c of partitionCols) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.physicalName)) {
        throw new Error(
          `vec0 partition column name "${c.physicalName}" is not a safe identifier (only [A-Za-z_][A-Za-z0-9_]* is allowed for @db.search.filter fields on SQLite).`,
        );
      }
    }
    const using = this._vecTableUsing(vec);

    // All or nothing (see `_atomically`)
    this._atomically(() => {
      const createSql = `CREATE VIRTUAL TABLE IF NOT EXISTS "${esc(vecTable)}" ${using}`;
      this._log(createSql);
      this.driver.exec(createSql);

      const partCols = partitionCols.map((c) => `"${esc(c.physicalName)}"`);
      const embCol = `"${esc(embeddingCol)}"`;
      const insertCols = ["rowid", ...partCols, "embedding"].join(", ");
      const insertNewVals = [
        "new.rowid",
        ...partitionCols.map((c) => `new."${esc(c.physicalName)}"`),
        `new.${embCol}`,
      ].join(", ");
      const seedColList = ["rowid", ...partCols, embCol].join(", ");

      const ev = esc(vecTable);
      const et = esc(tableName);

      const aiSql = `CREATE TRIGGER IF NOT EXISTS "${esc(vecTable + "__ai")}" AFTER INSERT ON "${et}" WHEN new.${embCol} IS NOT NULL BEGIN INSERT INTO "${ev}"(${insertCols}) VALUES(${insertNewVals}); END`;
      this._log(aiSql);
      this.driver.exec(aiSql);

      const adSql = `CREATE TRIGGER IF NOT EXISTS "${esc(vecTable + "__ad")}" AFTER DELETE ON "${et}" BEGIN DELETE FROM "${ev}" WHERE rowid = old.rowid; END`;
      this._log(adSql);
      this.driver.exec(adSql);

      // A vector stored before the dimensions changed does not fit the index:
      // its row is searchable once the vector is written again
      const fits = `vec_length(${embCol}) = ${vec.dimensions}`;
      const unfit = this.driver.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM "${et}" WHERE ${embCol} IS NOT NULL AND NOT ${fits}`,
      );
      if (unfit?.n) {
        this.logger.warn(
          `[atscript-db-sqlite] vector index "${vec.indexName}": ${unfit.n} rows of "${tableName}" hold a vector without ${vec.dimensions} dimensions and are left out until it is written again`,
        );
      }

      // vec0 lacks upsert, so AFTER UPDATE does delete-then-insert (a vector
      // that does not fit fails only when the update is what sets it)
      const auSql = `CREATE TRIGGER IF NOT EXISTS "${esc(vecTable + "__au")}" AFTER UPDATE ON "${et}" BEGIN DELETE FROM "${ev}" WHERE rowid = old.rowid; INSERT INTO "${ev}"(${insertCols}) SELECT ${insertNewVals} WHERE new.${embCol} IS NOT NULL AND (new.${embCol} IS NOT old.${embCol} OR vec_length(new.${embCol}) = ${vec.dimensions}); END`;
      this._log(auSql);
      this.driver.exec(auSql);

      const seedSql = `INSERT INTO "${ev}"(${insertCols}) SELECT ${seedColList} FROM "${et}" WHERE ${embCol} IS NOT NULL AND ${fits}`;
      this._log(seedSql);
      this.driver.exec(seedSql);
    });
  }

  /** Drops a vec0 virtual table and its sync triggers — all or nothing. */
  private _dropVecTable(vecTable: string): void {
    this._atomically(() => {
      for (const suffix of ["__ai", "__ad", "__au"]) {
        this.driver.exec(`DROP TRIGGER IF EXISTS "${esc(vecTable + suffix)}"`);
      }
      const sql = `DROP TABLE IF EXISTS "${esc(vecTable)}"`;
      this._log(sql);
      this.driver.exec(sql);
    });
  }

  /** Drops all vec0 virtual shadow tables and triggers for a content table. */
  private _dropAllVecTables(tableName: string): void {
    for (const name of this._listShadowTables(tableName, "vec")) {
      this._dropVecTable(name);
    }
  }
}

/**
 * ANDs two WHERE fragments, keeping `left`'s params first so placeholder order
 * follows the rendered SQL. An empty `right` — what {@link buildWhere} returns
 * for no filter — is dropped rather than appended.
 */
function andWhere(left: TSqlFragment, right: TSqlFragment): TSqlFragment {
  if (right.sql === EMPTY_AND.sql) {
    return left;
  }
  return { sql: `${left.sql} AND (${right.sql})`, params: [...left.params, ...right.params] };
}

/** SQL for the value a `@db.default.now` / `.uuid` field gets on insert (made by the table layer here). */
function generatedValueSql(field: TDbFieldMeta): string | undefined {
  const fn = field.defaultValue?.kind === "fn" ? field.defaultValue.fn : undefined;
  if (fn === "now") return String(Date.now());
  if (fn !== "uuid") return undefined;
  const hex = (bytes: number) => `lower(hex(randomblob(${bytes})))`;
  const variant = "substr('89ab', abs(random()) % 4 + 1, 1)";
  return `${hex(4)} || '-' || ${hex(2)} || '-4' || substr(${hex(2)}, 2) || '-' || ${variant} || substr(${hex(2)}, 2) || '-' || ${hex(6)}`;
}

/** Normalizes SQLite PRAGMA dflt_value to match serialized format.
 *  PRAGMA returns `'active'` (SQL-quoted), we store `active` (raw). */
function normalizeSqliteDefault(value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  // Strip enclosing single quotes from string literals and un-double the
  // escaped quotes (PRAGMA reports DEFAULT 'it''s' as written)
  return unquoteSqlStringLiteral(value) ?? value;
}

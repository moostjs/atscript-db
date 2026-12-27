import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import {
  ALL_AGGREGATE_FNS,
  ALL_BUCKET_UNITS,
  ALL_ISOLATION_LEVELS,
  ALL_VIEW_CAPABILITIES,
  BaseDbAdapter,
  NoopLogger,
  describeFulltext,
  defaultFulltextIndex,
  fkColumns,
  fkKey,
  resolveFulltextIndex,
  searchIndexNotFound,
  splitFulltextFields,
  vectorIndexNotFound,
} from "@atscript/db";
import type {
  AggregateFn,
  AtscriptDbView,
  BucketUnit,
  DbControls,
  DbQuery,
  DbSpace,
  FilterExpr,
  TColumnDiff,
  TDbDefaultFn,
  TDbDeleteManyOptions,
  TDbDeleteResult,
  TDbFieldMeta,
  TDbIndex,
  TDbInsertIgnoreOptions,
  TDbInsertIgnoreSlot,
  TDbInsertManyResult,
  TDbInsertResult,
  TDbIsolationLevel,
  TDbObjectKind,
  TDbReplaceOptions,
  TDbUpdateOptions,
  TDbUpdateResult,
  TEnsureTableOptions,
  TExistingColumn,
  TFieldOps,
  TForeignKeyChange,
  TGenericLogger,
  TIndexChange,
  TJsonCopyTarget,
  TPrimaryKeyChange,
  TReferencingForeignKey,
  TSearchIndexInfo,
  TSyncChanges,
  TSyncColumnResult,
  TSyncIndexesOptions,
  TTransactionOptions,
  TValueFormatterPair,
  TViewCapability,
} from "@atscript/db";
import { resolveAggregateSearch } from "@atscript/db/agg";
import {
  InsertSqlCache,
  SEARCH_SOURCE_ALIAS,
  addVectorScore,
  buildAggregateCount,
  buildAggregateSelect,
  buildDelete,
  buildJsonColumnCopy,
  buildPartitionedSelect,
  buildSelect,
  buildUpdate,
  fillReplacePayload,
  geoWindowFromControls,
  isExactKeyFilter,
  mapQueryErrors,
  renameGeoDistance,
  replaceColumnsFor,
  stripPartitionRowNumber,
  vectorMaxDistance,
} from "@atscript/db-sql-tools";
import type {
  TFilterVisitorOptions,
  TGeoWindow,
  TSqlFragment,
  TSqlWriteLimit,
} from "@atscript/db-sql-tools";

import { exactAliases, exactGroupKeys, pickComparands } from "./aggregates";
import { boundedWrite, writeBound } from "./bounded-write";
import { ensureBucketZones } from "./calendar/bucket";
import {
  TABLE_EXISTS_SQL,
  LIST_INDEXES_SQL,
  buildCreateTable,
  createSchemaSql,
  dropIndexSql,
  fkName,
  groupIndexRows,
  indexFilterDefinition,
  indexPart,
  isIncrement,
  isPlainOrUnique,
} from "./ddl";
import { decimalReads, pickColumns, restoreDecimals, textReads } from "./decimal-read";
import { ddlDialect, mssqlDialect, qi, quoteTableName } from "./dialect";
import { mapWriteError, mssqlContention, mssqlRuleViolation } from "./errors";
import { buildWhere, decimalOperandPlaceholder, plainDecimal } from "./filter-builder";
import {
  DEFAULT_LCID,
  groupLcid,
  keepsStopwords,
  languagesFor,
  stopwords,
} from "./fulltext/languages";
import { canHaveFullText, desiredFullText } from "./fulltext/plan";
import type { TFullTextPlan, TLiveFullText } from "./fulltext/plan";
import {
  RANK_COLUMNS,
  fullTextError,
  fullTextNotInstalled,
  fullTextSearch,
} from "./fulltext/search";
import type { TFullTextSearch } from "./fulltext/search";
import { releaseFullText, restoreFullText, syncFullText, waitForFullText } from "./fulltext/sync";
import type { TReleaseColumns } from "./fulltext/sync";
import { geoDistanceSql, geoIndexVerdict, spatialIndexSql } from "./geo";
import {
  columnlessApart,
  defaultFill,
  insertRuns,
  planInsertMany,
  planInsertOne,
  sortByIdentity,
  without,
} from "./insert";
import type { TMssqlInsertStatement, TMssqlInsertTarget } from "./insert";
import { ignoreGroup, keyRowsSql, lockRowsSql } from "./insert-ignore";
import type { TIgnoreContext } from "./insert-ignore";
import { geoPointFormatter } from "./point-value";
import { assertReadLock } from "./read-lock";
import { referencedColumnSets, registerSpaceTable, spaceTableNames } from "./space-tables";
import * as columns from "./sync/columns";
import { run } from "./sync/context";
import type { TMssqlSyncContext } from "./sync/context";
import * as foreignKeys from "./sync/foreign-keys";
import { dropForeignKeysUsing, putIndex } from "./sync/indexes";
import { widenKeyLengths } from "./sync/key-length";
import * as objects from "./sync/objects";
import { rebuildPrimaryKey } from "./sync/primary-key";
import { recreateTable } from "./sync/recreate";
import {
  distanceRead,
  distanceSource,
  distanceWindow,
  sourceColumn,
  sourceRead,
} from "./source-read";
import {
  columnCollation as declaredCollation,
  isTextType,
  mssqlCollation,
  mssqlTypeFromField,
} from "./type-mapper";
import type {
  TMssqlAdapterOptions,
  TMssqlDriver,
  TMssqlExecutor,
  TMssqlTransaction,
} from "./types";
import {
  describeVector,
  vectorColumnType,
  vectorDimensions,
  vectorDistanceSql,
  vectorFields,
  vectorNotSupported,
} from "./vector";
import type { TVectorField } from "./vector";
import {
  VIEW_DEFINITION_SQL,
  exactColumns,
  exactViewColumns,
  renderView,
  sameViewDefinition,
  viewCreateError,
} from "./views";

/** A table's exact columns (physical name → SQL type) and the filter options that cast their comparands. */
interface TExactColumns {
  columns: Map<string, string>;
  where?: TFilterVisitorOptions;
}

/** A geo or vector search: its distance-ranked source (`distanceSource`), window and page controls. */
interface TDistanceSearch {
  source: TSqlFragment;
  window: TGeoWindow;
  controls: DbControls;
  /** A read row with its distance column as `$distance` (geo) or `$score` (vector). */
  row: (row: Record<string, unknown>) => Record<string, unknown>;
}

/** The bound of a one-row write that is no exact primary key: the first match. */
const FIRST_MATCH: TSqlWriteLimit = { count: 1 };

/** Drivers whose session settings were checked ({@link MssqlAdapter.prepareTypeMapper}). */
const sessionChecked = new WeakSet<object>();

/** Rethrows `error` as the retryable `DbError` of its contention number, else as is. */
function contention(error: unknown): never {
  throw mssqlContention(error);
}

/** `exec` whose statements reject with the retryable `DbError` on contention (any statement can be the deadlock victim). */
function contentionExec(exec: TMssqlExecutor): TMssqlExecutor {
  return {
    run: (sql, params) => exec.run(sql, params).catch(contention),
    all: <T>(sql: string, params?: unknown[]) => exec.all<T>(sql, params).catch(contention),
    get: <T>(sql: string, params?: unknown[]) => exec.get<T>(sql, params).catch(contention),
    exec: (sql) => exec.exec(sql).catch(contention),
  };
}

/** A number, bigint or boolean bound to a text column as its text (see {@link MssqlAdapter.formatValue}). */
function textValue(value: unknown): unknown {
  return typeof value === "number" || typeof value === "bigint" || typeof value === "boolean"
    ? String(value)
    : value;
}

/**
 * Microsoft SQL Server adapter (SQL Server 2022 and later, Azure SQL
 * Database) for `@atscript/db`, over a {@link TMssqlDriver} (`MssqlDriver`).
 *
 * ```typescript
 * import { DbSpace } from '@atscript/db'
 * import { MssqlAdapter, MssqlDriver } from '@atscript/db-mssql'
 *
 * const driver = new MssqlDriver('mssql://app:secret@localhost:1433/shop')
 * const db = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() })
 * ```
 *
 * Constructing it never connects. Text compares the way the database's
 * collation says (case-insensitive on a stock server). The primary key's
 * `@db.default.increment` part is an IDENTITY column, which moves past
 * explicit ids; no other increment field is supported. Foreign keys are
 * created `NO ACTION`: Atscript DB runs cascades and set-null itself.
 * `decimal` columns are read and compared exactly.
 */
export class MssqlAdapter extends BaseDbAdapter {
  private static readonly NATIVE_DEFAULT_FNS: ReadonlySet<TDbDefaultFn> = new Set([
    "now",
    "increment",
  ]);

  /**
   * The space: {@link typeMapper} asks it which fields a foreign key
   * references; a view, which fields its aggregates read.
   */
  private _space?: DbSpace;

  // ── Per-table state (set with the metadata, onAfterFlatten) ─────────────
  /** The primary key's increment part: the IDENTITY column. */
  private _identity?: { column: string; start: number };
  /** Physical primary-key columns. */
  private _pkCols: string[] = [];
  /** The `@db.search.vector` fields, in field order (`vector.ts`). */
  private _vectorFields: TVectorField[] = [];
  /** {@link _exact}, reset with the metadata. */
  private _exactMemo?: TExactColumns;

  // ── Memos ───────────────────────────────────────────────────────────────
  private _poolExec?: TMssqlExecutor;
  private readonly _txExecs = new WeakMap<TMssqlTransaction, TMssqlExecutor>();
  private _indexMembersMemo?: { src: Map<string, TDbIndex>; names: Set<string> };
  private _replaceColumnsMemo?: ReturnType<typeof replaceColumnsFor>;
  private _insertTargetMemo?: TMssqlInsertTarget;
  private _fkByNameMemo?: Map<string, string[]>;

  constructor(
    protected readonly driver: TMssqlDriver,
    _options?: TMssqlAdapterOptions,
  ) {
    super();
  }

  // ── Transactions ────────────────────────────────────────────────────────

  /** Every adapter over this driver shares one transaction. */
  protected override _transactionOwner(): unknown {
    return this.driver;
  }

  /** Begins at READ COMMITTED; a stricter level is applied per statement (see `TMssqlTransaction`). */
  protected override async _beginTransaction(
    opts?: TTransactionOptions,
  ): Promise<TMssqlTransaction> {
    this._log(`BEGIN TRANSACTION (${opts?.isolation ?? "read committed"})`);
    return this.driver.begin(opts?.isolation);
  }

  /**
   * A transaction the server ended (a deadlock, a trigger's refusal) fails
   * its COMMIT with the error that ended it: the retryable contention code,
   * or `RULE_VIOLATION`, as the statement that met it answered.
   */
  protected override async _commitTransaction(state: unknown): Promise<void> {
    this._log("COMMIT");
    await (state as TMssqlTransaction).commit().catch((error: unknown) => {
      throw mssqlRuleViolation(error) ?? mssqlContention(error);
    });
  }

  /** Does nothing when the server has already ended the transaction (a deadlock victim). */
  protected override async _rollbackTransaction(state: unknown): Promise<void> {
    this._log("ROLLBACK");
    await (state as TMssqlTransaction).rollback();
  }

  /** The open transaction of this driver. */
  private _transaction(): TMssqlTransaction | undefined {
    return this._getTransactionState() as TMssqlTransaction | undefined;
  }

  /** The open transaction of this driver, else the driver; contention mapped. */
  private _exec(): TMssqlExecutor {
    const tx = this._transaction();
    if (!tx) return (this._poolExec ??= contentionExec(this.driver));
    let exec = this._txExecs.get(tx);
    if (!exec) this._txExecs.set(tx, (exec = contentionExec(tx)));
    return exec;
  }

  /** Runs a data statement, rethrowing a driver error as the `DbError` it means (`mapWriteError`). */
  private async _mapped<R>(fn: () => Promise<R>): Promise<R> {
    try {
      return await fn();
    } catch (error) {
      return mapWriteError(error, { fkByName: this._fkByName() });
    }
  }

  // ── Capabilities ────────────────────────────────────────────────────────

  override isolationLevels(): ReadonlySet<TDbIsolationLevel> {
    return ALL_ISOLATION_LEVELS;
  }

  /**
   * Locking reads: a table hint (`readLockHint`) — `WITH (XLOCK, ROWLOCK)`,
   * share `WITH (REPEATABLEREAD, ROWLOCK)`, `NOWAIT` / `READPAST` added. A
   * locking read is a current read, under READ_COMMITTED_SNAPSHOT too.
   * `skipLocked` is refused in a SERIALIZABLE transaction.
   */
  override supportsReadLocks(): boolean {
    return true;
  }

  /** `WITH "_w" AS (SELECT TOP (n) … ORDER BY …) UPDATE / DELETE "_w"`. */
  override supportsWriteLimit(): boolean {
    return true;
  }

  /** A concurrent writer of the same rows waits, then takes the next matches. */
  override writeLimitIsAtomic(): boolean {
    return true;
  }

  /**
   * The foreign keys are created `NO ACTION`: SQL Server refuses many
   * cascades (every self-reference, every table reachable by two paths), so
   * Atscript DB runs cascades and set-null itself (rule 9). `onUpdate` is
   * not carried out: the server refuses to change a key in use.
   */
  override supportsNativeForeignKeys(): boolean {
    return false;
  }

  /**
   * SQL Server checks the foreign keys (error 547), as PostgreSQL and MySQL
   * do: a key naming no row is `FK_VIOLATION`, the delete of a referenced
   * row `CONFLICT` (`FK_RESTRICT`) — Atscript DB reads no parent before a
   * write and leaves restrict / no action to the server.
   */
  override enforcesForeignKeyExistence(): boolean {
    return true;
  }

  /** `$some` / `$none` as correlated `[NOT] EXISTS`, in reads and writes alike. */
  override supportsRelationFilters(_mode: "read" | "write"): boolean {
    return true;
  }

  /** `$nulls`: a leading `CASE WHEN … IS NULL THEN 1 ELSE 0 END` key (NULL sorts lowest). */
  override supportsNullsPlacement(): boolean {
    return true;
  }

  override readonly emptyValues = "unknown";

  override supportsReplaceKeep(): boolean {
    return true;
  }

  override supportsNativeValueDefaults(): boolean {
    return true;
  }

  /** `now` and `increment` (an IDENTITY); uuids are generated client-side. */
  override nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
    return MssqlAdapter.NATIVE_DEFAULT_FNS;
  }

  /**
   * Computed view columns (every operand a `FLOAT`, `/` through `NULLIF`) and
   * first-row joins (a correlated `… OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY`).
   * Managed views are plain views, read by name; a materialized one is a
   * plain, always-live view.
   */
  override viewCapabilities(): ReadonlySet<TViewCapability> {
    return ALL_VIEW_CAPABILITIES;
  }

  // ── Metadata hooks ──────────────────────────────────────────────────────

  /**
   * Keeps the space: {@link typeMapper} asks it which fields a foreign key
   * references; a view, which fields its aggregates read.
   */
  override registerSpace(space: DbSpace): void {
    this._space = space;
  }

  /** Also adds the table to its space's tables (`space-tables.ts`). */
  override registerReadable(
    readable: Parameters<BaseDbAdapter["registerReadable"]>[0],
    logger?: TGenericLogger,
  ): void {
    super.registerReadable(readable, logger);
    if (this._space) registerSpaceTable(this._space, readable);
  }

  override onAfterFlatten(): void {
    const fields = this._table.fieldDescriptors;
    this._pkCols = this._table.primaryKeys.map((key) => this._table.physicalPath(key));
    const key = fields.find((f) => f.isPrimaryKey && isIncrement(f));
    this._identity = key && {
      column: key.physicalName,
      start: (key.defaultValue as { start?: number }).start ?? 1,
    };
    this._vectorFields = vectorFields(fields);
    this._exactMemo = undefined;
  }

  /**
   * The exact columns (read as text, compared through a DECIMAL cast):
   * physical name → SQL type — a table's `decimal` columns
   * (`exactColumns`), a view's `decimal` and `long` columns that hold an
   * exact value (`exactViewColumns`) — and the options of {@link _where}
   * that cast their comparands. Built on first use: a view asks the space
   * for its aggregates' sources.
   */
  private get _exact(): TExactColumns {
    if (!this._exactMemo) {
      const columns = this._table.isView
        ? exactViewColumns(this._table as AtscriptDbView, this._space, this.logger)
        : exactColumns(this._table.fieldDescriptors);
      const where =
        columns.size > 0 ? { placeholder: decimalOperandPlaceholder(columns) } : undefined;
      this._exactMemo = { columns, where };
    }
    return this._exactMemo;
  }

  /**
   * The SQL Server column type of `field` (see `mssqlTypeFromField`): a
   * `@db.search.vector` field is `VECTOR(n)` on a server with the type, else
   * JSON text (`vectorColumnType`); an encrypted field is `NVARCHAR(MAX)`; a
   * text field that is an index member or a foreign-key target is keyed
   * (`NVARCHAR(255)` without a length), since `NVARCHAR(MAX)` cannot be an
   * index key.
   */
  typeMapper(field: TDbFieldMeta): string {
    const dimensions = vectorDimensions(field);
    if (dimensions !== undefined) {
      return vectorColumnType(dimensions, this.driver.knownServerInfo());
    }
    if (field.encrypted) return "NVARCHAR(MAX)";
    return mssqlTypeFromField(field, !field.fkTargetField && this._isKeyed(field));
  }

  /** A member of a plain or unique index, or a field a foreign key references. */
  private _isKeyed(field: TDbFieldMeta): boolean {
    if (!this._table) return false;
    return this._indexMembers().has(field.physicalName) || this._isForeignKeyTarget(field);
  }

  /**
   * The physical columns a unique index never filters on, so the index
   * allows one empty value there: every member when a foreign key (of a
   * table in the space) references exactly its columns (a foreign key
   * cannot use a filtered index, rule 22), else the derived ones (a filtered
   * index cannot name a computed column, rule 20).
   */
  private _unfilteredMembers(): (index: TDbIndex) => ReadonlySet<string> {
    let derived: ReadonlySet<string> | undefined;
    let referenced: ReadonlySet<string> | undefined;
    return (index) => {
      const members = index.fields.map((f) => f.name);
      referenced ??= referencedColumnSets(this._space, this._table);
      if (referenced.has(fkKey(members))) return new Set(members);
      derived ??= new Set(
        this._table.fieldDescriptors.filter((f) => f.derived).map((f) => f.physicalName),
      );
      return derived;
    };
  }

  /** Whether a foreign key (of any table in the space) references `field`. */
  private _isForeignKeyTarget(field: TDbFieldMeta): boolean {
    return (
      this._space?.getReferencedFields(this._table.tableName, this._table.schema).has(field.path) ??
      false
    );
  }

  /** Physical columns of the table's plain and unique indexes (a fulltext member stays `MAX`). */
  private _indexMembers(): ReadonlySet<string> {
    const src = this._table.indexes;
    if (this._indexMembersMemo?.src !== src) {
      const names = new Set<string>();
      for (const index of src.values()) {
        if (!isPlainOrUnique(index)) continue;
        for (const f of index.fields) names.add(f.name);
      }
      this._indexMembersMemo = { src, names };
    }
    return this._indexMembersMemo.names;
  }

  /**
   * - a `db.geoPoint`: WKT text in, `[lng, lat]` out (`geoPointFormatter`);
   * - a `decimal`: a comparand in exponent notation is written out in plain
   *   digits (`plainDecimal`); it is read through a text cast;
   * - a text column that holds other values too (a union of primitives, a
   *   `@db.mssql.type` text override): a number, bigint or boolean is written
   *   and compared as its text (`"3.14159265358979"`, `"true"`). The server's
   *   own conversion would keep 6 significant digits of a float, and a
   *   number next to text in one multi-row insert fails;
   * - nothing else: a `long` binds as text and converts exactly, a BIT reads
   *   as a boolean.
   */
  override formatValue(
    field: TDbFieldMeta,
  ): TValueFormatterPair | ((value: unknown) => unknown) | undefined {
    if (field.encrypted) return undefined;
    if (field.isGeoPoint) return geoPointFormatter;
    if (field.storage === "json" || field.designType === "string") return undefined;
    if (field.designType === "decimal") return plainDecimal;
    return isTextType(mssqlTypeFromField(field)) ? textValue : undefined;
  }

  /**
   * Reads the server's facts when the table has vector fields, whose column
   * type depends on them ({@link typeMapper}); warns, once per driver and
   * only with a logger, about session settings the adapter does not expect.
   */
  async prepareTypeMapper(): Promise<void> {
    if (this._vectorFields.length > 0) {
      // (a connection failure: the statements that follow report it)
      await this.driver.serverInfo().catch(() => undefined);
    }
    await this._warnSessionSettings();
  }

  private async _warnSessionSettings(): Promise<void> {
    if (this.logger === NoopLogger || sessionChecked.has(this.driver)) return;
    sessionChecked.add(this.driver);
    const info = await this.driver.serverInfo().catch(() => undefined);
    if (!info) {
      // the statements that follow report the connection failure
      sessionChecked.delete(this.driver);
      return;
    }
    if (!info.readCommittedSnapshot) {
      this.logger.warn(
        "[atscript/db-mssql] READ_COMMITTED_SNAPSHOT is OFF: SQL Server's READ COMMITTED then takes shared locks, so readers and writers block each other and can deadlock. Recommended: ALTER DATABASE <db> SET READ_COMMITTED_SNAPSHOT ON (the Azure SQL default).",
      );
    }
    if (info.xactAbort) {
      this.logger.warn(
        "[atscript/db-mssql] sessions run with XACT_ABORT ON: any failed statement then ends its whole transaction. The adapter expects it OFF.",
      );
    }
    const off = (
      [
        ["ANSI_WARNINGS", info.ansiWarnings],
        ["ARITHABORT", info.arithAbort],
        ["ANSI_PADDING", info.ansiPadding],
        ["CONCAT_NULL_YIELDS_NULL", info.concatNullYieldsNull],
      ] as const
    )
      .filter(([, on]) => !on)
      .map(([name]) => name);
    if (off.length > 0) {
      this.logger.warn(
        `[atscript/db-mssql] sessions run with ${off.join(", ")} OFF; the adapter expects them ON (filtered indexes need them).`,
      );
    }
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  /** The WHERE of a filter on this table, decimal comparands cast exactly. */
  private _where(filter: FilterExpr): TSqlFragment {
    return buildWhere(filter, this._exact.where);
  }

  async findOne(query: DbQuery): Promise<Record<string, unknown> | null> {
    const rows = await this.findMany({ ...query, controls: { ...query.controls, $limit: 1 } });
    return rows[0] ?? null;
  }

  /** A locking read (`query.lock`) hints the table (`readLockHint`). */
  async findMany(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    if (query.lock) assertReadLock(query.lock, this._transaction()?.isolation);
    return this._read(query.controls, (extra) =>
      buildSelect(
        mssqlDialect,
        this.resolveTableName(),
        this._where(query.filter),
        query.controls,
        query.lock,
        undefined,
        extra,
      ),
    );
  }

  /** `$skip` / `$limit` per partition in one statement: a `ROW_NUMBER()` window over `partitionBy`. */
  override async findManyPerPartition(
    query: DbQuery,
    partitionBy: readonly string[],
  ): Promise<Array<Record<string, unknown>>> {
    const rows = await this._read(query.controls, (extra) =>
      buildPartitionedSelect(
        mssqlDialect,
        this.resolveTableName(),
        this._where(query.filter),
        query.controls,
        partitionBy,
        extra,
      ),
    );
    return stripPartitionRowNumber(rows);
  }

  /**
   * Runs the SELECT `build` renders with the decimal reads' extra columns,
   * the decimals restored as exact text. `$limit: 0` reads nothing (T-SQL
   * refuses `FETCH NEXT 0 ROWS`).
   */
  private async _read(
    controls: DbQuery["controls"],
    build: (extra: string | undefined) => TSqlFragment,
  ): Promise<Array<Record<string, unknown>>> {
    if (controls.$limit === 0) return [];
    const reads = decimalReads(this._exact.columns, controls.$select);
    const { sql, params } = build(reads?.extra);
    this._log(sql, params);
    return restoreDecimals(await this._mapped(() => this._exec().all(sql, params)), reads);
  }

  async count(query: DbQuery): Promise<number> {
    return this._countWhere(this._where(query.filter));
  }

  /** `COUNT_BIG(*)` of the rows of `from` (else the table) matching `where`. */
  private async _countWhere(
    where: TSqlFragment,
    from: TSqlFragment = { sql: this._quotedTable(), params: [] },
  ): Promise<number> {
    const sql = `SELECT COUNT_BIG(*) AS "cnt" FROM ${from.sql} WHERE ${where.sql}`;
    const params = [...from.params, ...where.params];
    this._log(sql, params);
    const row = await this._mapped(() => this._exec().get<{ cnt: unknown }>(sql, params));
    return Number(row?.cnt ?? 0);
  }

  /** A page and a count beside it, at once (one after the other in a transaction: one connection). */
  private async _pageAndCount(
    page: Promise<Array<Record<string, unknown>>>,
    count: () => Promise<number>,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    if (this.inTransactionScope()) await page;
    const [data, total] = await Promise.all([page, count()]);
    return { data, count: total };
  }

  // ── Aggregates and calendar buckets ─────────────────────────────────────

  /** Every function: `countDistinct` (`COUNT(DISTINCT x)`), `first` / `last` (`FIRST_VALUE … ROWS UNBOUNDED PRECEDING`). */
  override aggregateFns(): ReadonlySet<AggregateFn> {
    return ALL_AGGREGATE_FNS;
  }

  /** Arithmetic in an aggregate `$select`: every operand a `FLOAT`, `/` through `NULLIF`. */
  override supportsAggregateExpressions(): boolean {
    return true;
  }

  /** `$where` on an aggregate: a `CASE WHEN … THEN 1 ELSE 0 END` column, tested with `= 1`. */
  override supportsConditionalAggregates(): boolean {
    return true;
  }

  /** `countDistinct` over several fields: distinct `JSON_ARRAY`s of the rows whose fields are all set. */
  override supportsDistinctFieldLists(): boolean {
    return true;
  }

  /** Two-level aggregates: the inner level is a derived table, every column named. */
  override supportsNestedAggregates(): boolean {
    return true;
  }

  /**
   * Every unit. IANA zones map to SQL Server's Windows zone names (the Java
   * adapter's list); a zone without one, or one the server lacks, is
   * `BUCKET_TZ_UNAVAILABLE` (501).
   */
  override calendarBucketUnits(): ReadonlySet<BucketUnit> {
    return ALL_BUCKET_UNITS;
  }

  /**
   * A grouped read (`aggregates.ts`): `decimal` and `long` sums, averages and
   * picks leave the server as exact text, and so do decimal group keys (an
   * extra text column swapped in after the read); `$having` comparands of
   * those aliases bind through a DECIMAL cast, and those of a pick (`min`,
   * `max`, `first`, `last`) as its column's filter writes them
   * (`pickComparands`). `$limit: 0` reads nothing, after the bucket zones
   * are checked. A `$search` groups the rows the text search matches (its
   * predicate only: no relevance order).
   */
  async aggregate(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    const controls = pickComparands(query.controls, (field) => {
      const format = this.formatValue(field);
      return typeof format === "function" ? format : format?.toStorage;
    });
    // Zones first: an unknown zone is a 501 even when no row is asked for (rule 15)
    await ensureBucketZones(controls, this.driver, (sql, params) => {
      this._log(sql, params);
      return this._exec().get<{ n: unknown }>(sql, params);
    });
    if (!controls.$count && controls.$limit === 0) return [];
    const table = this.resolveTableName();
    const search = resolveAggregateSearch(controls);
    const where = search
      ? (await this._fullTextSearch(search.text, query, search.indexName)).where
      : this._where(query.filter);
    const exact = new Set([...this._exact.columns.keys(), ...exactAliases(controls)]);
    const filterOptions = { placeholder: decimalOperandPlaceholder(exact) };
    if (controls.$count) {
      const { sql, params } = buildAggregateCount(
        mssqlDialect,
        table,
        where,
        controls,
        filterOptions,
      );
      this._log(sql, params);
      const row = await mapQueryErrors(
        mssqlDialect,
        () => this._fullText(() => this._exec().get<{ count: unknown }>(sql, params)),
        controls,
      );
      return [{ count: Number(row?.count ?? 0) }];
    }
    const reads = textReads(exactGroupKeys(controls, this._exact.columns));
    const { sql, params } = buildAggregateSelect(
      mssqlDialect,
      table,
      where,
      controls,
      filterOptions,
      reads?.extra,
    );
    this._log(sql, params);
    const rows = await mapQueryErrors(
      mssqlDialect,
      () => this._fullText(() => this._exec().all(sql, params)),
      controls,
    );
    return restoreDecimals(rows, reads);
  }

  // ── Text search (fulltext/*) ────────────────────────────────────────────

  /** The table's fulltext groups and the default one, per index map. */
  private _fulltextMemo?: { src: Map<string, TDbIndex>; all: TDbIndex[]; def?: TDbIndex };
  private _searchIndexesMemo?: { src: Map<string, TDbIndex>; list: TSearchIndexInfo[] };
  /** The full-text index a structural step dropped in this sync run (`releaseFullText`), till index sync or a failed step takes it. */
  private _released?: TLiveFullText;

  private _fulltextIndexes(): NonNullable<MssqlAdapter["_fulltextMemo"]> {
    const src = this._table.indexes;
    if (this._fulltextMemo?.src !== src) {
      const all = [...src.values()].filter((i) => i.type === "fulltext");
      this._fulltextMemo = { src, all, def: defaultFulltextIndex(all) };
    }
    return this._fulltextMemo;
  }

  /**
   * One text entry per `@db.index.fulltext` group (integer members described
   * after the text ones) where the table can have SQL Server's full-text
   * index: a table with a single-column primary key, on a server with
   * Full-Text Search (assumed until a connection has read the server's
   * facts). Elsewhere none: `$search` then searches the
   * `@db.column.searchable` fields (rule 16). Then one vector entry per
   * `@db.search.vector` field where vectors are searchable
   * ({@link isVectorSearchable}).
   */
  override getSearchIndexes(): TSearchIndexInfo[] {
    const vectors = this.isVectorSearchable()
      ? this._vectorFields.map((field, i): TSearchIndexInfo => ({
          name: field.indexName,
          description: describeVector(field),
          type: "vector",
          fields: [field.path],
          isDefault: i === 0,
        }))
      : [];
    return [...this._textSearchIndexes(), ...vectors];
  }

  /** The text entries of {@link getSearchIndexes} (memoized: not to be changed). */
  private _textSearchIndexes(): readonly TSearchIndexInfo[] {
    const fullText = canHaveFullText({
      isView: this._table.isView,
      pkCols: this._pkCols,
      fullTextInstalled: this.driver.knownServerInfo()?.fullTextInstalled ?? true,
    });
    if (!fullText) return [];
    const src = this._table.indexes;
    let memo = this._searchIndexesMemo;
    if (memo?.src !== src) {
      const { all, def } = this._fulltextIndexes();
      const list = all.map((index): TSearchIndexInfo => ({
        name: index.name,
        aliases: [index.key],
        description: describeFulltext(index, (names) => `full-text index on ${names}`),
        type: "text",
        fields: this._indexLogicalPaths(index),
        isDefault: index === def,
      }));
      memo = this._searchIndexesMemo = { src, list };
    }
    return memo.list;
  }

  /**
   * `CONTAINS` over the group's text members (`fulltext/condition.ts`), OR-ed
   * with its integer arms. Without `$sort` rows come best first: integer-arm
   * matches, then `CONTAINSTABLE`'s rank, then the key (the key alone under
   * `$rank: false`). Rows written in the last seconds may not be found yet
   * ({@link waitForSearchIndex}).
   */
  override async search(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    if (!text.trim()) return [];
    return this._searchPage(await this._fullTextSearch(text, query, indexName), query.controls);
  }

  /** {@link search}'s page and the count of every match (the same predicate). */
  override async searchWithCount(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    if (!text.trim()) return { data: [], count: 0 };
    const search = await this._fullTextSearch(text, query, indexName);
    return this._pageAndCount(this._searchPage(search, query.controls), () =>
      this._fullText(() => this._countWhere(search.where)),
    );
  }

  /**
   * Resolves once SQL Server's full-text index of this table has taken in
   * every change: no pending change, no population running. Resolves at
   * once for a table without one. Writes and searches never wait by
   * themselves (rule 16): this is for tests and imports. It waits for every
   * session's changes, uncommitted ones too — call it outside a
   * transaction; another session's open transaction, or steady writes
   * elsewhere, keep it waiting till the timeout.
   *
   * @throws after `timeoutMs` (default 60 000), naming the pending count
   */
  async waitForSearchIndex(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<void> {
    await waitForFullText(this._exec(), this._quotedTable(), opts);
  }

  /** The search of `text` (not empty) over the index `indexName` (else the default one). */
  private async _fullTextSearch(
    text: string,
    query: DbQuery,
    indexName?: string,
  ): Promise<TFullTextSearch> {
    const { all, def } = this._fulltextIndexes();
    const index = indexName ? resolveFulltextIndex(all, indexName) : def;
    if (!index) throw searchIndexNotFound(indexName);
    let lcid = DEFAULT_LCID;
    let stopwordSet: Set<string> | undefined;
    if (splitFulltextFields(index).text.length > 0) {
      if (!(await this.driver.serverInfo()).fullTextInstalled) throw fullTextNotInstalled();
      const exec = this._exec();
      lcid = groupLcid(index, await languagesFor(exec, this.driver, [index]));
      // "all" leaves out a group of stop words only (SQL Server would match nothing)
      if (index.match === "all" && !keepsStopwords(all)) {
        stopwordSet = await stopwords(exec, this.driver, lcid);
      }
    }
    return fullTextSearch({
      table: this.resolveTableName(),
      index,
      text,
      filter: this._where(query.filter),
      controls: query.controls,
      pkCol: this._pkCols[0]!,
      lcid,
      stopwords: stopwordSet,
      placeholder: this._exact.where?.placeholder,
    });
  }

  /**
   * A search page (`sourceRead`): ranked over the `CONTAINSTABLE` join, else
   * over the table; the join's columns removed.
   */
  private async _searchPage(
    search: TFullTextSearch,
    controls: DbQuery["controls"],
  ): Promise<Array<Record<string, unknown>>> {
    const source = search.rankedFrom ?? { sql: this._quotedTable(), params: [] };
    const rows = await this._fullText(() =>
      this._read(controls, (extra) =>
        sourceRead(source, search.where, controls, search.order, extra),
      ),
    );
    if (search.rankedFrom) {
      for (const row of rows) for (const column of RANK_COLUMNS) delete row[column];
    }
    return rows;
  }

  /** Runs a read that may search, a full-text error rethrown as its `DbError` (`fullTextError`). */
  private _fullText<R>(fn: () => Promise<R>): Promise<R> {
    return fn().catch((error: unknown) => {
      throw fullTextError(error, this._table.tableName) ?? error;
    });
  }

  /** The full-text index the model wants (`desiredFullText`), the server's facts read first. */
  private async _fullTextPlan(): Promise<TFullTextPlan | undefined> {
    const info = await this.driver.serverInfo();
    const languages = await languagesFor(this._exec(), this.driver, this._fulltextIndexes().all);
    return desiredFullText({
      table: this._table.tableName,
      indexes: this._table.indexes,
      pkCols: this._pkCols,
      isView: this._table.isView,
      fullTextInstalled: info.fullTextInstalled,
      available: languages,
    });
  }

  /** The full-text index a structural step released since the last call, if any. */
  private _takeReleased(): TLiveFullText | undefined {
    const released = this._released;
    this._released = undefined;
    return released;
  }

  /**
   * Re-creates `released`, the full-text index a structural step of this
   * run released, when a step after it failed (`restoreFullText`): schema
   * sync runs no index sync after a failed column step, and searches need
   * the index. A failure here is only warned: the step's own error is the
   * one to report.
   */
  private async _restoreReleased(
    ctx: TMssqlSyncContext,
    released: TLiveFullText | undefined,
  ): Promise<void> {
    if (!released) return;
    await restoreFullText(ctx, released).catch((error: unknown) => {
      this.logger.warn(
        `[atscript/db-mssql] table "${this._table.tableName}": its full-text index, released for a step that failed, could not be re-created (the next schema sync creates it): ${(error as Error).message}`,
      );
    });
  }

  /**
   * Runs the structural `step` with the table's full-text index released
   * first, when it covers one of `columns` (outside the step's transaction:
   * SQL Server refuses the step while it exists, and its release inside
   * one). When the step fails, the index released in this run is re-created
   * before the error is rethrown.
   */
  private async _releasing<T>(
    ctx: TMssqlSyncContext,
    columns: TReleaseColumns,
    step: () => Promise<T>,
  ): Promise<T> {
    try {
      await releaseFullText(ctx, columns);
      return await step();
    } catch (error) {
      await this._restoreReleased(ctx, this._takeReleased());
      throw error;
    }
  }

  // ── Geo and vector search (geo.ts, vector.ts) ───────────────────────────

  /** `STDistance` on `GEOGRAPHY` points: meters on the WGS 84 ellipsoid, as PostGIS (rule 6). */
  override isGeoSearchable(): boolean {
    return true;
  }

  /**
   * The rows by distance from `point` (`[lng, lat]`): closest first, then by
   * the primary key; `$distance` in meters, within `$maxDistance` /
   * `$minDistance`. A row without a point is never returned. Without a
   * spatial index (a table without a primary key, or with one over 895
   * bytes) the table is scanned; without `$maxDistance` SQL Server's
   * optimizer scans and sorts too, and uses the spatial index with it.
   */
  override async geoSearch(
    point: [number, number],
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    return this._distancePage(this._geoSearch(point, query, indexName));
  }

  /** {@link geoSearch}'s page and the count of every row within the window. */
  override async geoSearchWithCount(
    point: [number, number],
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    return this._distancePageAndCount(this._geoSearch(point, query, indexName));
  }

  /** The rows of the geo index's column (`_resolveGeoColumn`) by their distance from `point`. */
  private _geoSearch(point: [number, number], query: DbQuery, indexName?: string): TDistanceSearch {
    const column = this._resolveGeoColumn(indexName);
    return {
      source: distanceSource(
        this.resolveTableName(),
        geoDistanceSql(sourceColumn(column), point),
        this._sourceWhere(query.filter),
      ),
      window: geoWindowFromControls(query.controls as Record<string, unknown>),
      controls: query.controls,
      row: renameGeoDistance,
    };
  }

  /**
   * On a server with the `vector` type (SQL Server 2025, Azure SQL; assumed
   * until a connection has read the server's facts), never on SQL Server
   * 2022, whose vector fields are JSON text (rule 17).
   */
  override isVectorSearchable(): boolean {
    return this._vectorFields.length > 0 && this.driver.knownServerInfo()?.vectorType !== false;
  }

  /**
   * An exact scan (rule 17): `VECTOR_DISTANCE` from `vector` to every row the
   * filter matches, closest first, then by the primary key; each row's
   * `$score` on the shared scale, rows under the threshold (`$threshold`,
   * else `@db.search.vector.threshold`) left out. `$limit` defaults to 20
   * (1,000 with a `$skip`).
   *
   * @throws `NOT_SUPPORTED` on a server without the `vector` type
   */
  override async vectorSearch(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    return this._distancePage(await this._vectorSearch(vector, query, indexName));
  }

  /** {@link vectorSearch}'s page and the count of every row reaching the threshold. */
  override async vectorSearchWithCount(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    return this._distancePageAndCount(await this._vectorSearch(vector, query, indexName));
  }

  /** The rows by their distance from `vector` over the index `indexName` (else the first). */
  private async _vectorSearch(
    vector: number[],
    query: DbQuery,
    indexName?: string,
  ): Promise<TDistanceSearch> {
    const field = indexName
      ? this._vectorFields.find((f) => f.indexName === indexName)
      : this._vectorFields[0];
    if (!field) throw vectorIndexNotFound(indexName);
    if (!(await this.driver.serverInfo()).vectorType) throw vectorNotSupported();
    const controls = query.controls;
    const threshold = (controls.$threshold as number | undefined) ?? field.threshold;
    return {
      source: distanceSource(
        this.resolveTableName(),
        vectorDistanceSql(sourceColumn(field.column), field, vector),
        this._sourceWhere(query.filter),
      ),
      window: {
        maxDistance:
          threshold === undefined ? undefined : vectorMaxDistance(field.similarity, threshold),
      },
      controls: { ...controls, $limit: controls.$limit ?? (controls.$skip ? 1000 : 20) },
      row: (row) => addVectorScore(row, field.similarity),
    };
  }

  /** The filter inside a `distanceSource`: relation predicates correlate to its alias `"t"`. */
  private _sourceWhere(filter: FilterExpr): TSqlFragment {
    return buildWhere(filter, { ...this._exact.where, qualifier: qi(SEARCH_SOURCE_ALIAS) });
  }

  /** A page of `search` (`distanceRead`), decimals read exactly. */
  private async _distancePage(search: TDistanceSearch): Promise<Array<Record<string, unknown>>> {
    const { source, window, controls } = search;
    const rows = await this._read(controls, (extra) =>
      distanceRead(source, window, controls, this._pkCols, extra),
    );
    return rows.map(search.row);
  }

  /** {@link _distancePage} and the count of every row of the search's source within its window. */
  private _distancePageAndCount(
    search: TDistanceSearch,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    return this._pageAndCount(this._distancePage(search), () =>
      this._countWhere(distanceWindow(search.window), search.source),
    );
  }

  // ── Inserts ─────────────────────────────────────────────────────────────

  async insertOne(data: Record<string, unknown>): Promise<TDbInsertResult> {
    const [insertedId] = await this._runInserts(
      [data],
      [planInsertOne(data, this._insertTarget())],
    );
    return { insertedId };
  }

  /** One statement runs alone; several (chunks, identity runs) run in one transaction. */
  async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    if (data.length === 0) return { insertedCount: 0, insertedIds: [] };
    const statements = planInsertMany(data, this._insertTarget());
    const run = () => this._runInserts(data, statements);
    const insertedIds = statements.length === 1 ? await run() : await this.withTransaction(run);
    return { insertedCount: insertedIds.length, insertedIds };
  }

  override supportsInsertIgnore(): boolean {
    return true;
  }

  /**
   * Conflict-ignoring insert: `ignoreGroup` (`insert-ignore.ts`, MySQL's
   * algorithm) per chunk and identity run, a row without columns a group of
   * its own (`columnlessApart`: every group's INSERT is one statement). One
   * row outside a transaction is one statement; anything else runs in one
   * transaction.
   */
  override async insertManyIgnore(
    data: Array<Record<string, unknown>>,
    opts?: TDbInsertIgnoreOptions,
  ): Promise<TDbInsertIgnoreSlot[]> {
    if (data.length === 0) return [];
    const inTx = this._transaction() !== undefined;
    const mode = {
      precheck: opts?.inCallerTransaction ?? inTx,
      lock: opts?.lockConflicts === true,
    };
    const ctx = this._ignoreContext();
    const identity = this._identity?.column;
    const run = async () => {
      const slots: TDbInsertIgnoreSlot[] = Array.from({ length: data.length }, () => null);
      for (const group of insertRuns(data, identity).flatMap((r) => columnlessApart(r, identity))) {
        const groupSlots = await ignoreGroup(group, mode, ctx);
        groupSlots.forEach((slot, k) => (slots[group.at[k]!] = slot));
      }
      return slots;
    };
    return data.length === 1 && !inTx ? run() : this.withTransaction(run);
  }

  /** What `ignoreGroup` needs of this table: its key sets and the statements it runs. */
  private _ignoreContext(): TIgnoreContext {
    return {
      keySets: this._table.uniqueKeySets.filter((set) => set.length > 0),
      exact: this._table.getMetadata().exactFields,
      pkCols: this._pkCols,
      runner: {
        insert: async (group) => {
          const statements = planInsertMany(group.rows, this._insertTarget());
          const ids = await this._runInserts(group.rows, statements);
          return ids.map((insertedId) => ({ insertedId }));
        },
        findStored: async (filters, columns) => {
          const reads = textReads(pickColumns(this._exact.columns, columns));
          const wheres = filters.map((filter) => this._where(filter));
          const table = this.resolveTableName();
          const { sql, params } = keyRowsSql(table, wheres, columns, reads?.extra);
          this._log(sql, params);
          return restoreDecimals(await this._mapped(() => this._exec().all(sql, params)), reads);
        },
        lockStored: async (filter, columns) => {
          const { sql, params } = lockRowsSql(
            this.resolveTableName(),
            this._where(filter),
            columns,
          );
          this._log(sql, params);
          await this._mapped(() => this._exec().all(sql, params));
        },
        ended: () => this._transaction()?.ended === true,
      },
    };
  }

  /** Runs `statements` in order; the inserted id of each of `rows`. */
  private async _runInserts(
    rows: ReadonlyArray<Record<string, unknown>>,
    statements: readonly TMssqlInsertStatement[],
  ): Promise<unknown[]> {
    const ids: unknown[] = Array.from({ length: rows.length });
    const identity = this._identity?.column;
    for (const statement of statements) {
      this._log(statement.sql, statement.params);
      const result = await this._mapped(() => this._exec().run(statement.sql, statement.params));
      const keys = statement.generated ? sortByIdentity(result.rows, identity!) : [];
      statement.at.forEach((at, k) => {
        const key = keys[k];
        ids[at] = this._resolveInsertedId(rows[at]!, identity && key?.[identity], key);
      });
    }
    return ids;
  }

  /** What the insert planner needs of this table, built once. */
  private _insertTarget(): TMssqlInsertTarget {
    return (this._insertTargetMemo ??= {
      table: this.resolveTableName(),
      identity: this._identity?.column,
      keys: this._pkCols.map((column) => ({
        column,
        type: this.typeMapper(this._table.fieldDescriptors.find((f) => f.physicalName === column)!),
      })),
      fill: defaultFill(this._table.fieldDescriptors, (field) => this.typeMapper(field)),
      inserts: new InsertSqlCache(mssqlDialect),
    });
  }

  // ── Updates, replaces, deletes ──────────────────────────────────────────

  /**
   * `data` without the IDENTITY column: SQL Server refuses to update one,
   * even to its own value, and a replace passes the row's id along (the row
   * is matched by its key, so nothing is lost).
   */
  private _withoutIdentity(data: Record<string, unknown>): Record<string, unknown> {
    const column = this._identity?.column;
    return column === undefined ? data : without(data, column);
  }

  /** The bound of a one-row write: none for an exact primary key, else the first match. */
  private _oneRow(filter: FilterExpr): TSqlWriteLimit | undefined {
    return isExactKeyFilter(filter, this._pkCols) ? undefined : FIRST_MATCH;
  }

  /** Runs an UPDATE / DELETE: the rows it wrote. */
  private async _write(statement: TSqlFragment): Promise<number> {
    this._log(statement.sql, statement.params);
    const { affectedRows } = await this._mapped(() =>
      this._exec().run(statement.sql, statement.params),
    );
    return affectedRows;
  }

  /** Runs an UPDATE; matched = modified (the server counts the rows it wrote). */
  private async _update(statement: TSqlFragment): Promise<TDbUpdateResult> {
    const rows = await this._write(statement);
    return { matchedCount: rows, modifiedCount: rows };
  }

  /**
   * An exact primary-key filter is a plain UPDATE; any other filter updates
   * the first match through `WITH "_w" AS (SELECT TOP (1) …) UPDATE "_w"`.
   * The version bump and its compare-and-set predicate are on the UPDATE.
   */
  // oxlint-disable-next-line max-params
  async updateOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    expectedVersion?: number,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const where = this._where(filter);
    const set = this._withoutIdentity(data);
    const versionColumn = this._versionColumnFor(opts, expectedVersion);
    return this._update(
      boundedWrite(this.resolveTableName(), where, this._oneRow(filter), (table, on) =>
        buildUpdate(mssqlDialect, table, set, on, undefined, ops, versionColumn, expectedVersion),
      ),
    );
  }

  async updateMany(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const where = this._where(filter);
    const set = this._withoutIdentity(data);
    const versionColumn = this._versionColumnFor(opts);
    const bound = opts?.limit ? writeBound(opts.limit) : undefined;
    return this._update(
      boundedWrite(this.resolveTableName(), where, bound, (table, on) =>
        buildUpdate(mssqlDialect, table, set, on, undefined, ops, versionColumn),
      ),
    );
  }

  /**
   * A full replace as an UPDATE: every column the payload omits becomes NULL
   * (`= DEFAULT` for a `now` default), `opts.keep` columns stay as stored.
   */
  async replaceOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    expectedVersion?: number,
    opts?: TDbReplaceOptions,
  ): Promise<TDbUpdateResult> {
    const full = fillReplacePayload(
      data,
      this._replaceColumns(),
      this._table.versionColumnPhysical,
      [...this._table.onUpdateIncPhysical, ...(opts?.keep ?? [])],
    );
    return this.updateOne(filter, full, this._onUpdateIncOps(), expectedVersion);
  }

  async replaceMany(filter: FilterExpr, data: Record<string, unknown>): Promise<TDbUpdateResult> {
    return this.updateMany(filter, data, this._onUpdateIncOps());
  }

  /** The columns a full replace assigns (`replaceColumnsFor`), built once. */
  private _replaceColumns(): ReturnType<typeof replaceColumnsFor> {
    return (this._replaceColumnsMemo ??= replaceColumnsFor(
      this._table.fieldDescriptors,
      this.nativeDefaultFns(),
    ));
  }

  /** As {@link updateOne}: a plain DELETE on an exact key, else `… TOP (1) …) DELETE FROM "_w"`. */
  async deleteOne(filter: FilterExpr): Promise<TDbDeleteResult> {
    const where = this._where(filter);
    return this._delete(where, this._oneRow(filter));
  }

  async deleteMany(filter: FilterExpr, opts?: TDbDeleteManyOptions): Promise<TDbDeleteResult> {
    const where = this._where(filter);
    return this._delete(where, opts?.limit ? writeBound(opts.limit) : undefined);
  }

  private async _delete(
    where: TSqlFragment,
    bound: TSqlWriteLimit | undefined,
  ): Promise<TDbDeleteResult> {
    const statement = boundedWrite(this.resolveTableName(), where, bound, (table, on) =>
      buildDelete(mssqlDialect, table, on),
    );
    return { deletedCount: await this._write(statement) };
  }

  // ── Schema ──────────────────────────────────────────────────────────────

  private _quotedTable(): string {
    return quoteTableName(this.resolveTableName());
  }

  /** The table's foreign keys by constraint name → their physical columns (error mapping). */
  private _fkByName(): Map<string, string[]> {
    if (!this._fkByNameMemo) {
      const map = new Map<string, string[]>();
      for (const fk of this._table.foreignKeys.values()) {
        const { fields } = fkColumns(fk);
        map.set(fkName(this._table.tableName, fields), fields);
      }
      this._fkByNameMemo = map;
    }
    return this._fkByNameMemo;
  }

  /**
   * Creates the table when it does not exist (and its `@db.schema`), with
   * its primary key, defaults, derived (persisted computed) columns and
   * foreign keys (`NO ACTION`; those to `opts.deferForeignKeysTo` left to
   * {@link syncForeignKeys}); the indexes come from {@link syncIndexes}.
   * A managed view is created, or altered when its definition changed
   * ({@link _ensureView}).
   *
   * @throws for an increment field other than the primary key's one part
   *   (one IDENTITY per table)
   */
  async ensureTable(opts?: TEnsureTableOptions): Promise<void> {
    if (this._table.isView) {
      await this._ensureView(this._table as AtscriptDbView);
      return;
    }
    this._assertIncrements();
    this._warnForeignKeyCollations();
    // the server's facts first: the column types and derived DDL depend on them
    const info = await this.driver.serverInfo();
    await this._ensureSchema();
    const sql = buildCreateTable(
      this._quotedTable(),
      this._table.fieldDescriptors,
      this._table.foreignKeys,
      {
        name: this._table.tableName,
        typeMapper: (field) => this.typeMapper(field),
        dialect: ddlDialect(info),
        identity: this._identity,
        deferForeignKeysTo: opts?.deferForeignKeysTo,
      },
    );
    this._log(sql);
    await this._exec().exec(sql);
  }

  /** Creates the `@db.schema` of the table or view when it does not exist. */
  private async _ensureSchema(): Promise<void> {
    const schema = this._table.schema;
    if (!schema) return;
    const sql = createSchemaSql(schema);
    this._log(sql);
    await this._exec().exec(sql);
  }

  /**
   * Creates `view`, or alters it when its stored definition differs: an
   * ALTER of the same text still changes the view's `modify_date`, and
   * schema sync ensures every managed view on every run. A changed
   * definition replaces the view in place: also a view whose JSON leaves
   * were read lax once the database reaches compatibility level 170
   * (`ddlDialect`, rule 23). The statement renders first, so what it cannot
   * render (a `matches` predicate) fails before any DDL; it runs alone
   * (`CREATE VIEW` must start its batch).
   */
  private async _ensureView(view: AtscriptDbView): Promise<void> {
    const dialect = ddlDialect(await this.driver.serverInfo());
    const ddl = renderView(view, this.resolveTableName(), dialect, this._space, this.logger);
    await this._ensureSchema();
    const exec = this._exec();
    const params = [this._quotedTable()];
    this._log(VIEW_DEFINITION_SQL, params);
    const row = await exec.get<{ d: string | null }>(VIEW_DEFINITION_SQL, params);
    if (row?.d && sameViewDefinition(row.d, ddl)) return;
    this._log(ddl);
    await exec.exec(ddl).catch((error: unknown) => {
      throw viewCreateError(view.tableName, error);
    });
  }

  /** Only the primary key's one increment part is supported: it is the table's one IDENTITY. */
  private _assertIncrements(): void {
    const [refusal] = this._incrementRefusals();
    if (refusal) throw new Error(refusal);
  }

  /** Why each increment field other than the primary key's one part cannot be (one IDENTITY per table). */
  private _incrementRefusals(): string[] {
    return this._table.fieldDescriptors
      .filter((f) => !f.ignored && isIncrement(f) && f.physicalName !== this._identity?.column)
      .map(
        (f) =>
          `"${this._table.tableName}.${f.path}": SQL Server supports only the primary key's @db.default.increment (one IDENTITY per table)`,
      );
  }

  /** Warns about a foreign-key column whose own collation is replaced by its target's (SQL Server requires them equal). */
  private _warnForeignKeyCollations(): void {
    for (const field of this._table.fieldDescriptors) {
      const target = field.fkTargetField;
      if (!target) continue;
      const own = mssqlCollation(field);
      if (own !== undefined && own !== mssqlCollation(target)) {
        this.logger.warn(
          `[atscript/db-mssql] "${this._table.tableName}.${field.path}": its own collation is not used — a foreign-key column takes the referenced column's ("${target.path}"), as SQL Server requires`,
        );
      }
    }
  }

  async tableExists(): Promise<boolean> {
    const params = [this._quotedTable()];
    this._log(TABLE_EXISTS_SQL, params);
    const row = await this._exec().get<{ e: number }>(TABLE_EXISTS_SQL, params);
    return row?.e === 1;
  }

  /**
   * Plain and unique indexes. A unique index over fields that may be empty
   * is filtered (`WHERE "a" IS NOT NULL …`), so many rows may leave them
   * empty — except a derived member, which a filtered index cannot name,
   * and an index whose columns a foreign key references, which a foreign
   * key cannot use filtered. A member that becomes required or optional, a
   * foreign key that starts or stops referencing the index's columns, or a
   * changed sort order rebuilds the index: replaced in one statement
   * (`putIndex`), so a rebuild SQL Server refuses keeps the old index. A
   * stale index a foreign key uses (a renamed one) loses it first, in the
   * same transaction (`dropForeignKeysUsing`: only a foreign key of the
   * space's tables, whose own sync adds it back to the new index; another
   * is refused). Rule 3's key length moves with the indexes: a text
   * member without a length is narrowed to `NVARCHAR(255)` right before its
   * index is created, and widened back to `NVARCHAR(MAX)` once no index is
   * left over it (also when another index failed). A geo index is a spatial
   * index (`spatialIndexSql`), skipped with a warning on a table without a
   * primary key or with one over 895 bytes (SQL Server needs a clustered one
   * of at most that size: `geoIndexVerdict`). The full-text index
   * comes last (`fulltext/sync.ts`), reported as `atscript__fulltext`: a
   * key-length ALTER may have released it.
   */
  protected override async _syncIndexes(
    dryRun: boolean,
    opts?: TSyncIndexesOptions,
  ): Promise<TIndexChange[]> {
    const ctx = this._syncContext();
    const { quoted, unfiltered } = ctx.table!;
    const exec = this._exec();
    // an index the model keeps is never dropped: created while one of its
    // name is live (it drifted), it replaces that one in one statement
    const live = new Set<string>();
    let failure: unknown;
    const failed = (error: unknown): [] => {
      failure ??= error;
      return [];
    };
    const changes = await this.syncIndexesWithDiff({
      dryRun,
      skipIndex: (index) => this._indexSkip(index),
      listExisting: async () => {
        const indexes = groupIndexRows(
          await exec.all<{ name: string; col: string; desc: boolean; filter: string | null }>(
            LIST_INDEXES_SQL,
            [quoted],
          ),
        );
        for (const { name } of indexes) live.add(name);
        return indexes;
      },
      renderDesiredDefinition: (index) => indexFilterDefinition(index, unfiltered(index)),
      renderDesiredColumn: (_index, f) => indexPart(f.name, f.sort === "desc"),
      createIndex: (index, name) =>
        index.type === "geo"
          ? run(ctx, spatialIndexSql(quoted, index, name))
          : putIndex(ctx, index, name, live.has(name)),
      dropIndex: async (name) => {
        if (isPlainOrUnique(this._table.indexes.get(name))) return; // (see `live`)
        // (an index a foreign key uses loses those foreign keys first: a renamed one)
        await ctx.transaction(async () => {
          await dropForeignKeysUsing(
            ctx,
            name,
            `Index "${name}" of "${this._table.tableName}" can't be dropped (SQL Server keeps an index a foreign key uses)`,
          );
          await run(ctx, dropIndexSql(quoted, name));
        });
      },
    }).catch(failed);
    // (also when an index failed: a column whose last index went is widened)
    if (!dryRun) await widenKeyLengths(ctx).catch(failed);
    // taken whatever follows: a release never outlives its run
    const released = dryRun ? undefined : this._takeReleased();
    const fullText = await this._fullTextPlan()
      .then((desired) =>
        syncFullText(ctx, { dryRun, released, desired, keyPending: opts?.keepPrimaryKey }),
      )
      .catch(async (error: unknown) => {
        // the index released above is back as it was, rather than none
        await this._restoreReleased(ctx, released);
        return failed(error);
      });
    if (failure !== undefined) throw failure;
    return [...changes, ...fullText];
  }

  /**
   * Index sync's verdict on `index`: a plain or unique one is built
   * (`undefined`); a geo one by `geoIndexVerdict` (built over a `GEOGRAPHY`
   * column of a table with a primary key of at most 895 bytes, else warned
   * and skipped, or skipped silently over a column that is no `GEOGRAPHY`);
   * any other kind is not this sync's (`null`).
   */
  private _indexSkip(index: TDbIndex): string | null | undefined {
    if (index.type !== "geo") return isPlainOrUnique(index) ? undefined : null;
    return geoIndexVerdict(index, this._table, (field) => this.typeMapper(field));
  }

  // ── Schema sync ─────────────────────────────────────────────────────────

  /** `ALTER COLUMN` changes a column's type in place (its dependants lifted and restored). */
  override supportsColumnModify = true;

  /**
   * What sync cannot build, reported by `plan()` too: an increment field
   * other than the primary key's one part (for a new table as for one that
   * exists), and a vector field it can't fill — a new required one on a
   * table with rows, one becoming required while a row has none
   * (`unfilledVectors`).
   */
  override async syncRefusals(changes: TSyncChanges): Promise<string[]> {
    if (this._table.isView) return [];
    return [
      ...this._incrementRefusals(),
      ...(await columns.unfilledVectors(this._syncContext(), changes)),
    ];
  }

  /** The default collation of a server ignores case. */
  override readonly comparesTextExactly = false;

  /** Of the collations of SQL Server only the `_BIN` / `_BIN2` ones tell every two texts apart. */
  override declaresExactText(field: TAtscriptAnnotatedType): boolean | undefined {
    const native = field.metadata.get("db.mssql.collate" as never) as string | undefined;
    return native === undefined ? super.declaresExactText(field) : /_BIN2?$/i.test(native);
  }

  /** The collation of a `@db.column.collate` field's column, as `sys.columns` names it (a foreign key's: its target's). */
  override columnCollation(field: TDbFieldMeta): string | undefined {
    return declaredCollation(field);
  }

  /** Whether the text column holds a value that is no JSON list or object (`ISJSON`). */
  override async holdsPlainText(column: string, tableName: string): Promise<boolean> {
    return objects.holdsPlainText(this._syncContext(), column, tableName);
  }

  /** What the `sync/*` steps need of this adapter; the table part only when one is bound. */
  private _syncContext(): TMssqlSyncContext {
    const table = this._table;
    const schema = table?.schema;
    return {
      exec: () => this._exec(),
      transaction: (fn) => this.withTransaction(fn),
      log: (sql) => this._log(sql),
      logger: this.logger,
      qualify: (name, inSchema = schema) => (inSchema ? `${qi(inSchema)}.${qi(name)}` : qi(name)),
      releasedFullText: (index) => {
        // the first release of the run: the index the table had
        this._released ??= index;
      },
      spaceTables: () => (table ? spaceTableNames(this._space, table) : []),
      table: table && {
        name: table.tableName,
        quoted: this._quotedTable(),
        readable: table,
        identity: this._identity,
        typeMapper: (field) => this.typeMapper(field),
        // (known in a sync: its first statement read it)
        dialect: ddlDialect(this.driver.knownServerInfo()),
        unfiltered: this._unfilteredMembers(),
      },
    };
  }

  /**
   * The live columns: type, nullability, key membership, default (in the
   * model's form: `fn:now`, an unquoted string, `fn:increment` for the
   * IDENTITY), computed (`generated`). A text column whose length rule 3
   * alone decides reports the model's type while it is `NVARCHAR(255)` or
   * `NVARCHAR(MAX)`: index sync owns that length.
   */
  async getExistingColumns(): Promise<TExistingColumn[]> {
    return columns.existingColumns(this._syncContext(), this._quotedTable());
  }

  /** {@link getExistingColumns} of `tableName` (in the bound table's schema). */
  async getExistingColumnsForTable(tableName: string): Promise<TExistingColumn[]> {
    const ctx = this._syncContext();
    return columns.existingColumns(ctx, ctx.qualify(tableName));
  }

  /**
   * Renames, adds, backfills, type / nullability / default changes in one
   * transaction (see `sync/columns.ts`).
   *
   * @throws for an increment field other than the primary key's one part
   */
  async syncColumns(diff: TColumnDiff): Promise<TSyncColumnResult> {
    this._assertIncrements();
    const ctx = this._syncContext();
    return this._releasing(
      ctx,
      () => columns.structuralColumns(ctx, diff),
      () => columns.syncColumns(ctx, diff),
    );
  }

  async dropColumns(names: string[]): Promise<void> {
    const ctx = this._syncContext();
    await this._releasing(ctx, names, () => columns.dropColumns(ctx, names));
  }

  async dropIndexesForColumns(names: string[]): Promise<void> {
    const ctx = this._syncContext();
    await this._releasing(ctx, names, () => columns.dropIndexesForColumns(ctx, names));
  }

  /**
   * Copies the values of the JSON text column `source` into the columns of
   * its fields (`buildJsonColumnCopy`, read in full through OPENJSON): each
   * converts to its column's type as it is written, so a value that does
   * not convert, or text longer than its column, fails the sync.
   */
  async copyFromJsonColumn(source: string, targets: readonly TJsonCopyTarget[]): Promise<void> {
    const sql = buildJsonColumnCopy(mssqlDialect, this.resolveTableName(), source, targets);
    this._log(sql);
    await this._exec().exec(sql);
  }

  /** Rebuilds the table under a temporary name and swaps it in, in one transaction. */
  async recreateTable(): Promise<void> {
    await recreateTable(this._syncContext());
  }

  /** The full-text index is released first: its key index is the primary key's. */
  async rebuildPrimaryKey(change: TPrimaryKeyChange): Promise<void> {
    const ctx = this._syncContext();
    await this._releasing(ctx, "key", () => rebuildPrimaryKey(ctx, change));
  }

  async countKeyViolations(cols: readonly string[], tableName?: string): Promise<number> {
    return objects.countKeyViolations(this._syncContext(), cols, tableName);
  }

  override async hasRows(tableName?: string): Promise<boolean> {
    return objects.hasRows(this._syncContext(), tableName);
  }

  async dropTable(): Promise<void> {
    await objects.dropTable(this._syncContext());
  }

  override async dropTableByName(tableName: string, schema?: string): Promise<void> {
    await objects.dropTableByName(this._syncContext(), tableName, schema);
  }

  /** The foreign keys among the tables first (a cycle), then the tables, in one transaction. */
  override async dropTablesByName(
    tableNames: string[],
    schemas?: ReadonlyArray<string | undefined>,
  ): Promise<void> {
    await objects.dropTablesByName(this._syncContext(), tableNames, schemas);
  }

  override async dropViewByName(viewName: string, schema?: string): Promise<void> {
    await objects.dropViewByName(this._syncContext(), viewName, schema);
  }

  /** `sp_rename`, with the `PK_` / `DF_` / `FK_` constraints named after the table. */
  async renameTable(oldName: string): Promise<void> {
    await objects.renameTable(this._syncContext(), oldName);
  }

  async getObjectKind(name: string, schema?: string): Promise<TDbObjectKind | undefined> {
    return objects.getObjectKind(this._syncContext(), name, schema);
  }

  async getReferencingForeignKeys(
    tableName: string,
    schema?: string,
  ): Promise<TReferencingForeignKey[]> {
    return objects.getReferencingForeignKeys(this._syncContext(), tableName, schema);
  }

  async syncForeignKeys(): Promise<TForeignKeyChange[]> {
    return this.syncForeignKeysWithDiff(
      foreignKeys.foreignKeyDiffOptions(this._syncContext(), false),
    );
  }

  async planForeignKeys(): Promise<TForeignKeyChange[]> {
    return this.syncForeignKeysWithDiff(
      foreignKeys.foreignKeyDiffOptions(this._syncContext(), true),
    );
  }

  async dropForeignKeys(fkFieldKeys: string[]): Promise<void> {
    await foreignKeys.dropForeignKeys(this._syncContext(), fkFieldKeys);
  }
}

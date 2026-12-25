import { ALL_ISOLATION_LEVELS, BaseDbAdapter, NoopLogger, fkColumns } from "@atscript/db";
import type {
  DbQuery,
  DbSpace,
  FilterExpr,
  TDbDefaultFn,
  TDbDeleteManyOptions,
  TDbDeleteResult,
  TDbFieldMeta,
  TDbIndex,
  TDbInsertManyResult,
  TDbInsertResult,
  TDbIsolationLevel,
  TDbReplaceOptions,
  TDbUpdateOptions,
  TDbUpdateResult,
  TDbWriteLimit,
  TEnsureTableOptions,
  TFieldOps,
  TIndexChange,
  TTransactionOptions,
  TValueFormatterPair,
} from "@atscript/db";
import {
  buildDelete,
  buildPartitionedSelect,
  buildSelect,
  buildUpdate,
  fillReplacePayload,
  isExactKeyFilter,
  orderByList,
  replaceColumnsFor,
  stripPartitionRowNumber,
  writeLimitCount,
} from "@atscript/db-sql-tools";
import type { TFilterVisitorOptions, TSqlFragment } from "@atscript/db-sql-tools";

import { BOUNDED_TARGET, boundedWrite } from "./bounded-write";
import type { TMssqlWriteBound } from "./bounded-write";
import {
  TABLE_EXISTS_SQL,
  LIST_INDEXES_SQL,
  buildCreateTable,
  columnDefaultSql,
  createIndexSql,
  createSchemaSql,
  dropIndexSql,
  fkName,
  groupIndexRows,
  indexFilterDefinition,
} from "./ddl";
import { decimalReads, restoreDecimals } from "./decimal-read";
import { mssqlDialect, quoteTableName } from "./dialect";
import { mapWriteError, mssqlContention } from "./errors";
import { buildWhere, decimalOperandPlaceholder } from "./filter-builder";
import { planInsertMany, planInsertOne, sortByIdentity } from "./insert";
import type { TMssqlInsertStatement, TMssqlInsertTarget } from "./insert";
import { geoPointFormatter } from "./point-value";
import { isTextType, mssqlCollation, mssqlTypeFromField } from "./type-mapper";
import type {
  TMssqlAdapterOptions,
  TMssqlDriver,
  TMssqlExecutor,
  TMssqlTransaction,
} from "./types";

/** The WHERE of a bounded write's outer statement: the CTE picked the rows. */
const ALL_ROWS: TSqlFragment = { sql: "1=1", params: [] };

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

  /** The space: {@link typeMapper} asks it which fields a foreign key references. */
  private _space?: DbSpace;

  // ── Per-table state (set with the metadata, onAfterFlatten) ─────────────
  /** The primary key's increment part: the IDENTITY column. */
  private _identity?: { column: string; start: number };
  /** Physical primary-key columns. */
  private _pkCols: string[] = [];
  /** Physical names of the exact `decimal` columns (read as text, compared through a cast). */
  private _decimalColumns = new Set<string>();
  /** The options of {@link _where}: the decimal comparand casts, when the table has decimals. */
  private _whereOpts?: TFilterVisitorOptions;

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

  protected override async _commitTransaction(state: unknown): Promise<void> {
    this._log("COMMIT");
    try {
      await (state as TMssqlTransaction).commit();
    } catch (error) {
      throw mssqlContention(error);
    }
  }

  /** Does nothing when the server has already ended the transaction (a deadlock victim). */
  protected override async _rollbackTransaction(state: unknown): Promise<void> {
    this._log("ROLLBACK");
    await (state as TMssqlTransaction).rollback();
  }

  /** The open transaction of this driver, else the driver; contention mapped. */
  private _exec(): TMssqlExecutor {
    const tx = this._getTransactionState() as TMssqlTransaction | undefined;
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

  /** `WITH "_w" AS (SELECT TOP (n) … ORDER BY …) UPDATE / DELETE "_w"`. */
  override supportsWriteLimit(): boolean {
    return true;
  }

  /** A concurrent writer of the same rows waits, then takes the next matches. */
  override writeLimitIsAtomic(): boolean {
    return true;
  }

  /**
   * SQL Server enforces the foreign keys, but they are created `NO ACTION`:
   * it refuses many cascades (every self-reference, every table reachable by
   * two paths), so Atscript DB runs cascades and set-null itself.
   */
  override supportsNativeForeignKeys(): boolean {
    return false;
  }

  /** `$some` / `$none` as correlated `[NOT] EXISTS`, in reads and writes alike. */
  override supportsRelationFilters(_mode: "read" | "write"): boolean {
    return true;
  }

  /** `$nulls`: a leading `CASE WHEN … IS NULL THEN 1 ELSE 0 END` key (NULL sorts lowest). */
  override supportsNullsPlacement(): boolean {
    return true;
  }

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

  // ── Metadata hooks ──────────────────────────────────────────────────────

  /** Keeps the space: {@link typeMapper} asks it which fields a foreign key references. */
  override registerSpace(space: DbSpace): void {
    this._space = space;
  }

  override onAfterFlatten(): void {
    const fields = this._table.fieldDescriptors;
    this._pkCols = this._table.primaryKeys.map((key) => this._table.physicalPath(key));
    const key = fields.find((f) => f.isPrimaryKey && isIncrement(f));
    this._identity = key && {
      column: key.physicalName,
      start: (key.defaultValue as { start?: number }).start ?? 1,
    };
    this._decimalColumns = new Set(
      fields
        .filter((f) => f.designType === "decimal" && !f.encrypted && f.storage !== "json")
        .map((f) => f.physicalName),
    );
    this._whereOpts =
      this._decimalColumns.size > 0
        ? { placeholder: decimalOperandPlaceholder(this._decimalColumns) }
        : undefined;
  }

  /**
   * The SQL Server column type of `field` (see `mssqlTypeFromField`): an
   * encrypted field is `NVARCHAR(MAX)`; a text field that is an index member
   * or a foreign-key target is keyed (`NVARCHAR(255)` without a length),
   * since `NVARCHAR(MAX)` cannot be an index key.
   */
  typeMapper(field: TDbFieldMeta): string {
    if (field.encrypted) return "NVARCHAR(MAX)";
    return mssqlTypeFromField(field, !field.fkTargetField && this._isKeyed(field));
  }

  /** A member of a plain or unique index, or a field a foreign key references. */
  private _isKeyed(field: TDbFieldMeta): boolean {
    if (!this._table) return false;
    if (this._indexMembers().has(field.physicalName)) return true;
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
        if (index.type !== "plain" && index.type !== "unique") continue;
        for (const f of index.fields) names.add(f.name);
      }
      this._indexMembersMemo = { src, names };
    }
    return this._indexMembersMemo.names;
  }

  /**
   * - a `db.geoPoint`: WKT text in, `[lng, lat]` out (`geoPointFormatter`);
   * - a text column that holds other values too (a union of primitives, a
   *   `@db.mssql.type` text override): a number, bigint or boolean is written
   *   and compared as its text (`"3.14159265358979"`, `"true"`). The server's
   *   own conversion would keep 6 significant digits of a float, and a
   *   number next to text in one multi-row insert fails;
   * - nothing else: a `decimal` is read through a text cast, a `long` binds
   *   as text and converts exactly, a BIT reads as a boolean.
   */
  override formatValue(
    field: TDbFieldMeta,
  ): TValueFormatterPair | ((value: unknown) => unknown) | undefined {
    if (field.encrypted) return undefined;
    if (field.isGeoPoint) return geoPointFormatter;
    if (field.storage === "json" || field.designType === "string") return undefined;
    return isTextType(mssqlTypeFromField(field)) ? textValue : undefined;
  }

  /** Warns, once per driver and only with a logger, about session settings the adapter does not expect. */
  async prepareTypeMapper(): Promise<void> {
    await this._warnSessionSettings();
  }

  private async _warnSessionSettings(): Promise<void> {
    if (this.logger === NoopLogger || sessionChecked.has(this.driver)) return;
    sessionChecked.add(this.driver);
    let info: Awaited<ReturnType<TMssqlDriver["serverInfo"]>>;
    try {
      info = await this.driver.serverInfo();
    } catch {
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
    return buildWhere(filter, this._whereOpts);
  }

  async findOne(query: DbQuery): Promise<Record<string, unknown> | null> {
    const rows = await this.findMany({ ...query, controls: { ...query.controls, $limit: 1 } });
    return rows[0] ?? null;
  }

  /** `$limit: 0` reads nothing (T-SQL refuses `FETCH NEXT 0 ROWS`). */
  async findMany(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    if (query.controls.$limit === 0) return [];
    const reads = decimalReads(this._decimalColumns, query.controls.$select);
    const { sql, params } = buildSelect(
      mssqlDialect,
      this.resolveTableName(),
      this._where(query.filter),
      query.controls,
      undefined,
      undefined,
      reads?.extra,
    );
    this._log(sql, params);
    return restoreDecimals(await this._mapped(() => this._exec().all(sql, params)), reads);
  }

  /** `$skip` / `$limit` per partition in one statement: a `ROW_NUMBER()` window over `partitionBy`. */
  override async findManyPerPartition(
    query: DbQuery,
    partitionBy: readonly string[],
  ): Promise<Array<Record<string, unknown>>> {
    if (query.controls.$limit === 0) return [];
    const reads = decimalReads(this._decimalColumns, query.controls.$select);
    const { sql, params } = buildPartitionedSelect(
      mssqlDialect,
      this.resolveTableName(),
      this._where(query.filter),
      query.controls,
      partitionBy,
      reads?.extra,
    );
    this._log(sql, params);
    const rows = await this._mapped(() => this._exec().all(sql, params));
    return restoreDecimals(stripPartitionRowNumber(rows), reads);
  }

  async count(query: DbQuery): Promise<number> {
    const where = this._where(query.filter);
    const sql = `SELECT COUNT_BIG(*) AS "cnt" FROM ${quoteTableName(this.resolveTableName())} WHERE ${where.sql}`;
    this._log(sql, where.params);
    const row = await this._mapped(() => this._exec().get<{ cnt: unknown }>(sql, where.params));
    return Number(row?.cnt ?? 0);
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
    if (!this._insertTargetMemo) {
      const fills = new Map<string, string>();
      for (const field of this._table.fieldDescriptors) {
        const value = columnDefaultSql(field);
        if (value !== undefined) {
          fills.set(field.physicalName, `CAST(${value} AS ${this.typeMapper(field)})`);
        }
      }
      this._insertTargetMemo = {
        table: this.resolveTableName(),
        identity: this._identity?.column,
        keyColumns: this._pkCols,
        fill: (column) => fills.get(column) ?? "NULL",
      };
    }
    return this._insertTargetMemo;
  }

  // ── Updates, replaces, deletes ──────────────────────────────────────────

  /**
   * `data` without the IDENTITY column: SQL Server refuses to update one,
   * even to its own value, and a replace passes the row's id along (the row
   * is matched by its key, so nothing is lost).
   */
  private _withoutIdentity(data: Record<string, unknown>): Record<string, unknown> {
    const column = this._identity?.column;
    if (column === undefined || !(column in data)) return data;
    const { [column]: _, ...rest } = data;
    return rest;
  }

  /** The CTE bound of a bounded write. */
  private _bound(limit: TDbWriteLimit): TMssqlWriteBound {
    return {
      count: writeLimitCount(limit),
      orderBy: orderByList(mssqlDialect, limit.sort, limit.nulls),
    };
  }

  /** Runs an UPDATE; matched = modified (the server counts the rows it wrote). */
  private async _update(statement: TSqlFragment): Promise<TDbUpdateResult> {
    this._log(statement.sql, statement.params);
    const { affectedRows } = await this._mapped(() =>
      this._exec().run(statement.sql, statement.params),
    );
    return { matchedCount: affectedRows, modifiedCount: affectedRows };
  }

  private async _delete(statement: TSqlFragment): Promise<TDbDeleteResult> {
    this._log(statement.sql, statement.params);
    const { affectedRows } = await this._mapped(() =>
      this._exec().run(statement.sql, statement.params),
    );
    return { deletedCount: affectedRows };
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
    const update = (table: string, on: TSqlFragment) =>
      buildUpdate(mssqlDialect, table, set, on, undefined, ops, versionColumn, expectedVersion);
    return this._update(
      isExactKeyFilter(filter, this._pkCols)
        ? update(this.resolveTableName(), where)
        : boundedWrite(this._quotedTable(), where, { count: 1 }, update(BOUNDED_TARGET, ALL_ROWS)),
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
    const update = (table: string, on: TSqlFragment) =>
      buildUpdate(mssqlDialect, table, set, on, undefined, ops, versionColumn);
    return this._update(
      opts?.limit
        ? boundedWrite(
            this._quotedTable(),
            where,
            this._bound(opts.limit),
            update(BOUNDED_TARGET, ALL_ROWS),
          )
        : update(this.resolveTableName(), where),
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
    return this._delete(
      isExactKeyFilter(filter, this._pkCols)
        ? buildDelete(mssqlDialect, this.resolveTableName(), where)
        : boundedWrite(
            this._quotedTable(),
            where,
            { count: 1 },
            buildDelete(mssqlDialect, BOUNDED_TARGET, ALL_ROWS),
          ),
    );
  }

  async deleteMany(filter: FilterExpr, opts?: TDbDeleteManyOptions): Promise<TDbDeleteResult> {
    const where = this._where(filter);
    return this._delete(
      opts?.limit
        ? boundedWrite(
            this._quotedTable(),
            where,
            this._bound(opts.limit),
            buildDelete(mssqlDialect, BOUNDED_TARGET, ALL_ROWS),
          )
        : buildDelete(mssqlDialect, this.resolveTableName(), where),
    );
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
   * its primary key, defaults and foreign keys (`NO ACTION`); the indexes
   * come from {@link syncIndexes}.
   *
   * @throws for a view; for an increment field other than the primary key's
   *   one part (one IDENTITY per table); for a `@db.column.derived` field;
   *   for a foreign key to a unique field that may be empty
   */
  async ensureTable(opts?: TEnsureTableOptions): Promise<void> {
    const name = this._table.tableName;
    if (this._table.isView) {
      throw new Error(`"${name}": the SQL Server adapter does not support views`);
    }
    this._assertIncrements();
    this._warnForeignKeyCollations();
    const exec = this._exec();
    const schema = this._table.schema;
    if (schema) {
      const sql = createSchemaSql(schema);
      this._log(sql);
      await exec.exec(sql);
    }
    const sql = buildCreateTable(
      this._quotedTable(),
      this._table.fieldDescriptors,
      this._table.foreignKeys,
      {
        name,
        typeMapper: (field) => this.typeMapper(field),
        identity: this._identity,
        deferForeignKeysTo: opts?.deferForeignKeysTo,
      },
    );
    this._log(sql);
    await exec.exec(sql);
  }

  /** Only the primary key's one increment part is supported: it is the table's one IDENTITY. */
  private _assertIncrements(): void {
    for (const field of this._table.fieldDescriptors) {
      if (!field.ignored && isIncrement(field) && field.physicalName !== this._identity?.column) {
        throw new Error(
          `"${this._table.tableName}.${field.path}": SQL Server supports only the primary key's @db.default.increment (one IDENTITY per table)`,
        );
      }
    }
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
   * empty — except a derived member, which a filtered index cannot name.
   * A member that becomes required or optional rebuilds the index.
   */
  protected override async _syncIndexes(dryRun: boolean): Promise<TIndexChange[]> {
    const quoted = this._quotedTable();
    const derived = new Set(
      this._table.fieldDescriptors.filter((f) => f.derived).map((f) => f.physicalName),
    );
    const exec = this._exec();
    const run = async (sql: string): Promise<void> => {
      this._log(sql);
      await exec.exec(sql);
    };
    return this.syncIndexesWithDiff({
      dryRun,
      skipIndex: (index) => (index.type === "plain" || index.type === "unique" ? undefined : null),
      listExisting: async () =>
        groupIndexRows(
          await exec.all<{ name: string; col: string; filter: string | null }>(LIST_INDEXES_SQL, [
            quoted,
          ]),
        ),
      renderDesiredDefinition: (index) => indexFilterDefinition(index, derived),
      createIndex: (index, name) => run(createIndexSql(quoted, index, name, derived)),
      dropIndex: (name) => run(dropIndexSql(quoted, name)),
    });
  }
}

/** Whether `field` is `@db.default.increment`. */
function isIncrement(field: TDbFieldMeta): boolean {
  return field.defaultValue?.kind === "fn" && field.defaultValue.fn === "increment";
}

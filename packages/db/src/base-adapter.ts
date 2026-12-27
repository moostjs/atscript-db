import { AsyncLocalStorage } from "node:async_hooks";

import type { TExactKind } from "./shared/exact";
import type {
  TAtscriptAnnotatedType,
  TMetadataMap,
  TValidatorPlugin,
} from "@atscript/typescript/utils";

import {
  type AggregateFn,
  BUCKET_UNITS,
  type BucketUnit,
  type ComparisonOp,
  type FilterExpr,
} from "@uniqu/core";

import { DbError, invalidQuery, notSupported } from "./db-error";
import { DB_ERROR_MESSAGES } from "./db-error-messages";
import { BASE_AGGREGATE_FNS } from "./query/aggregate-fns";
import { compositeKey, slicePerGroup } from "./rel/relation-helpers";
import { fkColumns, fkKey } from "./schema/fk-diff";
import { createChangeRecorder, createFailureCollector } from "./shared/failure-collector";
import { geoIndexNotFoundMessage } from "./shared/index-messages";
import { getPath } from "./shared/object";

import type {
  DbQuery,
  TDbIndex,
  TSearchIndexInfo,
  TDbRelation,
  TDbForeignKey,
  TExistingColumn,
  TExistingTableOption,
  TColumnDiff,
  TJsonCopyTarget,
  TTableOptionDiff,
  TSyncColumnResult,
  TDbFieldMeta,
  TTableResolver,
  TDbDefaultFn,
  TMetadataOverrides,
  TValueFormatterPair,
  TDbObjectKind,
  TEnsureTableOptions,
  TSyncChanges,
  TPrimaryKeyChange,
  TSyncIndexesOptions,
  TIndexChange,
  TForeignKeyChange,
  TReferencingForeignKey,
  TDbIsolationLevel,
  TTransactionOptions,
} from "./types";
import type {
  TDbInsertResult,
  TDbInsertManyResult,
  TDbInsertIgnoreSlot,
  TDbInsertIgnoreOptions,
  TDbUpdateResult,
  TDbReplaceOptions,
  TDbUpdateOptions,
  TDbNativePatchItem,
  TDbEmptyValues,
  TDbDeleteManyOptions,
  TDbDeleteResult,
} from "./types";
import type { TDbVersion, TFieldOps } from "./ops";
import type { WithRelation } from "@uniqu/core";
import type { AtscriptDbReadable } from "./table/db-readable";
import type { DbSpace } from "./table/db-space";
import type { TableMetadata } from "./table/table-metadata";
import type { TGenericLogger } from "./logger";
import { NoopLogger } from "./logger";

// ── Constants ────────────────────────────────────────────────────────────────

const EMPTY_DEFAULT_FNS: ReadonlySet<TDbDefaultFn> = new Set();
const EMPTY_BUCKET_UNITS: ReadonlySet<BucketUnit> = new Set();
/**
 * Every calendar-bucket unit — what an adapter that renders them all returns
 * from `calendarBucketUnits()`. Includes `'hour'`.
 */
export const ALL_BUCKET_UNITS: ReadonlySet<BucketUnit> = new Set(BUCKET_UNITS);

/**
 * A managed-view feature an adapter may render (`viewCapabilities()`):
 * `compute` — computed columns (`@db.compute`); `firstJoin` — first-row joins.
 */
export type TViewCapability = "compute" | "firstJoin";

const NO_VIEW_CAPABILITIES: ReadonlySet<TViewCapability> = new Set();

/**
 * Every isolation level, weakest first — what an adapter that provides them
 * all returns from `isolationLevels()`.
 */
export const ALL_ISOLATION_LEVELS: ReadonlySet<TDbIsolationLevel> = new Set<TDbIsolationLevel>([
  "read committed",
  "repeatable read",
  "serializable",
]);

const NO_ISOLATION_LEVELS: ReadonlySet<TDbIsolationLevel> = new Set();

/** Strength of each isolation level (higher = stricter). */
const ISOLATION_RANK: Record<TDbIsolationLevel, number> = {
  "read committed": 1,
  "repeatable read": 2,
  serializable: 3,
};

/** How a nested `withTransaction` checks the open transaction (`TTransactionOptions.join`). */
type TJoinMode = NonNullable<TTransactionOptions["join"]>;

const JOIN_MODES: ReadonlySet<string> = new Set<TJoinMode>(["atLeast", "same"]);

/**
 * Validates `opts.isolation` and `opts.join`: `undefined` when no level is requested.
 * @throws DbError `INVALID_QUERY` for an unknown level, an unknown `join`, or
 * `join` without `isolation` (it checks the level a nested call asks for).
 */
function requestedIsolation(opts: TTransactionOptions | undefined): TDbIsolationLevel | undefined {
  const level = opts?.isolation;
  const join = opts?.join;
  if (join !== undefined) {
    if (!JOIN_MODES.has(join)) {
      throw invalidQuery("join", `Unknown join mode "${String(join)}" — use 'atLeast' or 'same'`);
    }
    if (level === undefined) throw invalidQuery("join", "`join` requires `isolation`");
  }
  if (level === undefined) return undefined;
  if (!ALL_ISOLATION_LEVELS.has(level)) {
    throw invalidQuery(
      "isolation",
      `Unknown isolation level "${String(level)}" — use 'read committed', 'repeatable read' or 'serializable'`,
    );
  }
  return level;
}

/** The error of a failed nested `join` check — see `TTransactionOptions.join`. */
function isolationMismatch(
  requested: TDbIsolationLevel,
  open: TDbIsolationLevel | undefined,
  join: TJoinMode,
  message: string,
): DbError {
  return new DbError("INVALID_QUERY", [
    {
      path: "isolation",
      message,
      code: "ISOLATION_MISMATCH",
      params: { requested, open: open ?? null, join },
    },
  ]);
}

/** Every view capability — what the bundled adapters return from `viewCapabilities()`. */
export const ALL_VIEW_CAPABILITIES: ReadonlySet<TViewCapability> = new Set<TViewCapability>([
  "compute",
  "firstJoin",
]);

// ── Transaction context ─────────────────────────────────────────────────────

/**
 * One open transaction in the async chain (the state is branded
 * by its `owner` — see {@link BaseDbAdapter._transactionOwner}). An adapter
 * only ever reads a state whose owner is its own; a transaction opened by
 * another adapter family is "no transaction of mine", and a nested
 * `withTransaction` from that family opens its own transaction on top —
 * `parent` keeps the outer one reachable for the outer family's statements.
 */
interface TxContext {
  readonly owner: unknown;
  state: unknown;
  readonly parent: TxContext | undefined;
  /** The level the transaction was opened with (or the adapter's inherent one); `undefined` = engine default. */
  readonly isolation?: TDbIsolationLevel;
  /** The level the outermost call asked for (inherent levels do not count); `undefined` = none. */
  readonly requested?: TDbIsolationLevel;
  /**
   * Set once the transaction is over. Work its callback started without
   * awaiting it keeps this context in its async chain; the context is no
   * transaction for it any more — its statements run on their own.
   */
  ended?: boolean;
}
const txStorage = new AsyncLocalStorage<TxContext>();

/** The innermost open transaction in the current async chain, of any owner. */
function openTxContext(): TxContext | undefined {
  let ctx = txStorage.getStore();
  while (ctx?.ended) ctx = ctx.parent;
  return ctx;
}

/** The innermost open transaction of `owner` in the current async chain. */
function findTxContext(owner: unknown): TxContext | undefined {
  for (let ctx = openTxContext(); ctx; ctx = ctx.parent) {
    if (ctx.owner === owner && !ctx.ended) {
      return ctx;
    }
  }
  return undefined;
}

/** Runs `fn` inside `ctx`, which ends when `fn` settles. */
async function runInTxContext<T>(ctx: TxContext, fn: () => Promise<T>): Promise<T> {
  try {
    return await txStorage.run(ctx, fn);
  } finally {
    ctx.ended = true;
  }
}

/**
 * What an adapter hands `BaseDbAdapter.syncIndexesWithDiff`: the three
 * DB-specific primitives plus how to compare and skip.
 */
export interface TIndexDiffOptions {
  /**
   * Existing indexes. When `columns` is provided (ordered column names),
   * plain/unique indexes whose definition no longer matches the model are
   * dropped and recreated — a name match alone is not enough (e.g. a
   * composite index that gained or lost a member keeps its name).
   */
  listExisting(): Promise<Array<{ name: string; columns?: string[]; definition?: string }>>;
  /** Creates `index` under `name` ({@link indexName}). */
  createIndex(index: TDbIndex, name: string): Promise<void>;
  dropIndex(name: string): Promise<void>;
  prefix?: string;
  /**
   * The physical name of an index. Default: its `key`, unique within the
   * table. An engine whose index names are unique per database or schema needs
   * the table in it (`tableIndexName`).
   */
  indexName?(index: TDbIndex): string;
  /**
   * Other names an index may exist under, the likeliest first — default: its
   * `key`. When {@link indexName} is missing, the first of them that exists is
   * the index: renamed with {@link renameIndex}, else rebuilt — created under
   * the new name first, the old one dropped after.
   */
  formerIndexNames?(index: TDbIndex): string[];
  /**
   * Renames an index in place. Needed where a dependent object (a foreign key
   * on a unique index) keeps an index from being dropped.
   */
  renameIndex?(from: string, to: string): Promise<void>;
  /**
   * Renders one desired key part for the drift comparison, so adapters whose
   * `listExisting` reports more than a bare column name (e.g. MySQL's
   * `col(255)` key-length prefix) can render the model side identically.
   * Default: the column name.
   */
  renderDesiredColumn?(index: TDbIndex, field: TDbIndex["fields"][number]): string;
  /**
   * The part of an index's definition the column list does not show, as the
   * adapter renders it for {@link listExisting}'s `definition` (e.g. the
   * text search configuration of a PostgreSQL fulltext index). When both
   * sides are defined and differ, the index is dropped and recreated.
   * `undefined` — not compared.
   */
  renderDesiredDefinition?(index: TDbIndex): string | undefined;
  /**
   * An index this diff does not build: a string — the warning to log (e.g. a
   * geo index without PostGIS); `null` — skipped silently (e.g. an index type
   * the adapter maintains itself); `undefined` — built. A skipped index is not
   * desired — never reported as work to do, and a stale one is dropped.
   */
  skipIndex?(index: TDbIndex): string | null | undefined;
  /**
   * Skips (silently) every index of a type this returns `true` for.
   * @deprecated Use {@link TIndexDiffOptions.skipIndex} (return `null`).
   */
  shouldSkipType?(type: TDbIndex["type"]): boolean;
  /**
   * Index types the adapter does not support — warned about and skipped.
   * @deprecated Use {@link TIndexDiffOptions.skipIndex} (return the warning).
   */
  warnUnsupportedTypes?: { adapter: string; types: ReadonlyArray<TDbIndex["type"]> };
  /**
   * Prefixed indexes the adapter manages itself, outside the model's
   * `indexes` (e.g. PostgreSQL's pgvector HNSW indexes) — never dropped as
   * stale here.
   */
  isUnmanaged?(name: string): boolean;
  /**
   * Compute the changes only — no DDL (`planIndexes`).
   */
  dryRun?: boolean;
}

/** Same column names in the same order. */
function sameColumns(live: readonly string[], desired: readonly string[]): boolean {
  return live.length === desired.length && live.every((c, i) => c === desired[i]);
}

/** Skip verdict of the deprecated `shouldSkipType` / `warnUnsupportedTypes` options. */
function legacySkipReason(opts: TIndexDiffOptions, index: TDbIndex): string | null | undefined {
  const unsupported = opts.warnUnsupportedTypes;
  if (unsupported?.types.includes(index.type)) {
    return `[${unsupported.adapter}] ${index.type} index "${index.name}" declared but not supported by this adapter — skipped`;
  }
  return opts.shouldSkipType?.(index.type) ? null : undefined;
}

/**
 * What an adapter hands `BaseDbAdapter.syncForeignKeysWithDiff`: its
 * foreign-key constraint primitives.
 */
export interface TForeignKeyDiffOptions {
  /** The live table's foreign-key constraints: constraint name → local column names. */
  listExisting(): Promise<ReadonlyMap<string, string[]>>;
  dropConstraint(name: string): Promise<void>;
  addConstraint(fk: TDbForeignKey): Promise<void>;
  /** Compute the changes only — no DDL (`planForeignKeys`). */
  dryRun?: boolean;
}

/**
 * Abstract base class for database adapters.
 *
 * Adapter instances are 1:1 with readable instances (tables or views).
 * When an {@link AtscriptDbReadable} is created with an adapter, it calls
 * {@link registerReadable} to establish a bidirectional relationship:
 *
 * ```
 * AtscriptDbReadable ──delegates ops──▶ BaseDbAdapter
 *                    ◀──reads metadata── (via this._table)
 * ```
 *
 * Adapter authors can access all computed metadata through `this._table`:
 * - `this._table.tableName` — resolved table/collection/view name
 * - `this._table.flatMap` — the table's fields as dot-notation paths (a
 *   navigation field is listed, nothing below it)
 * - `this._table.indexes` — computed index definitions
 * - `this._table.primaryKeys` — primary key field names
 * - `this._table.columnMap` — logical → physical column mappings
 * - `this._table.defaults` — default value configurations
 * - `this._table.ignoredFields` — fields excluded from DB
 * - `this._table.uniqueProps` — single-field unique index properties
 * - `this._table.isView` — whether this is a view (vs a table)
 */
export abstract class BaseDbAdapter {
  // ── Table/view back-reference ─────────────────────────────────────────────

  /**
   * The readable this adapter serves. UNSET on an administrative adapter:
   * `DbSpace` creates one from the factory without a readable for the
   * name-taking schema-sync primitives (`dropTableByName`, `dropViewByName`,
   * `dropTablesByName`, `getReferencingForeignKeys`, `getObjectKind`,
   * `getExistingColumnsForTable`, `hasRows(tableName)`), so those must derive
   * everything — the schema included — from the driver/connection, never from
   * `this._table`.
   */
  protected _table!: AtscriptDbReadable<any, any, any, any, any, any, any>;

  /**
   * Resolves the inserted row's id from the written row `data` (physical
   * column names):
   *
   * - a single `@meta.id`: the user-supplied value, else `dbGeneratedId`
   *   (e.g. an auto-increment value, `_id`) — in its read form, like a part
   *   below;
   * - a composite primary key: the primary-key object keyed by
   *   LOGICAL field names (`{ left: 1, right: "a" }`). Each part comes from
   *   `data`, else from `generated` — server-assigned column values the adapter
   *   knows exactly (e.g. a `RETURNING` row), by physical column name — in its
   *   read form (the column's `fromStorage` formatter applied, so a part is the
   *   value `GET /one?…` takes). A part known from neither yields `undefined`:
   *   no id rather than a wrong one (`dbGeneratedId`, e.g. a rowid, never names
   *   a composite-key row);
   * - otherwise (no primary key, or one the adapter adds such as `_id`):
   *   `dbGeneratedId` — a bigint (a rowid a driver reads in bigint mode, e.g.
   *   SQLite on a table with a `long`) as its number.
   */
  protected _resolveInsertedId(
    data: Record<string, unknown>,
    dbGeneratedId: unknown,
    generated?: Record<string, unknown>,
  ): unknown {
    const metaIdPhysical = this._table.metaIdPhysical;
    if (metaIdPhysical)
      return this._readForm(metaIdPhysical, data[metaIdPhysical] ?? dbGeneratedId);
    const pkFields = this._table.primaryKeys;
    if (pkFields.length < 2) {
      return typeof dbGeneratedId === "bigint" ? Number(dbGeneratedId) : dbGeneratedId;
    }
    const id: Record<string, unknown> = {};
    for (const field of pkFields) {
      const column = this._table.physicalPath(field);
      const value = data[column] ?? generated?.[column];
      if (value === undefined || value === null) return undefined;
      id[field] = this._readForm(column, value);
    }
    return id;
  }

  /** `value` of `column` in its read form — the column's `fromStorage` formatter applied. */
  private _readForm(column: string, value: unknown): unknown {
    const fromStorage = this._table.getMetadata().fromStorageFormatters?.get(column);
    return fromStorage && value !== undefined && value !== null ? fromStorage(value) : value;
  }

  /** Logger instance — set via {@link registerReadable} from the readable's logger. */
  protected logger: TGenericLogger = NoopLogger;

  /** When true, adapter logs DB calls via `logger.debug`. Off by default. */
  protected _verbose = false;

  /**
   * Called by {@link AtscriptDbReadable} constructor. Gives the adapter access
   * to the readable's computed metadata for internal use in query rendering,
   * index sync, etc.
   */
  registerReadable(
    readable: AtscriptDbReadable<any, any, any, any, any, any, any>,
    logger?: TGenericLogger,
  ): void {
    this._table = readable;
    if (logger) {
      this.logger = logger;
    }
    if (readable.isView) this._guardViewCapabilities(readable);
  }

  /**
   * Makes `ensureTable()` of a managed view fail closed: it
   * throws before the adapter renders a computed column / first-row join its
   * {@link viewCapabilities} does not list — schema sync refuses such a view
   * up front, a direct `ensureTable()` call must not render it as a plain
   * (row-multiplying) join either. Wraps the subclass's own implementation, so
   * third-party adapters get the guard without code changes.
   */
  private _guardViewCapabilities(readable: AtscriptDbReadable<any, any, any, any, any, any, any>) {
    if (Object.prototype.hasOwnProperty.call(this, "ensureTable")) return;
    const view = readable as { viewCapabilityProblems?: () => string[] };
    if (typeof view.viewCapabilityProblems !== "function") return;
    const ensureTable = this.ensureTable.bind(this);
    this.ensureTable = (opts?: TEnsureTableOptions) => {
      const problems = view.viewCapabilityProblems!();
      if (problems.length > 0) {
        return Promise.reject(new Error(problems.join("; ")));
      }
      return ensureTable(opts);
    };
  }

  /**
   * Called by {@link DbSpace} right after its factory builds this adapter —
   * the administrative one included — before {@link registerReadable}. No-op
   * by default: override it to share state across a space's adapters when the
   * adapter has no driver to share it through (the memory adapter keeps one
   * store per space).
   */
  registerSpace(_space: DbSpace): void {}

  /**
   * Releases timers, caches or change streams the adapter holds. Called once
   * by {@link DbSpace.close}; the driver itself is closed by the space's
   * `onClose` hook, never here. No-op by default.
   */
  dispose?(): void | Promise<void>;

  /**
   * Enables or disables verbose (debug-level) logging for this adapter.
   * When disabled, no log strings are constructed — zero overhead.
   */
  setVerbose(enabled: boolean): void {
    this._verbose = enabled;
  }

  /**
   * Physical version column an UPDATE must bump, or `undefined` when it must
   * not: no `@db.column.version`, a version token the store moves itself
   * (`@db.column.version.token`), or a version-exempt patch
   * (`opts.keepVersion` — the core never combines it with
   * `expectedVersion`; a violation throws).
   */
  protected _versionColumnFor(
    opts?: TDbUpdateOptions,
    expectedVersion?: TDbVersion,
  ): string | undefined {
    if (this._table.versionToken) return undefined;
    if (!opts?.keepVersion) return this._table.versionColumnPhysical;
    if (expectedVersion !== undefined) {
      throw new Error("keepVersion cannot combine with expectedVersion");
    }
    return undefined;
  }

  /**
   * `@db.onUpdate.inc` columns (physical names) as a field-op
   * increment by one, or `undefined` when the table declares none. A replace
   * path renders it next to the replacement data (the core leaves these
   * columns out of the payload); the patch paths get the `$inc` from the core.
   */
  protected _onUpdateIncOps(): TFieldOps | undefined {
    const cols = this._table.onUpdateIncPhysical;
    if (cols.length === 0) return undefined;
    const inc: Record<string, number> = {};
    for (const col of cols) inc[col] = 1;
    return { inc };
  }

  /**
   * Whether `updateMany` / `deleteMany` render a row bound
   * ({@link TDbWriteLimit}) natively in one statement. When
   * `false` (the default) the core emulates a bounded write: it reads the
   * primary keys of the first `limit` matching rows in order, then writes the
   * rows matching the filter AND those keys.
   */
  supportsWriteLimit(): boolean {
    return false;
  }

  /**
   * Whether a native bounded write ({@link supportsWriteLimit}) picks and
   * writes its rows atomically — a row a concurrent transaction deletes or
   * moves out of the filter is passed over and the next match taken, so `0`
   * affected rows always means nothing matched (MySQL's
   * `UPDATE/DELETE … ORDER BY … LIMIT`). When `false` (the default) the core
   * probes for a remaining match after a bounded write that affected no rows
   * and retries it a few times.
   */
  writeLimitIsAtomic(): boolean {
    return false;
  }

  /**
   * Logs a debug message if verbose mode is enabled.
   * Adapters call this to log DB operations with zero overhead when disabled.
   */
  protected _log(...args: unknown[]): void {
    if (!this._verbose) {
      return;
    }
    this.logger.debug(...args);
  }

  // ── Transaction support ──────────────────────────────────────────────────

  /**
   * Runs `fn` inside a database transaction. Nested calls (from related tables
   * within the same async chain) reuse the existing transaction automatically
   * — "existing" meaning a transaction of the same {@link _transactionOwner};
   * inside another adapter family's transaction this opens its own.
   *
   * The generic layer handles nesting detection via `AsyncLocalStorage`.
   * Adapters override `_beginTransaction`, `_commitTransaction`, and
   * `_rollbackTransaction` to provide raw DB-specific transaction primitives.
   *
   * `opts.isolation` sets the isolation level of the
   * transaction this call opens — "at least this level". An adapter whose
   * {@link isolationLevels} lacks it throws `ISOLATION_NOT_SUPPORTED`. A
   * nested call joins the open transaction; it may request a level only when
   * that transaction passes `opts.join` (see {@link _checkJoin}), else it
   * throws `INVALID_QUERY` (the level of a running transaction cannot change).
   *
   * The transaction is over when `fn` settles: work `fn` started without
   * awaiting it runs its later statements outside of it.
   */
  async withTransaction<T>(fn: () => Promise<T>, opts?: TTransactionOptions): Promise<T> {
    const owner = this._transactionOwner();
    const isolation = this._checkIsolation(opts);
    if (findTxContext(owner)) {
      this._checkJoin(isolation, opts?.join);
      return fn();
    }

    const ctx: TxContext = {
      owner,
      state: undefined,
      parent: openTxContext(),
      isolation: this._inherentIsolation() ?? isolation,
      requested: isolation,
    };
    ctx.state = await this._beginTransaction(isolation ? { isolation } : undefined);
    try {
      // Over before COMMIT / ROLLBACK goes out: late work must not reach the
      // connection behind it.
      const result = await runInTxContext(ctx, fn);
      await this._commitTransaction(ctx.state);
      return result;
    } catch (error) {
      try {
        await this._rollbackTransaction(ctx.state);
      } catch {
        /* preserve original error */
      }
      throw error;
    }
  }

  /**
   * The isolation levels {@link withTransaction} can open a transaction at.
   * Default: none — a requested level throws
   * `ISOLATION_NOT_SUPPORTED`. Override and apply the level in
   * {@link _beginTransaction} (`opts.isolation`).
   */
  isolationLevels(): ReadonlySet<TDbIsolationLevel> {
    return NO_ISOLATION_LEVELS;
  }

  /**
   * The level every transaction of this adapter runs at regardless of the
   * request — SQLite's `BEGIN IMMEDIATE` is always
   * serializable. A nested `withTransaction` asking for any level then joins
   * without error under `join: 'atLeast'`; `join: 'same'` ignores it.
   * Default `undefined` (the engine default / what was asked).
   */
  protected _inherentIsolation(): TDbIsolationLevel | undefined {
    return undefined;
  }

  /**
   * Validates a `withTransaction` isolation request against
   * {@link isolationLevels} — the requested level, or `undefined`.
   * @throws DbError `INVALID_QUERY` (unknown level, unknown `join`, `join`
   * without `isolation`) / `ISOLATION_NOT_SUPPORTED`.
   */
  protected _checkIsolation(opts: TTransactionOptions | undefined): TDbIsolationLevel | undefined {
    const level = requestedIsolation(opts);
    if (level && !this.isolationLevels().has(level)) {
      throw this._isolationNotSupported(
        `${this.constructor.name} cannot run a transaction at isolation level '${level}'`,
      );
    }
    return level;
  }

  /** The `ISOLATION_NOT_SUPPORTED` error of a `withTransaction` isolation request. */
  protected _isolationNotSupported(message: string): DbError {
    return new DbError("ISOLATION_NOT_SUPPORTED", [{ path: "isolation", message }]);
  }

  /**
   * A nested `withTransaction` asked for `requested` while a transaction
   * opened at `open` runs: fine when `open` is at least as strict.
   * @throws DbError `INVALID_QUERY` otherwise (entry `ISOLATION_MISMATCH`,
   * `join: 'atLeast'`).
   */
  protected _assertJoinIsolation(
    open: TDbIsolationLevel | undefined,
    requested: TDbIsolationLevel,
  ): void {
    if (open && ISOLATION_RANK[open] >= ISOLATION_RANK[requested]) return;
    throw isolationMismatch(
      requested,
      open,
      "atLeast",
      `A nested withTransaction cannot request isolation '${requested}': the open transaction ` +
        `runs at ${open ? `'${open}'` : "the engine default"} — set the level on the outermost call`,
    );
  }

  /**
   * The `join` check (see `TTransactionOptions.join`) of a nested
   * `withTransaction` that asked for `requested`, against the innermost open
   * transaction of this adapter's owner. No level requested or
   * no open transaction: nothing to check. An adapter that overrides
   * `withTransaction` calls it before joining and passes the level to
   * {@link _runInTransactionContext}.
   * @throws DbError `INVALID_QUERY`, entry `ISOLATION_MISMATCH`.
   */
  protected _checkJoin(
    requested: TDbIsolationLevel | undefined,
    join: TJoinMode = "atLeast",
  ): void {
    if (!requested) return;
    const open = findTxContext(this._transactionOwner());
    if (!open) return;
    if (join === "atLeast") {
      this._assertJoinIsolation(open.isolation, requested);
      return;
    }
    if (open.requested === requested) return;
    throw isolationMismatch(
      requested,
      open.requested,
      "same",
      `A nested withTransaction with join 'same' requires isolation '${requested}': the open ` +
        `transaction was opened ${open.requested ? `at '${open.requested}'` : "without a level"} — ` +
        `set the level on the outermost call`,
    );
  }

  /**
   * Whether the readable layer may pass a row lock on `DbQuery.lock` to
   * `findOne` / `findMany`. Default `false` — a locking read
   * throws `LOCK_NOT_SUPPORTED`. An adapter whose transaction already
   * serialises writers may return `true` and ignore the lock.
   */
  supportsReadLocks(): boolean {
    return false;
  }

  /**
   * `true` inside a `withTransaction` scope of this adapter's owner — a real
   * transaction or a pass-through one (adapters without transaction
   * primitives, such as the in-memory one). Unlike {@link isInTransaction} a
   * pass-through scope counts. Used to require a scope for locking reads.
   */
  inTransactionScope(): boolean {
    return findTxContext(this._transactionOwner()) !== undefined;
  }

  /**
   * The object a transaction state is branded with. Every
   * adapter instance that returns the same owner shares one transaction —
   * override to return the driver / pool / client the adapter was constructed
   * with, so all tables of a space join it. The default (the adapter class)
   * suits adapters without a connection object (in-memory, mocks).
   */
  protected _transactionOwner(): unknown {
    return this.constructor;
  }

  /**
   * Returns the opaque transaction state of THIS adapter's owner from the
   * current async context — `undefined` when no transaction is open or only
   * another adapter family's transaction is (its state is never handed out).
   * Adapters use this to retrieve DB-specific state (e.g., MongoDB `ClientSession`).
   */
  protected _getTransactionState(): unknown {
    return findTxContext(this._transactionOwner())?.state;
  }

  /**
   * `true` when the current async context runs inside a REAL transaction of
   * this adapter (its owner) — one a throw rolls back.
   * `false` outside any transaction and inside a pass-through
   * `withTransaction` (adapters without transaction primitives such as the
   * in-memory one, a standalone MongoDB topology).
   */
  isInTransaction(): boolean {
    return this._getTransactionState() !== undefined;
  }

  /**
   * Runs `fn` inside the transaction ALS context with the given state.
   * Adapters that override `withTransaction` (e.g., to use MongoDB's
   * `session.withTransaction()` Convenient API) use this to set up the
   * shared context so that nested adapters see the same session.
   * If a context of the same owner already exists (nesting), it's reused.
   * The context ends when `fn` settles, like {@link withTransaction}'s.
   * `isolation` is the level the outermost call asked for —
   * what a nested call's `join: 'same'` check ({@link _checkJoin}) reads. For
   * the `'atLeast'` check the context records the level the transaction runs
   * at, `_inherentIsolation() ?? isolation` as `withTransaction` does: an
   * adapter with an inherent level that opens its context here satisfies a
   * nested `{ isolation }` request.
   */
  protected _runInTransactionContext<T>(
    state: unknown,
    fn: () => Promise<T>,
    isolation?: TDbIsolationLevel,
  ): Promise<T> {
    const owner = this._transactionOwner();
    if (findTxContext(owner)) {
      return fn();
    }
    return runInTxContext(
      {
        owner,
        state,
        parent: openTxContext(),
        isolation: this._inherentIsolation() ?? isolation,
        requested: isolation,
      },
      fn,
    );
  }

  /**
   * Starts a raw transaction. Returns opaque state stored in the async context.
   * Override in adapters that support transactions. `opts.isolation`
   * is set only to a level of {@link isolationLevels}.
   */
  protected async _beginTransaction(_opts?: TTransactionOptions): Promise<unknown> {
    return undefined;
  }

  /** Commits the raw transaction. Override in adapters that support transactions. */
  protected async _commitTransaction(_state: unknown): Promise<void> {}

  /** Rolls back the raw transaction. Override in adapters that support transactions. */
  protected async _rollbackTransaction(_state: unknown): Promise<void> {}

  // ── Validation hooks (overridable) ────────────────────────────────────────

  /**
   * Returns additional validator plugins for this adapter.
   * These are merged with the built-in Atscript validators.
   *
   * Example: MongoDB adapter returns ObjectId validation plugin.
   */
  getValidatorPlugins(): TValidatorPlugin[] {
    return [];
  }

  // ── ID preparation (overridable) ──────────────────────────────────────────

  /**
   * Transforms an ID value for the database.
   * Override to convert string → ObjectId, parse numeric IDs, etc.
   *
   * @param id - The raw ID value.
   * @param fieldType - The annotated type of the ID field.
   * @returns The transformed ID value.
   */
  prepareId(id: unknown, _fieldType: TAtscriptAnnotatedType): unknown {
    return id;
  }

  // ── Native patch support (overridable) ────────────────────────────────────

  /**
   * Whether this adapter supports native patch operations.
   * When `true`, {@link AtscriptDbTable} delegates patch payloads to
   * {@link nativePatch} instead of using the generic decomposition.
   */
  supportsNativePatch(): boolean {
    return false;
  }

  /**
   * Whether this adapter handles nested objects natively.
   * When `true`, the generic layer skips flattening and
   * passes nested objects as-is to the adapter.
   * MongoDB returns `true`; relational adapters return `false` (default).
   */
  supportsNestedObjects(): boolean {
    return false;
  }

  /**
   * Whether the DB engine carries static `@db.default "value"` defaults in
   * its DDL (`DEFAULT` clauses in `CREATE TABLE`).
   *
   * @deprecated No longer consulted: the table layer fills
   * static value defaults SDK-side on every adapter before validation, and the
   * SQL adapters emit their DDL `DEFAULT` clauses regardless of this flag.
   * Kept as a capability hint for tooling; nothing in the generic layer
   * branches on it.
   */
  supportsNativeValueDefaults(): boolean {
    return false;
  }

  /**
   * Function default names handled natively by this adapter's DB engine.
   * Fields with these defaults are omitted from INSERT when no value is provided,
   * letting the DB apply its own DEFAULT expression (e.g. CURRENT_TIMESTAMP, UUID()).
   *
   * Override in adapters whose DB engine supports function defaults.
   * The generic layer checks this in `_applyDefaults()` to decide whether
   * to generate the value client-side or leave it for the DB.
   *
   * `"store"` admits `@db.default.store` fields: the store
   * fills such a value when an insert leaves it out, and the SDK never does
   * (a table with one refuses every use unless the set lists `"store"`).
   * **Contract:** an insert returns a store-filled primary key in
   * `insertedId` / `insertedIds`, as for an auto-increment key — `returning`,
   * the write check and nested FROM / VIA children read it. A value the
   * caller sends is passed on: the store decides.
   */
  nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
    return EMPTY_DEFAULT_FNS;
  }

  /**
   * How this engine's introspection (`getExistingColumns`) reports the
   * model default `desired` (`serializeDefaultValue` form) of `field` when
   * it cannot report it exactly — e.g. MySQL reports a 4-byte character of a
   * literal default as `?` while the column stores it intact. Schema sync
   * treats a live default equal to this as unchanged. Optional — omit when
   * introspection reports defaults faithfully.
   */
  reportedDefault?(desired: string, field: TDbFieldMeta): string;

  /**
   * Whether the text column holds a value that is no JSON list or object. Schema sync asks it when
   * the field becomes one while its column stays the same (SQLite). Optional — without it, sync
   * refuses the change while the table has rows.
   */
  holdsPlainText?(column: string, tableName: string): Promise<boolean>;

  /**
   * Whether a text column without a collation of its own tells every two
   * texts apart. `false` when the database ignores case or accents by
   * default: an owner field (`@db.table.ownedBy`) must then declare an exact
   * collation, or two owners would be one.
   */
  readonly comparesTextExactly: boolean = true;

  /**
   * Whether the annotations of a text `field` give its column a collation
   * that tells every two texts apart; `undefined`: they say nothing, and
   * {@link comparesTextExactly} holds. An adapter with a collation or type
   * annotation of its own answers for it too — `false` for one it does not know.
   */
  declaresExactText(field: TAtscriptAnnotatedType): boolean | undefined {
    const collate = field.metadata.get("db.column.collate") as string | undefined;
    return collate === undefined ? undefined : collate === "binary";
  }

  /**
   * The collation this adapter gives the column of a `@db.column.collate` field, named as
   * `getExistingColumns` reports the live one (`TExistingColumn.collation`). Schema sync compares
   * the two. Optional — omit when the adapter's columns have no collation.
   */
  columnCollation?(field: TDbFieldMeta): string | undefined;

  /**
   * Calendar-bucket units (`{ $bucket, $field }` in an aggregate `$select`)
   * this adapter can group by, over IANA time zones. Empty (the default) =
   * calendar buckets unsupported: the core rejects them with
   * `BUCKET_NOT_SUPPORTED` before dispatch, and moost-db's `/meta` advertises
   * no bucketable field.
   *
   * A set rather than a boolean (like {@link nativeDefaultFns}) so a unit can
   * be adopted adapter by adapter. An adapter that returns a unit must group
   * by the bucket alias in `$groupBy` — see `controls.$select.buckets`
   * (`TResolvedBucket`: physical `field`, source `fd`) — and return the
   * `YYYY-MM-DD` label of the bucket's first local day, or for `'hour'` the
   * local wall-clock hour `YYYY-MM-DDTHH:00` (null for a null or out-of-range
   * source, uniqu's `bucketLabel` semantics). An adapter returning
   * {@link ALL_BUCKET_UNITS} must render every unit, `'hour'` included.
   */
  calendarBucketUnits(): ReadonlySet<BucketUnit> {
    return EMPTY_BUCKET_UNITS;
  }

  /**
   * Aggregate functions (`{ $fn, $field }` in an aggregate `$select`) this
   * adapter renders. The default is `sum`, `count`, `avg`, `min` and `max`;
   * an adapter that also implements `countDistinct` (distinct non-null
   * values) returns `ALL_AGGREGATE_FNS`. The core rejects a known function
   * missing from this set with `AGG_FN_NOT_SUPPORTED` before dispatch, so
   * `aggregate()` only ever receives functions listed here; moost-db's
   * `/meta` advertises the set as `aggregateFns`.
   */
  aggregateFns(): ReadonlySet<AggregateFn> {
    return BASE_AGGREGATE_FNS;
  }

  /**
   * Whether this adapter renders arithmetic in an aggregate `$select`
   * (`{ $expr }`, `{ $fn, $expr }`) — IEEE double, NULL propagating, `/` by
   * zero NULL, the same semantics as `@db.compute`. Default `false`
   * (fail-closed): the core rejects such a query with `AGG_EXPR_NOT_SUPPORTED`
   * before dispatch. An adapter returning `true` also receives
   * `controls.$select.exprAggregates` / `.exprs` (see `UniquSelect`), and
   * `first` / `last` (`aggregateFns()`) with `.firstLast` and `.rowOrder`;
   * the shared `evaluateExpr` evaluates an expression tree in process.
   * moost-db advertises it as `/meta.aggregateExpressions`.
   */
  supportsAggregateExpressions(): boolean {
    return false;
  }

  /**
   * Whether this adapter renders a conditional aggregate — `$where` on an
   * aggregate `$select` entry (`{ $fn, $field, $where, $as }`, `{ $fn, $expr,
   * $where, $as }`): only the rows matching the condition are aggregated.
   * Default `false` (fail-closed): the core rejects such a query with
   * `AGG_WHERE_NOT_SUPPORTED` before dispatch. An adapter returning `true`
   * receives the condition translated like the query filter (physical names,
   * storage values; never a relational predicate or `$geoWithin`) on
   * `controls.$select.aggregates[i].$where` and `.exprAggregates[i].where`.
   * moost-db advertises it as `/meta.conditionalAggregates`.
   */
  supportsConditionalAggregates(): boolean {
    return false;
  }

  /**
   * Whether this adapter renders `countDistinct` over several fields
   * (`{ $fn: 'countDistinct', $field: ['a', 'b'] }`): the number of distinct
   * combinations, a row with any NULL field not counted (SQL's
   * `COUNT(DISTINCT a, b)`). Default `false` (fail-closed): the core rejects
   * it with `AGG_FIELD_LIST_NOT_SUPPORTED` before dispatch. An adapter
   * returning `true` meets a `string[]` `$field` (physical names) in
   * `controls.$select.aggregates`. moost-db advertises it as
   * `/meta.distinctFieldLists`.
   */
  supportsDistinctFieldLists(): boolean {
    return false;
  }

  /**
   * Whether `aggregate()` runs a text search (`controls.$search`) before it
   * groups. Default `true`: an adapter with a text index must do it. One whose
   * store searches and totals, but not in one query, returns `false`: the core
   * then rejects the combination with `AGG_SEARCH_NOT_SUPPORTED` before
   * dispatch, and moost-db sends `/meta.aggregateSearch: false`.
   */
  supportsAggregateSearch(): boolean {
    return true;
  }

  /**
   * Whether this adapter runs a two-level aggregate (`controls.$from`): an
   * aggregate over the rows of an inner grouped aggregate. Default `false`
   * (fail-closed): the core rejects it with `AGG_NESTED_NOT_SUPPORTED` before
   * dispatch. An adapter returning `true` receives `controls.$from` — the
   * inner level's controls, run over the query's filter (and `$search`) and
   * listing every inner column in its `$select` (each `$groupBy` key, then
   * the computed entries) — and root controls that read those columns: an
   * inner key by its physical name, a computed column by its alias. The
   * inner level has no `$sort` / `$skip` / `$limit` / `$count`; the root has
   * no `$with`. moost-db advertises it as `/meta.nestedAggregates`.
   */
  supportsNestedAggregates(): boolean {
    return false;
  }

  /**
   * Whether this adapter honours a requested NULL placement: `controls.$nulls`
   * (PHYSICAL `$sort` keys → `'first'` / `'last'`, or computed aliases on a
   * grouped read) and `TRowOrderKey.nulls` on the `first` / `last` row
   * order. NULL (and, on document stores, a missing value) goes before or
   * after every non-null value whatever the sort direction. The core only
   * forwards entries for keys that can be NULL; a key without an entry keeps
   * the adapter's native order (`$sort`) or "NULL is the smallest value"
   * (grouped / row order). Default `false` (fail-closed): the core refuses a
   * request naming a placement with `INVALID_QUERY` and drops
   * `@db.sort.nulls` defaults. moost-db advertises it as
   * `/meta.nullsPlacement`.
   */
  supportsNullsPlacement(): boolean {
    return false;
  }

  /**
   * How this database treats an empty value where databases differ
   * ({@link TDbEmptyValues}); `undefined`: as MongoDB and the memory adapter.
   * moost-db passes it on in `/meta` of a table that clients keep whole.
   */
  readonly emptyValues: TDbEmptyValues | undefined = undefined;

  /**
   * Members of its own that this adapter lets a table with an owner
   * (`@db.table.ownedBy`) pass on. Such a table refuses every member it does
   * not know, because it could read or write the rows of another owner. Name
   * only what reaches no rows: a flag, a name, a list of what is supported.
   */
  membersWithoutRows(): readonly string[] {
    return [];
  }

  /**
   * Revision of how this adapter renders a managed view (its SQL / pipeline)
   * from an unchanged view definition. Stored in each managed view's sync
   * snapshot when defined, so bumping it recreates every managed view of the
   * adapter once on the next sync — return a new value whenever a rendering
   * fix changes what an existing view returns. `undefined` (the default)
   * leaves the snapshot, and its hash, as before. External views ignore it.
   */
  viewRenderRevision(): string | undefined {
    return undefined;
  }

  /**
   * Re-runs the query of the bound `@db.view.materialized` view, so its
   * stored rows reflect its sources again (PostgreSQL: `REFRESH MATERIALIZED
   * VIEW`). `AtscriptDbView.refresh()` calls it for a materialized view only.
   * Optional — an adapter without native materialized views renders them as
   * plain, always-live views and leaves it out.
   */
  refreshView?(): Promise<void>;

  /**
   * The managed-view features this adapter renders: `compute` — computed
   * columns (`@db.compute`); `firstJoin` — first-row joins (the ordered 4th
   * argument of `@db.view.joins`). Schema sync refuses a view using a feature
   * not listed. The default is EMPTY (fail-closed): a third-party adapter
   * opts in once it renders them.
   */
  viewCapabilities(): ReadonlySet<TViewCapability> {
    return NO_VIEW_CAPABILITIES;
  }

  /**
   * Whether this adapter creates and reads managed views as objects of its
   * own store (a SQL `VIEW`, a MongoDB view). `false` for a backend without
   * them (the memory adapter): `DbSpace` then reads a managed view through
   * its entry table — projection views only (`AtscriptDbView.readThroughProblems`),
   * any other is refused when the view is first got and in sync pre-flight —
   * and schema sync creates nothing for it. External views are unaffected.
   * Default `true`.
   */
  supportsNativeViews(): boolean {
    return true;
  }

  /**
   * Whether reads of a managed view drop the LEFT joins the query does not
   * need (`AtscriptDbView.readPlan`) — reading through an inline, pruned
   * definition instead of the stored view. Only adapters that implement it
   * honour it; each sets its own default from its constructor options (the
   * bundled MySQL, SQLite and MongoDB adapters: on; PostgreSQL removes such
   * joins itself). Set it to `false` on one view's adapter
   * (`space.getAdapter(View)`) to read that view by name again.
   */
  viewJoinPruning = false;

  /**
   * Whether this adapter enforces foreign key constraints natively.
   * When `true`, the generic layer skips application-level cascade/setNull
   * on delete — the DB engine handles it (e.g. SQLite `ON DELETE CASCADE`).
   * When `false` (default), the generic layer implements cascade logic
   * by finding child records and deleting/nullifying them before the parent.
   */
  supportsNativeForeignKeys(): boolean {
    return false;
  }

  /**
   * Whether the database checks foreign keys itself — refuses a key naming no
   * row and the delete of a referenced row — when {@link supportsNativeForeignKeys}
   * is `false` because it leaves the `onDelete` actions to the generic layer
   * (e.g. SQL Server, which refuses many cascades). Default: the answer of
   * {@link supportsNativeForeignKeys}.
   *
   * When `true` without native foreign keys, the generic layer reads no
   * referenced row before a write (a missing one fails the write:
   * `FK_VIOLATION`), leaves `restrict` / `noAction` on delete to the database
   * (`CONFLICT`, `FK_RESTRICT`), and runs `cascade`, `setNull` and
   * `setDefault` before the delete, in its transaction; it does not run
   * `onUpdate` (the database refuses to change a key in use). It first counts
   * the direct children the database will refuse (`restrict`, `noAction` or
   * no action), so a delete they refuse changes nothing; a refusing row
   * further down is counted when the cascade reaches its table, after the
   * cascades before it — the delete's own transaction undoes those, a
   * caller's transaction that catches the refusal and commits keeps them.
   * Schema sync then needs `syncForeignKeys` or `recreateTable` for a changed
   * foreign key. The adapter maps the database's foreign-key errors to
   * `FK_VIOLATION`, as with native keys.
   */
  enforcesForeignKeyExistence(): boolean {
    return this.supportsNativeForeignKeys();
  }

  // ── Per-field capability (overridable) ────────────────────────────────────

  /**
   * Whether this adapter can apply equality/range filters on a given field.
   * Default: scalar columns yes, JSON-stored columns (arrays, `@db.json`
   * objects) no — most SQL engines cannot filter into a raw JSON value.
   *
   * Adapters that natively understand JSON storage (e.g. MongoDB filters arrays
   * with implicit `$in` and dot-paths into embedded documents) override to
   * return `true` for `storage === 'json'`.
   *
   * Used by `AsDbReadableController.buildMetaResponse()` to gate the
   * `filterable` flag exposed to UIs — the adapter's answer is a hard gate
   * even when the field carries `@db.column.filterable`.
   *
   * Vetoes value comparison only — a sole-`$exists` entry needs just a stored
   * column (`canFilterLeaf`). To accept only some operators on a field,
   * return them from {@link filterOps} instead; its list narrows every
   * predicate class, `$exists` included.
   */
  canFilterField(fd: TDbFieldMeta): boolean {
    if (fd.encrypted) {
      // Core-supplied veto (field-encryption spec §6): equality/range over
      // ciphertext is meaningless. Adapter overrides MUST respect this flag.
      return false;
    }
    return fd.storage !== "json";
  }

  /**
   * The filter operators this adapter executes on this field, when that is
   * fewer than its type takes; `undefined` (the default) for no restriction.
   * The list only narrows: what the field accepts is the type's rule
   * intersected with it. It applies to the core's own reads too, so a key,
   * foreign-key or join field must accept `$eq` and `$in` (checked when the
   * table is built). An empty list refuses every filter, `$exists` included.
   *
   * The core guard and moost-db's HTTP gate refuse an entry whose operators
   * are not all listed (`FIELD_NOT_PERMITTED`, HTTP 400); `/meta` serves the
   * accepted operators as `fields[P].filterOps`.
   */
  filterOps(_fd: TDbFieldMeta): readonly (ComparisonOp | "$geoWithin")[] | undefined {
    return undefined;
  }

  /**
   * Whether this adapter can sort by a given field.
   * Default: scalar columns yes; JSON-stored columns, `@db.json` objects and
   * arrays no. Mongo's array sort (min/max element) is a footgun for generic
   * UI sort headers, so the default stays conservative even for adapters that
   * technically support it — the veto keys on `designType` as well as
   * `storage` because nested-object adapters keep arrays / `@db.json` values
   * inline as `storage: 'column'`.
   */
  canSortField(fd: TDbFieldMeta): boolean {
    if (fd.encrypted || fd.isGeoPoint) {
      // Encrypted: ciphertext order is meaningless. Geo: distance sort goes
      // through geoSearch(), never $sort.
      return false;
    }
    if (fd.designType === "json" || fd.designType === "array") {
      return false;
    }
    return fd.storage !== "json";
  }

  // ── Relation loading (overridable) ────────────────────────────────────────

  /**
   * Whether this adapter handles `$with` relation loading natively.
   * When `true`, the table layer delegates to {@link loadRelations}
   * instead of using the generic batch-loading strategy.
   *
   * Adapters can use this to implement SQL JOINs, MongoDB `$lookup`,
   * or other DB-native relation loading optimizations.
   *
   * Default: `false` — the table layer uses application-level batch loading.
   */
  supportsNativeRelations(): boolean {
    return false;
  }

  /**
   * Whether this adapter reads `$with` relations inside the read — e.g. a
   * remote service that returns the related rows in the same response. Its
   * row reads (`findOne`, `findMany`, `findManyWithCount`, `search*`,
   * `vectorSearch*`, `geoSearch*`) receive `query.controls.$with` as
   * resolved entries (`TResolvedWith`) and return every row with each
   * requested relation under its navigation name (`null` / `[]` when there
   * is none; a missing one fails the read). The generic loader and
   * {@link loadRelations} are then never used for this adapter's tables.
   *
   * **Authorization contract.** An entry's `query.filter` and
   * `query.controls.$select` may carry server authorization (a controller's
   * `validateControls` conjoins row scopes into them; ARBAC restricts the
   * selected fields): apply every entry as given, at every depth, or refuse
   * the whole read (`NOT_SUPPORTED`). Never drop a control — the core
   * cannot check the related rows the adapter returns.
   *
   * A table on such an adapter refuses `@db.rel.via` relations, a
   * navigation named like a stored column, and {@link supportsNativeRelations}
   * true as well. Entries never carry `$skip` / `$limit`: the core refuses a
   * request that pages a relation (`NOT_SUPPORTED`). `$sort` is passed on.
   *
   * Default `false`.
   */
  supportsWithInRead(): boolean {
    return false;
  }

  /**
   * Whether this adapter's store issues the row version itself, so a table
   * may declare a **version token**: a string `@db.column.version` field
   * with `@db.column.version.token` (for example a store that hands out an
   * HTTP entity tag per row).
   *
   * **Contract.** The version moves on every successful write — the store's
   * guarantee, not the core's. The adapter:
   * - fills the column on insert and returns it with the row on every read;
   * - compares `expectedVersion` (a string, from `$cas`) by equality in
   *   `replaceOne`, `updateOne` and `nativePatch`, and reports a mismatch as
   *   `{ matchedCount: 0, modifiedCount: 0 }`;
   * - moves the token on every write, `updateMany` and `replaceMany`
   *   included. `data` never carries the column.
   *
   * The core never bumps nor defaults a token (`_versionColumnFor` returns
   * `undefined`), refuses a versioned touch and `touchMany` with
   * `NOT_SUPPORTED` (a touch increments a counter), and refuses
   * `@db.column.version.exempt` on the table. A write without `$cas` and a
   * delete are the adapter's business (for example `If-Match: *`). A write
   * returns no new token: it is read with the row.
   *
   * Default `false`: a table with a version token refuses every use.
   */
  supportsVersionTokens(): boolean {
    return false;
  }

  /**
   * Whether this adapter renders relational filter predicates
   * (`{ nav: { $some | $none: … } }`) in `mode` — `read` for find / count /
   * search / aggregate filters, `write` for mutation filters
   * (`updateMany`, `deleteMany`, …). Default `false`: the core rejects such
   * filters with `REL_FILTER_NOT_SUPPORTED` before they reach the adapter.
   *
   * An adapter returning `true` receives each predicate already resolved by
   * the core: the filter visitor's `relation(field, op, operand)` callback
   * gets a `ResolvedRelationFilter` operand (`kind`, physical
   * correlation `pairs`, `target` / `junction` tables with their adapters,
   * and the inner `filter` already translated to the target's physical
   * names, nested predicates resolved too). Keep `relation` on every
   * `walkFilter` visitor that may meet such a filter.
   */
  supportsRelationFilters(_mode: "read" | "write"): boolean {
    return false;
  }

  /**
   * Whether `other` serves a table of the SAME store as this adapter, so one
   * statement / pipeline can correlate both (a relational predicate renders
   * the related table inside this table's query). Default: same adapter class
   * and same {@link _transactionOwner} (the driver / pool / client the
   * adapter was built with). Override when the owner is shared across
   * separate databases (e.g. one Mongo client over several databases).
   */
  sharesStoreWith(other: BaseDbAdapter): boolean {
    return (
      other.constructor === this.constructor &&
      other._transactionOwner() === this._transactionOwner()
    );
  }

  /**
   * Loads relations onto result rows using adapter-native operations.
   * Only called when {@link supportsNativeRelations} returns `true`.
   *
   * The adapter receives the rows to enrich, the `$with` relation specs,
   * and the table's relation/FK metadata for resolution.
   *
   * @param rows - The result rows to enrich (mutable — add relation properties in place).
   * @param withRelations - The `$with` specs from the query.
   * @param relations - This table's relation metadata (from `@db.rel.to`/`@db.rel.from`).
   * @param foreignKeys - This table's FK metadata (from `@db.rel.FK`).
   * @param tableResolver - Optional callback to resolve annotated types to table metadata (needed for FROM/VIA relations).
   */
  // oxlint-disable-next-line max-params
  async loadRelations(
    _rows: Array<Record<string, unknown>>,
    _withRelations: WithRelation[],
    _relations: ReadonlyMap<string, TDbRelation>,
    _foreignKeys: ReadonlyMap<string, TDbForeignKey>,
    _tableResolver?: TTableResolver,
  ): Promise<void> {
    throw new Error("Native relation loading not supported by this adapter");
  }

  /**
   * Applies a patch payload using native database operations.
   * Only called when {@link supportsNativePatch} returns `true`.
   *
   * @param filter - Filter identifying the record to patch.
   * @param patch - The patch payload with array operations.
   * @param opts - `keepVersion`: skip the version bump (see {@link TDbUpdateOptions}).
   * @returns Update result.
   */
  // oxlint-disable-next-line max-params
  async nativePatch(
    _filter: FilterExpr,
    _patch: unknown,
    _ops?: TFieldOps,
    _expectedVersion?: TDbVersion,
    _opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    throw new Error("Native patch not supported by this adapter");
  }

  /**
   * Applies a patch payload to EVERY record matching `filter` with native
   * database operations. Called by `updateMany` when the
   * patch carries array operators (`$insert`, `$upsert`, `$update`,
   * `$remove`) and {@link supportsNativePatch} returns `true`; every record
   * must end as {@link nativePatch} would leave it. `patch` / `ops` have the
   * shape `nativePatch` receives. No CAS: bump the version of every record
   * written unless `opts.keepVersion`. Never receives `opts.limit` — a
   * bounded `updateMany` picks its rows first and calls this once per batch
   * with a filter holding their keys.
   *
   * Optional. Without it, `updateMany` reads the primary keys of the matched
   * rows (inside one transaction) and calls {@link nativePatch} once per row.
   *
   * @param filter - Filter identifying the records to patch (physical names).
   * @param patch - The patch payload with array operations.
   * @param opts - `keepVersion`: skip the version bump (see {@link TDbUpdateOptions}).
   * @returns Update result summed over the matched records.
   */
  nativePatchMany?(
    filter: FilterExpr,
    patch: unknown,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult>;

  /**
   * Applies several row patches together — for example in one round trip.
   * Called by `bulkUpdate` with the patches of its rows when it
   * needs no per-row match result (no nested relation data, no `check`) and
   * {@link supportsNativePatch} returns `true`; a row with nothing to write
   * and no `$cas` is counted instead, between two calls. Each item carries
   * what {@link nativePatch} receives for its row.
   *
   * Applies the items in input order, each as {@link nativePatch} would and
   * each CAS-checked on its own (a stale `expectedVersion` matches nothing),
   * so a later item sees what an earlier one wrote. Stops at the first error:
   * the items before it stay written unless the caller's transaction rolls
   * back.
   *
   * Optional. Without it, `bulkUpdate` calls {@link nativePatch} once per row.
   *
   * @param items - The row patches, in input order.
   * @returns Update result summed over all items.
   */
  nativePatchBatch?(items: readonly TDbNativePatchItem[]): Promise<TDbUpdateResult>;

  // ── Adapter-specific annotation processing (overridable) ──────────────────

  /**
   * Called before field flattening begins.
   * Use to extract table-level adapter-specific annotations.
   *
   * Example: MongoDB adapter extracts `@db.mongo.search.dynamic`.
   */
  onBeforeFlatten?(type: TAtscriptAnnotatedType): void;

  /**
   * Called for each field of the table during the build pipeline. The
   * flatten stops at unstored fields (navigation relations, `@db.ignore`,
   * `@db.compute.host`): the field is delivered, nothing below it is.
   *
   * Use to extract field-level adapter-specific annotations.
   * Example: MongoDB adapter extracts `@db.mongo.search.vector`, `@db.mongo.search.text`.
   */
  onFieldScanned?(
    field: string,
    type: TAtscriptAnnotatedType,
    metadata: TMetadataMap<AtscriptMetadata>,
  ): void;

  /**
   * Returns metadata overrides applied during the build pipeline.
   * Called after field scanning/classification, before field descriptors are built.
   *
   * Use this to adjust primary keys, inject synthetic fields, or register
   * unique constraints — instead of mutating metadata via back-references.
   *
   * @param meta - The table metadata (direct reference, not through readable getters).
   */
  getMetadataOverrides?(meta: TableMetadata): TMetadataOverrides | undefined;

  /**
   * Called after all fields are scanned.
   * Use to finalize adapter-specific computed state.
   * Access table metadata via `this._table`.
   */
  onAfterFlatten?(): void;

  /**
   * Returns an adapter-specific table name.
   * For example, MongoDB reads from `@db.mongo.collection`.
   * Return `undefined` to fall back to `@db.table` or the interface name.
   */
  getAdapterTableName?(type: TAtscriptAnnotatedType): string | undefined;

  /**
   * Returns the metadata tag used to mark top-level arrays during flattening.
   * Default: `'db.__topLevelArray'`
   *
   * Override to use adapter-specific tags (e.g., `'db.mongo.__topLevelArray'`).
   */
  getTopLevelArrayTag?(): string;

  // ── Table name resolution ──────────────────────────────────────────────────

  /**
   * Resolves the full table name, optionally including the schema prefix.
   * Override for databases that don't support schemas (e.g., SQLite).
   *
   * @param includeSchema - Whether to prepend `schema.` prefix (default: true).
   */
  resolveTableName(includeSchema = true): string {
    if (!this._table) {
      throw new Error(
        "Adapter has no registered readable: table-scoped operations need a table/view; on an administrative adapter use the name-taking primitives (dropTableByName, hasRows(tableName), …)",
      );
    }
    const schema = this._table.schema;
    const name = this._table.tableName;
    return includeSchema && schema ? `${schema}.${name}` : name;
  }

  // ── Index sync helper ──────────────────────────────────────────────────────

  /**
   * Template method for index synchronization.
   * Implements the diff algorithm (list → compare → create/drop).
   * Adapters provide the three DB-specific primitives.
   *
   * @example
   * ```typescript
   * protected override _syncIndexes(dryRun: boolean) {
   *   return this.syncIndexesWithDiff({
   *     dryRun,
   *     listExisting: async () => this.driver.all('PRAGMA index_list(...)'),
   *     createIndex: async (index) => this.driver.exec('CREATE INDEX ...'),
   *     dropIndex: async (name) => this.driver.exec('DROP INDEX ...'),
   *     skipIndex: (index) => (index.type === 'fulltext' ? null : undefined),
   *   })
   * }
   * ```
   */
  protected async syncIndexesWithDiff(opts: TIndexDiffOptions): Promise<TIndexChange[]> {
    const prefix = opts.prefix ?? "atscript__";
    const dryRun = opts.dryRun === true;

    // List existing indexes, filter to managed ones
    const existing = await opts.listExisting();
    const managed = existing.filter(
      (i) => i.name.startsWith(prefix) && !(opts.isUnmanaged?.(i.name) ?? false),
    );
    const existingNames = new Set(managed.map((i) => i.name));
    const existingColumns = new Map(
      managed.filter((i) => i.columns).map((i) => [i.name, i.columns!]),
    );
    const existingDefinitions = new Map(
      managed.filter((i) => i.definition !== undefined).map((i) => [i.name, i.definition!]),
    );

    const desiredNames = new Set<string>();

    // Per-index error isolation: a failing CREATE/DROP (e.g. CREATE UNIQUE
    // INDEX over duplicate rows) must not abort the remaining index
    // maintenance for this table.
    const { attempt, throwIfAny } = createFailureCollector("index sync");
    const { changes, apply } = createChangeRecorder<TIndexChange>(dryRun, attempt);
    const create = async (index: TDbIndex, name: string): Promise<void> => {
      try {
        await opts.createIndex(index, name);
      } catch (error) {
        const same = (other: string) =>
          other !== name && other.toLowerCase() === name.toLowerCase();
        const twin = [...desiredNames, ...existingNames].find(same);
        if (twin === undefined) throw error;
        throw new Error(
          `${(error as Error)?.message ?? String(error)} — "${twin}" differs from it only in case, which this database may treat as the same index name: rename one of the two`,
          { cause: error },
        );
      }
    };

    // Create missing indexes, rebuild definition-drifted ones
    for (const index of this._table.indexes.values()) {
      // A fulltext index of integer members only has no physical artifact
      // (they are matched by number) — never desired, a stale one drops.
      if (index.type === "fulltext" && !index.fields.some((f) => !f.integer)) {
        continue;
      }

      // An index the adapter does not build here (e.g. a geo index without
      // PostGIS) is never desired — warned once per real sync, not as work.
      // `null` (skip silently) is a verdict too — only `undefined` falls through
      let skipReason = opts.skipIndex?.(index);
      if (skipReason === undefined) skipReason = legacySkipReason(opts, index);
      if (skipReason !== undefined) {
        if (skipReason !== null && !dryRun) {
          this.logger.warn(skipReason);
        }
        continue;
      }

      const name = opts.indexName?.(index) ?? index.key;
      desiredNames.add(name);
      /** The name its live definition was listed under. */
      let listed = name;

      if (!existingNames.has(name)) {
        const former = (opts.formerIndexNames?.(index) ?? [index.key]).find(
          (n) => existingNames.has(n) && !desiredNames.has(n),
        );
        if (former === undefined) {
          await apply({ name, action: "add" }, `create index "${name}"`, () => create(index, name));
          continue;
        }
        desiredNames.add(former);
        if (!opts.renameIndex) {
          // The new one is in place before the old one goes (a unique index
          // never lapses), and a failed create keeps the old one.
          await apply({ name, action: "rebuild" }, `rebuild index "${name}"`, async () => {
            await create(index, name);
            await opts.dropIndex(former);
          });
          continue;
        }
        const done = changes.length;
        await apply({ name, action: "rename" }, `rename index "${former}" to "${name}"`, () =>
          opts.renameIndex!(former, name),
        );
        if (changes.length === done) continue; // failed: it keeps its name
        listed = former;
      }

      // Drift → drop and recreate: the part of the definition the column list
      // does not show, or the column list itself — only for
      // column-list index types; fulltext and other expression-backed indexes
      // don't introspect to plain columns
      const liveDefinition = existingDefinitions.get(listed);
      const desiredDefinition = opts.renderDesiredDefinition?.(index);
      const liveColumns = existingColumns.get(listed);
      const drifted =
        (liveDefinition !== undefined &&
          desiredDefinition !== undefined &&
          liveDefinition !== desiredDefinition) ||
        ((index.type === "plain" || index.type === "unique") &&
          liveColumns !== undefined &&
          !sameColumns(
            liveColumns,
            index.fields.map((f) => opts.renderDesiredColumn?.(index, f) ?? f.name),
          ));
      if (drifted) {
        await apply({ name, action: "rebuild" }, `rebuild index "${name}"`, async () => {
          await opts.dropIndex(name);
          await opts.createIndex(index, name);
        });
      }
    }

    // Drop stale indexes
    for (const name of existingNames) {
      if (!desiredNames.has(name)) {
        await apply({ name, action: "drop" }, `drop index "${name}"`, () => opts.dropIndex(name));
      }
    }

    throwIfAny();
    return changes;
  }

  /**
   * Template method for foreign-key constraint synchronization: drops the
   * live constraints the model does not declare and adds the declared ones
   * the live table lacks — matched by their sorted local columns
   * ({@link fkKey}). A failing statement throws. Returns the changes (made,
   * or with `dryRun` only computed).
   */
  protected async syncForeignKeysWithDiff(
    opts: TForeignKeyDiffOptions,
  ): Promise<TForeignKeyChange[]> {
    const { changes, apply } = createChangeRecorder<TForeignKeyChange>(opts.dryRun === true);
    const existing = await opts.listExisting();
    const desired = [...this._table.foreignKeys.values()];
    const desiredKeys = new Set(desired.map((fk) => fkKey(fkColumns(fk).fields)));

    for (const [name, columns] of existing) {
      if (!desiredKeys.has(fkKey(columns))) {
        await apply({ fields: columns, action: "drop" }, `drop foreign key "${name}"`, () =>
          opts.dropConstraint(name),
        );
      }
    }

    const existingKeys = new Set([...existing.values()].map((columns) => fkKey(columns)));
    for (const fk of desired) {
      const { fields } = fkColumns(fk);
      if (!existingKeys.has(fkKey(fields))) {
        await apply(
          { fields, targetTable: fk.targetTable, action: "add" },
          `add foreign key (${fields.join(", ")})`,
          () => opts.addConstraint(fk),
        );
      }
    }
    return changes;
  }

  // ── Search index metadata ─────────────────────────────────────────────────

  /**
   * Returns available search indexes for this adapter.
   * UI uses this to show index picker. Override in adapters that support search.
   *
   * A fulltext index may carry integer members ({@link TDbIndexField.integer}):
   * list them in `fields`, keep them out of the physical text
   * index, and OR one arm per range `searchTermIntegerRanges(text, member.prefix)`
   * gives (the exact number, or prefix ranges) into the search predicate. An
   * index of integer members only is still listed (it makes the table
   * natively searchable); a term that gives no integer arm then matches
   * nothing.
   */
  getSearchIndexes(): TSearchIndexInfo[] {
    return [];
  }

  private _physicalToLogical?: Map<string, string>;

  /**
   * The LOGICAL field paths an index reads (its `fields` carry physical
   * names) — what adapters report as {@link TSearchIndexInfo.fields}. A
   * derived column never shadows the regular field sharing its physical name.
   */
  protected _indexLogicalPaths(index: TDbIndex): string[] {
    let logical = this._physicalToLogical;
    if (!logical) {
      logical = new Map();
      for (const fd of this._table.fieldDescriptors) {
        if (fd.ignored || (fd.derived && logical.has(fd.physicalName))) continue;
        logical.set(fd.physicalName, fd.path);
      }
      this._physicalToLogical = logical;
    }
    return index.fields.map((field) => logical.get(field.name) ?? field.name);
  }

  /**
   * Whether this adapter can run TEXT search — `search()`, `searchWithCount()`
   * and the grouped `$search` path all gate on it. Vector capability is a
   * separate predicate, {@link isVectorSearchable}.
   *
   * Default: `true` when {@link getSearchIndexes} lists at least one non-vector
   * index. Vector entries are published there for the index picker, but a
   * vector index answers {@link vectorSearch} and nothing else, so counting one
   * here would claim a capability the adapter does not have. An entry without
   * `type` counts as text — adapters predating the field only listed text.
   */
  isSearchable(): boolean {
    return this.getSearchIndexes().some((index) => index.type !== "vector");
  }

  /**
   * Whether this adapter supports vector similarity search.
   * Override in adapters that support vector search.
   */
  isVectorSearchable(): boolean {
    return false;
  }

  // ── Search ──────────────────────────────────────────────────────────────

  /**
   * Full-text search. Override in adapters that support search. The text
   * match is OR'd with the index's integer arms — the exact number, or the
   * decimal-prefix ranges of a `@db.column.searchable 'prefix'` member (see
   * `searchTermIntegerRanges`) — and the rows they match rank first.
   *
   * @param text - Search text.
   * @param query - Filter, sort, limit, etc.
   * @param indexName - Optional search index to target.
   */
  async search(
    _text: string,
    _query: DbQuery,
    _indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    throw new Error("Search not supported by this adapter");
  }

  /**
   * Full-text search with count (for paginated search results).
   *
   * @param text - Search text.
   * @param query - Filter, sort, limit, etc.
   * @param indexName - Optional search index to target.
   */
  async searchWithCount(
    _text: string,
    _query: DbQuery,
    _indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    throw new Error("Search not supported by this adapter");
  }

  /**
   * Whether a text search on the index `indexName` (the name
   * {@link getSearchIndexes} lists it under) can return `$snippet` excerpts.
   * Default `false`: the core refuses `$snippet` with `NOT_SUPPORTED`.
   *
   * When true, `search()` and `searchWithCount()` receive
   * `query.controls.$snippet` (`TResolvedSnippet`) and set `$snippet` on each
   * returned row — computed for those rows only — to the engine's excerpt of
   * that field: its hits between `SNIPPET_HIT_START` / `SNIPPET_HIT_END`, and
   * `SNIPPET_CUT` at an end where it is cut from the text (`clipSnippet` cuts
   * a marked text to `size` words). The engine's own highlighter decides the
   * hits. A row without an excerpt gets none (`undefined` / `null`); the core
   * turns the excerpts into parts (`[]` when there is no hit).
   */
  supportsSearchSnippets(_indexName: string): boolean {
    return false;
  }

  // ── Vector Search ─────────────────────────────────────────────────────

  /**
   * Vector similarity search. Override in adapters that support vector search.
   * Rows come closest first; each row carries a `$score` field:
   * higher = closer, on the scale of the threshold — MongoDB Atlas
   * `vectorSearchScore` (`cosine` `(1 + cos) / 2`, `euclidean`
   * `1 / (1 + distance)`, `dotProduct` `(1 + dot) / 2`). Return a row only
   * when its `$score` reaches the threshold (`$threshold`, else
   * `@db.search.vector.threshold`), never a row without a stored vector, and
   * keep `$score` under any `$select`. Default (and
   * {@link vectorSearchWithCount}'s) throws a `NOT_SUPPORTED` `DbError`.
   *
   * @param vector - Pre-computed embedding vector.
   * @param query - Filter, sort, limit, etc.
   * @param indexName - Optional vector index to target (for multi-vector documents).
   */
  async vectorSearch(
    _vector: number[],
    _query: DbQuery,
    _indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    throw notSupported("Vector search not supported by this adapter");
  }

  /**
   * Vector similarity search with count (for paginated results). Rows carry
   * `$score` as in {@link vectorSearch}.
   *
   * @param vector - Pre-computed embedding vector.
   * @param query - Filter, sort, limit, etc.
   * @param indexName - Optional vector index to target (for multi-vector documents).
   */
  async vectorSearchWithCount(
    _vector: number[],
    _query: DbQuery,
    _indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    throw notSupported("Vector search not supported by this adapter");
  }

  // ── Geo Search ────────────────────────────────────────────────────────

  /**
   * Whether this adapter supports geospatial search (`geoSearch()` and the
   * `$geoWithin` filter operator). Override in adapters that do
   * (MongoDB, PostgreSQL with PostGIS, MySQL, SQLite).
   */
  isGeoSearchable(): boolean {
    return false;
  }

  /**
   * Resolves the targeted geo index (or the table's only one) and returns the
   * physical column it covers. Shared by SQL adapters; MongoDB resolves field
   * paths separately.
   *
   * @param indexName - Optional geo index name (multi-geo tables).
   */
  protected _resolveGeoColumn(indexName?: string): string {
    const geoIndexes = [...this._table.indexes.values()].filter((index) => index.type === "geo");
    const index = indexName
      ? geoIndexes.find((candidate) => candidate.name === indexName)
      : geoIndexes[0];
    const column = index?.fields[0]?.name;
    if (!column) {
      throw new DbError("GEO_INDEX_MISSING", [
        {
          path: indexName ?? "",
          message: geoIndexNotFoundMessage(this._table.tableName, indexName),
        },
      ]);
    }
    return column;
  }

  /**
   * Distance-ranked geospatial search. Results sorted by distance ascending;
   * each row carries a `$distance` field (meters from the query point).
   * `$maxDistance` / `$minDistance` (meters) ride in `query.controls`.
   *
   * @param point - `[lng, lat]` query point (GeoJSON coordinate order).
   * @param query - Filter, select, skip/limit, $maxDistance/$minDistance.
   * @param indexName - Optional geo index to target (multi-geo documents).
   */
  async geoSearch(
    _point: [number, number],
    _query: DbQuery,
    _indexName?: string,
  ): Promise<Array<Record<string, unknown>>> {
    throw new DbError("GEO_NOT_SUPPORTED", [
      { path: "", message: DB_ERROR_MESSAGES.GEO_NOT_SUPPORTED },
    ]);
  }

  /**
   * Distance-ranked geospatial search with count (for paginated results).
   *
   * @param point - `[lng, lat]` query point (GeoJSON coordinate order).
   * @param query - Filter, select, skip/limit, $maxDistance/$minDistance.
   * @param indexName - Optional geo index to target (multi-geo documents).
   */
  async geoSearchWithCount(
    _point: [number, number],
    _query: DbQuery,
    _indexName?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    throw new DbError("GEO_NOT_SUPPORTED", [
      { path: "", message: DB_ERROR_MESSAGES.GEO_NOT_SUPPORTED },
    ]);
  }

  // ── Optimized pagination ──────────────────────────────────────────────

  /**
   * Fetches records and total count in one call.
   * Default: two calls — parallel outside a transaction, one after another
   * inside one (a transaction is one connection). Adapters may override it
   * with a single query.
   */
  async findManyWithCount(
    query: DbQuery,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    const read = this.findMany(query);
    if (this.inTransactionScope()) await read;
    const [data, count] = await Promise.all([read, this.count(query)]);
    return { data, count };
  }

  /**
   * Reads like {@link findMany}, except that `$skip` / `$limit` apply to each
   * partition — the rows sharing the values of the `partitionBy` columns
   * (physical names) — instead of to the whole result. The generic `$with`
   * loader reads the related rows of many parent rows at once this way, so a
   * relation's `$skip` / `$limit` page each parent row's related rows.
   * `$sort` orders the rows within a partition; how partitions interleave is
   * unspecified.
   *
   * Default: one {@link findMany} without `$skip` / `$limit`, paged per
   * partition in memory. The SQL adapters override it with a `ROW_NUMBER()`
   * window, so only the kept rows are read.
   */
  async findManyPerPartition(
    query: DbQuery,
    partitionBy: readonly string[],
  ): Promise<Array<Record<string, unknown>>> {
    const { $skip, $limit, ...controls } = query.controls;
    const rows = await this.findMany({ ...query, controls });
    return slicePerGroup(rows, (row) => compositeKey(partitionBy, row, getPath), {
      skip: ($skip ?? undefined) as number | undefined,
      limit: ($limit ?? undefined) as number | undefined,
    });
  }

  /**
   * Executes an aggregate query (GROUP BY + aggregate functions).
   * Default throws a `NOT_SUPPORTED` `DbError` — override in adapters that
   * support aggregation.
   */
  async aggregate(_query: DbQuery): Promise<Array<Record<string, unknown>>> {
    throw notSupported("Aggregation not supported by this adapter");
  }

  // ── Abstract CRUD — adapters must implement ───────────────────────────────
  // The adapter reads this._table.tableName and any other metadata it needs
  // internally. No table name parameter needed.

  abstract insertOne(data: Record<string, unknown>): Promise<TDbInsertResult>;
  abstract insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult>;

  /**
   * Conflict-ignoring batch insert (`insertMany(rows, { onConflict: 'ignore' })`).
   * Returns ONE SLOT PER INPUT ROW, in order: `{ insertedId }` for an inserted
   * row, `null` for a row skipped because it collided with a STORED row on the
   * primary key or a unique index. (The core already removed duplicates inside
   * the batch.) Only uniqueness collisions are skipped — NOT NULL, FK, check
   * and every other error must throw — and a skipped row must never abort the
   * surrounding transaction. Fail-closed by default: throws
   * `DbError("ON_CONFLICT_NOT_SUPPORTED")`; also override
   * {@link supportsInsertIgnore}. `opts` tells whether the
   * call joins a caller's transaction and whether to lock the stored rows the
   * batch collides with — see {@link TDbInsertIgnoreOptions}; an adapter
   * without row locks ignores it.
   */
  insertManyIgnore(
    _data: Array<Record<string, unknown>>,
    _opts?: TDbInsertIgnoreOptions,
  ): Promise<TDbInsertIgnoreSlot[]> {
    return Promise.reject(
      new DbError("ON_CONFLICT_NOT_SUPPORTED", [
        {
          path: "",
          message: `The ${this.constructor.name} adapter does not support onConflict "ignore"`,
        },
      ]),
    );
  }

  /** Whether {@link insertManyIgnore} is implemented (drives `crud.insert: ["onConflict"]` in `/meta`). */
  supportsInsertIgnore(): boolean {
    return false;
  }
  /**
   * `expectedVersion` — a string on a version-token table ({@link supportsVersionTokens}).
   * `opts.keep` — columns that keep their stored value, see {@link supportsReplaceKeep}.
   */
  abstract replaceOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    expectedVersion?: TDbVersion,
    opts?: TDbReplaceOptions,
  ): Promise<TDbUpdateResult>;

  /**
   * Whether {@link replaceOne} honours {@link TDbReplaceOptions.keep}. Default
   * `false`: a replace with the `keep` write option is refused
   * (`NOT_SUPPORTED`) rather than resetting the fields it names.
   */
  supportsReplaceKeep(): boolean {
    return false;
  }

  /**
   * `opts.keepVersion` — skip the version bump (and never combine with
   * `expectedVersion`); see {@link TDbUpdateOptions}. `expectedVersion` is a
   * string on a version-token table ({@link supportsVersionTokens}).
   */
  // oxlint-disable-next-line max-params
  abstract updateOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    expectedVersion?: TDbVersion,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult>;
  abstract deleteOne(filter: FilterExpr): Promise<TDbDeleteResult>;
  abstract findOne(query: DbQuery): Promise<Record<string, unknown> | null>;
  abstract findMany(query: DbQuery): Promise<Array<Record<string, unknown>>>;
  abstract count(query: DbQuery): Promise<number>;

  // ── Batch operations ──────────────────────────────────────────────────────

  /** `opts.keepVersion` — skip the version bump; see {@link TDbUpdateOptions}. */
  abstract updateMany(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult>;
  abstract replaceMany(filter: FilterExpr, data: Record<string, unknown>): Promise<TDbUpdateResult>;
  /** `opts.limit` — bounded delete, sent only when {@link supportsWriteLimit}. */
  abstract deleteMany(filter: FilterExpr, opts?: TDbDeleteManyOptions): Promise<TDbDeleteResult>;

  // ── Schema ────────────────────────────────────────────────────────────────

  /**
   * Synchronizes indexes between the Atscript definitions and the database.
   * Uses `this._table.indexes` for the full index definitions. Returns the
   * changes it made — schema sync reports them on the run
   * entry; `void` reports none. Schema sync
   * passes `opts` when safe mode skipped work the indexes depend on (see
   * {@link TSyncIndexesOptions}); an adapter whose indexes do not depend on it
   * ignores them. Default: {@link _syncIndexes} without `dryRun`.
   */
  async syncIndexes(opts?: TSyncIndexesOptions): Promise<void | TIndexChange[]> {
    return this._syncIndexes(false, opts);
  }

  /**
   * The index changes {@link syncIndexes} would make now — no DDL. Schema
   * sync's plan reports them (`entry.indexChanges`) and marks the entry
   * `alter`; a run reports what `syncIndexes` returns.
   */
  async planIndexes(opts?: TSyncIndexesOptions): Promise<TIndexChange[]> {
    return this._syncIndexes(true, opts);
  }

  /**
   * The one index pass behind {@link syncIndexes} (`dryRun: false`) and
   * {@link planIndexes} (`dryRun: true` — compute the changes, no DDL).
   * Adapters implement this (usually over {@link syncIndexesWithDiff}). An
   * adapter that overrides `syncIndexes` instead plans no index work.
   */
  protected async _syncIndexes(
    dryRun: boolean,
    _opts?: TSyncIndexesOptions,
  ): Promise<TIndexChange[]> {
    if (dryRun) {
      return [];
    }
    throw new Error(`${this.constructor.name} implements neither syncIndexes nor _syncIndexes`);
  }

  /**
   * Ensures the table exists in the database, creating it if needed.
   * Uses `this._table.tableName`, `this._table.schema`, etc.
   *
   * @param opts - Optional. Relational adapters that emit
   *   inline FOREIGN KEY constraints must omit those whose target is in
   *   `opts.deferForeignKeysTo` — schema sync adds them afterwards through
   *   {@link syncForeignKeys} so a foreign-key cycle can be created in any
   *   order. Adapters without inline constraints ignore the parameter.
   */
  abstract ensureTable(opts?: TEnsureTableOptions): Promise<void>;

  /**
   * Post-sync hook called after all table operations (columns, indexes, FKs)
   * are complete. Adapters can use this for finalization work such as
   * resetting auto-increment sequences to match existing data.
   * Optional — most adapters don't need this.
   */
  afterSyncTable?(): Promise<void>;

  /**
   * Synchronizes foreign key constraints between Atscript definitions and
   * the live table — adds the missing ones, drops the ones the model does
   * not declare (matched by their local columns). Returns what it changed;
   * schema sync reports it on the run entry. Optional —
   * only relational adapters implement it (usually over
   * {@link syncForeignKeysWithDiff}); without it, schema sync recreates the
   * table to change its foreign keys (when the adapter can).
   */
  syncForeignKeys?(): Promise<void | TForeignKeyChange[]>;

  /**
   * The changes {@link syncForeignKeys} would make now — no DDL. Schema
   * sync's plan reports them with the snapshot-based FK diff.
   */
  planForeignKeys?(): Promise<TForeignKeyChange[]>;

  /**
   * Drops FK constraints identified by their canonical local column key.
   * Called by the sync executor before column operations to remove stale FKs
   * that would otherwise block ALTER COLUMN.
   *
   * @param fkFieldKeys - Canonical FK keys (sorted local field names, comma-joined).
   */
  dropForeignKeys?(fkFieldKeys: string[]): Promise<void>;

  /**
   * The engine text-search settings a fulltext index is built with when
   * adapter options set them (SQLite `ftsTokenizers` and `ftsPrefix`,
   * PostgreSQL `textSearchConfigs`), else `undefined`. Part of the table
   * snapshot, so changing the option re-runs schema sync, which rebuilds the
   * index.
   */
  fulltextEngineConfig?(index: TDbIndex): string | undefined;

  /**
   * Returns the desired table options from Atscript annotations.
   * Called after onBeforeFlatten/onAfterFlatten, so adapter-specific state
   * (e.g., engine, charset, capped options) is populated.
   *
   * Values are stringified for consistent comparison.
   * Returns undefined if the adapter has no table-level options.
   */
  getDesiredTableOptions?(): TExistingTableOption[];

  /**
   * Returns the current table options from the live database.
   * Primary source for option diffing (DB-first strategy).
   *
   * Returns undefined if the adapter cannot introspect table options.
   * In that case, schema sync falls back to stored snapshot.
   *
   * @param tableName - Introspect this table instead of the adapter's own
   *   (schema sync passes the OLD name of a table that is about to be
   *   renamed, as for `getExistingColumnsForTable`). Defaults to the bound
   *   table.
   */
  getExistingTableOptions?(tableName?: string): Promise<TExistingTableOption[]>;

  /**
   * Applies non-destructive table option changes (e.g., MySQL ALTER TABLE ENGINE=X).
   * Called for each non-destructive change in the diff.
   * Destructive changes go through dropTable+ensureTable or recreateTable.
   */
  applyTableOptions?(changes: TTableOptionDiff["changed"]): Promise<void>;

  /**
   * Returns the set of option keys where a value change requires table recreation —
   * for an option whose direction of change decides, read it from `changed`.
   * Default: empty (all changes are non-destructive).
   */
  destructiveOptionKeys?(changed: TTableOptionDiff["changed"]): ReadonlySet<string>;

  /**
   * The changes among `changed` after which the database deletes rows by
   * itself, each with a sentence saying which (a shorter expiry: "rows older
   * than 30 days are deleted"). Schema sync warns with it in the plan and the
   * run, and safe mode leaves the change out. Independent of
   * {@link destructiveOptionKeys}: such a change is still made in place.
   * Default: none.
   */
  rowLosingOptions?(changed: TTableOptionDiff["changed"]): ReadonlyMap<string, string>;

  /**
   * Why the changes schema sync found cannot be made to this table, one text
   * each: `plan()` and `run()` report them as the table's errors and issue no
   * DDL for it. Called for every table, a new one without changes. Default: none.
   */
  syncRefusals?(changes: TSyncChanges): Promise<string[]>;

  /**
   * Whether the stored table is no longer what was synced: nothing, or
   * something else, stands under its name, or one of its options differs.
   * Schema sync asks on every run, and does not take the table for up to date
   * then although the stored schema hash matches. For a kind of table that the
   * database replaces by an ordinary one when a write comes before the table
   * is created. `safe`: a difference that safe mode leaves out does not count.
   * Default: not asked.
   */
  isTableDrifted?(safe: boolean): Promise<boolean>;

  /**
   * Checks whether the table/collection already exists in the database.
   * Used by schema sync to determine create vs in-sync status for
   * adapters that don't implement column introspection (e.g. MongoDB).
   */
  tableExists?(): Promise<boolean>;

  /**
   * Returns existing columns from the database via introspection.
   * Used by schema sync for column diffing.
   * Optional — schema-less adapters (MongoDB) skip this.
   */
  getExistingColumns?(): Promise<TExistingColumn[]>;

  /**
   * When true, the adapter can handle column type changes in-place
   * (e.g. MySQL's ALTER TABLE MODIFY COLUMN) without requiring table recreation.
   * The generic sync layer will delegate type changes to {@link syncColumns}
   * instead of requiring `@db.sync.method "recreate"` or `"drop"`.
   */
  supportsColumnModify?: boolean;

  /**
   * Applies column diff (ALTER TABLE ADD COLUMN, etc.).
   * The generic layer computes the diff; adapters execute DB-specific DDL.
   * Optional — only relational adapters implement this.
   */
  syncColumns?(diff: TColumnDiff): Promise<TSyncColumnResult>;

  /**
   * Recreates the table losslessly: create temp → copy data → drop old → rename.
   * Used by `@db.sync.method "recreate"` when structural changes can't be ALTER'd.
   * Optional — only relational adapters implement this.
   */
  recreateTable?(): Promise<void>;

  /**
   * Drops the table entirely.
   * Used by `@db.sync.method "drop"` for tables with ephemeral data.
   * Optional — only relational adapters implement this.
   */
  dropTable?(): Promise<void>;

  /**
   * Schema sync: copies the values of `source` — a text
   * column holding a whole value as JSON (the legacy layout of a `T | null`
   * object or a union field) — into the columns that
   * replace it, in rows where `source` is not NULL and every target is NULL.
   * A malformed JSON value or one that does not convert to a target's type
   * throws (the table's sync entry errors before anything is dropped).
   * Optional — relational adapters implement it.
   */
  copyFromJsonColumn?(source: string, targets: readonly TJsonCopyTarget[]): Promise<void>;

  /**
   * Schema sync: rewrites the values of the text column
   * `column` that are not JSON as JSON strings (`abc` → `"abc"`), before the
   * column becomes a JSON column — the legacy union layout stored a mixed
   * union's string member as plain text. Idempotent.
   * Optional — relational adapters implement it.
   */
  jsonifyTextColumn?(column: string): Promise<void>;

  /**
   * Drops one or more columns from the table.
   * Used by schema sync to remove stale columns no longer in the schema.
   * Optional — only relational adapters implement this.
   */
  dropColumns?(columns: string[]): Promise<void>;

  /**
   * Drops managed (`atscript__`-prefixed) indexes that reference any of the
   * given columns. Called by schema sync BEFORE {@link dropColumns} — engines
   * like SQLite refuse to drop a column while an index still references it,
   * and a composite index that survives by name must be rebuilt without the
   * removed column (recreated later by {@link syncIndexes}). MongoDB drops
   * them because a unique index would reject the `$unset` (`null` twice).
   * Optional — the SQL adapters and MongoDB implement this.
   */
  dropIndexesForColumns?(columns: string[]): Promise<void>;

  /**
   * Drops a table by name (without needing a registered readable).
   * Used by schema sync to remove tables no longer in the schema. A missing
   * table is not an error (`DROP TABLE IF EXISTS`). The default throws —
   * schema sync then reports the removed table as an `error` entry and keeps
   * it tracked.
   * `schema` — the table's `@db.schema` (passed when it
   * declared one); an adapter without schemas ignores it.
   */
  async dropTableByName(tableName: string, _schema?: string): Promise<void> {
    throw new Error(
      `Cannot drop table "${tableName}": dropTableByName is not supported by this adapter`,
    );
  }

  /**
   * Drops a view by name (without needing a registered readable).
   * Used by schema sync to remove views no longer in the schema, and to drop
   * a managed view before recreating it. A missing view is not an error. The
   * default throws, like {@link dropTableByName}'s.
   * `schema` — the view's `@db.schema` (passed when it declares
   * one); an adapter without schemas ignores it.
   */
  async dropViewByName(viewName: string, _schema?: string): Promise<void> {
    throw new Error(
      `Cannot drop view "${viewName}": dropViewByName is not supported by this adapter`,
    );
  }

  /**
   * Drops several tables that reference each other (a foreign-key cycle) as
   * one operation. Schema sync only calls this for cycles whose members are
   * ALL being removed. Default: {@link dropTableByName} in the given order —
   * enough for engines that tolerate it (SQLite with FK checks off, MySQL with
   * FOREIGN_KEY_CHECKS=0); PostgreSQL overrides it with one multi-table
   * `DROP TABLE a, b` statement. `schemas` — each table's `@db.schema`, by
   * index.
   */
  async dropTablesByName(
    tableNames: string[],
    schemas?: ReadonlyArray<string | undefined>,
  ): Promise<void> {
    for (const [i, name] of tableNames.entries()) {
      await this.dropTableByName(name, schemas?.[i]);
    }
  }

  /**
   * Whether the table has at least one row. Schema sync uses it in the
   * pre-flight phase to check a primary-key change on a populated table.
   * Override with an EXISTS/LIMIT 1 probe — this default is `count() > 0`,
   * a full scan on some engines, and it can only answer for the adapter's
   * OWN table: for another `tableName` (or on an administrative adapter
   * without a readable) it returns `undefined` ("cannot tell"), which schema
   * sync treats as a refusal.
   *
   * @param tableName - Check this table instead of the adapter's own (schema
   *   sync passes the OLD name of a table that is about to be renamed).
   * @returns `true`/`false`, or `undefined` when the adapter cannot tell.
   */
  async hasRows(tableName?: string): Promise<boolean | undefined> {
    if (tableName !== undefined && tableName !== this._table?.tableName) {
      return undefined;
    }
    return (await this.count({ filter: {}, controls: {} })) > 0;
  }

  /**
   * Live foreign keys that REFERENCE `tableName` (inbound edges), from any
   * table in the database — including tables whose models are no longer in
   * the sync inventory. Schema sync uses it to order drops (children before
   * parents), to refuse dropping a table that an unmanaged table still
   * references, and to refuse a primary-key change that a live FK depends on.
   * Optional — engines without physical foreign keys omit it. `schema` — the
   * table's `@db.schema` (passed for a removed table that
   * declared one), else the bound table's.
   */
  getReferencingForeignKeys?(tableName: string, schema?: string): Promise<TReferencingForeignKey[]>;

  /**
   * Kind of the physical object stored under `name`, or `undefined` when
   * nothing exists. Schema sync refuses a run when a physical table sits
   * where a managed view is declared (or a view where a table is declared)
   * instead of silently creating/skipping over it. `schema` — the object's
   * `@db.schema` (a view source or FK target outside the
   * inventory), else the bound table's.
   * Optional — adapters without the method skip the check.
   */
  getObjectKind?(name: string, schema?: string): Promise<TDbObjectKind | undefined>;

  /**
   * Rewrites the table's primary key from `change.from` to `change.to`.
   * Called on an empty table, or on a populated one whose
   * rows already satisfy the new key ({@link countKeyViolations} answered
   * `0`), after new columns were added and before stale columns are dropped,
   * so both column sets exist. Adapters without it fall back to
   * {@link recreateTable}.
   */
  rebuildPrimaryKey?(change: TPrimaryKeyChange): Promise<void>;

  /**
   * How many rows of the live table `columns` cannot hold as a primary key:
   * rows with a NULL (or missing value) in one of them, plus every row that
   * shares its values with another. Schema sync rebuilds the key of a
   * populated table only when this answers `0`, and refuses the run with the
   * count otherwise. Optional — without it a populated key change is refused.
   *
   * @param tableName - Check this table instead of the adapter's own (the OLD
   *   name of a table that is about to be renamed).
   */
  countKeyViolations?(columns: readonly string[], tableName?: string): Promise<number>;

  /**
   * Renames a table/collection from `oldName` to the adapter's current table name.
   * Used by schema sync when `@db.table.renamed` is present.
   * Optional — only relational adapters implement this.
   */
  renameTable?(oldName: string): Promise<void>;

  /**
   * Introspects columns for an arbitrary table name (not the adapter's own table).
   * Used by schema sync `plan()` to inspect a table under its old name before rename.
   * Optional — only relational adapters implement this.
   */
  getExistingColumnsForTable?(tableName: string): Promise<TExistingColumn[]>;

  /**
   * Maps a field's metadata to the adapter's native column type string.
   * Receives the full field descriptor (design type, annotations, PK status, etc.)
   * so adapters can produce context-aware types (e.g., `VARCHAR(255)` from maxLength).
   * Used by schema sync to detect column type changes.
   * Optional — adapters that don't implement this skip type change detection.
   */
  typeMapper?(field: TDbFieldMeta): string;

  /**
   * Resolves any runtime state {@link typeMapper} depends on (e.g. detecting
   * pgvector/VECTOR support). Schema sync calls this BEFORE hashing the
   * desired schema — a type mapping that changes between hash time and DDL
   * time would make the stored hash never match and re-sync on every run.
   */
  prepareTypeMapper?(): Promise<void>;

  /**
   * Returns a value formatter for a field, or undefined if no formatting is needed.
   * Called once per field during build. The returned formatter(s) are cached and
   * applied during write preparation, filter translation, and read reconstruction.
   *
   * Can return:
   * - A bare function: used as `toStorage` only (write + filter paths)
   * - A `TValueFormatterPair`: `toStorage` for writes/filters, `fromStorage` for reads
   *   (either may be omitted)
   * - `undefined`: no formatting needed
   *
   * This avoids per-value method dispatch — only fields that need formatting
   * get a formatter function, and the generic layer skips fields without one.
   *
   * Example: MySQL returns a pair for TIMESTAMP-mapped fields (epoch ms ↔ datetime string).
   */
  formatValue?(
    field: TDbFieldMeta,
  ): TValueFormatterPair | ((value: unknown) => unknown) | undefined;

  /**
   * A `$having` comparand of an exact-kind alias — a `sum` / `avg` / `min` /
   * `max` / `first` / `last` holding a `decimal` or a `long`
   * (`aliasKinds`), or an inner column holding one at the outer level of a
   * two-level aggregate — as the engine compares it with the aggregate's
   * value. `text` is the comparand as the kind's text (a number written out,
   * a long canonical); the result reaches the adapter's filter renderer in
   * its place. Implement it when the engine cannot compare a computed exact
   * value with text by value (SQLite: a number / BigInt; MongoDB: a
   * `Decimal128`; MySQL: an exact numeric literal). Without it the text is
   * used. Row filters on columns use {@link formatValue} instead.
   */
  exactComparand?(kind: TExactKind, text: string): unknown;
}

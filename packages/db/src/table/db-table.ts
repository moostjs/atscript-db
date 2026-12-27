import {
  type FlatOf,
  type PrimaryKeyOf,
  type OwnPropsOf,
  type NavPropsOf,
  type TAtscriptAnnotatedType,
  type TAtscriptTypeArray,
  type TAtscriptDataType,
  type TValidatorOptions,
  type Validator,
  ValidatorError,
  normalizeForType,
  typeHasNormalizers,
} from "@atscript/typescript/utils";

import { fkLookupTargetOf } from "./fk-lookup";
import type { FilterExpr } from "@uniqu/core";

import type { BaseDbAdapter } from "../base-adapter";
import {
  CasMismatchError,
  DbError,
  fieldNotWritableEntry,
  invalidQuery,
  notSupported,
  type TDbErrorEntry,
} from "../db-error";
import type { TGenericLogger } from "../logger";
import {
  getDbFieldOp,
  separateCas,
  separateFieldOps,
  type TDbVersion,
  type TFieldOps,
} from "../ops";
import { resolveArrayOps, getArrayOpsFields } from "../patch/array-ops-resolver";
import {
  assertNoVersionWrites,
  decomposePatch,
  writesInsideObjects,
} from "../patch/patch-decomposer";
import { opLimitsOf, type TOpLimits, withoutResult } from "../patch/op-limits";
import { isVersionExemptPatch } from "../patch/version-exempt";
import type { OwnerKeyOf, OwnerOf } from "../owner-types";
import { AtscriptDbReadable } from "./db-readable";
import { noOwner, ownerMismatch } from "./owner-guard";
import { isPlainOwner, ownershipOf, ownerValue } from "./ownership";
import { fkMissingEntries, normalizeWriteErrors, remapDeleteFkViolation } from "./error-utils";
import {
  type TNestedWriterHost,
  checkDepthOverflow,
  validateBatch,
  preValidateNestedFrom,
  batchInsertNestedTo,
  batchInsertNestedFrom,
  batchInsertNestedVia,
  planNestedInsertLinks,
  batchReplaceNestedTo,
  batchReplaceNestedFrom,
  batchReplaceNestedVia,
  planPatchNestedTo,
  applyPatchNestedTo,
  planNestedFromVia,
  batchPatchNestedFrom,
  batchPatchNestedVia,
  assertNestedWriteShapes,
  hasNavValue,
  preflightNestedLevels,
  preflightNestedWrite,
  sameStoredKey,
} from "../rel/nested-writer";
import { type DbValidationContext } from "../db-validator-plugin";
import { dbValidatorOptions, type ValidatorMode } from "../validator";
import { normalizeWritePayload } from "../shared/normalize-write";
import type { IntegrityStrategy } from "../strategies/integrity";
import { NativeIntegrity } from "../strategies/integrity";
import {
  ApplicationCascadeIntegrity,
  ApplicationIntegrity,
  pinByPrimaryKey,
} from "../strategies/application-integrity";
import type {
  DbInsert,
  DbPatch,
  DbRow,
  DbRowKey,
  VersionKeyOf,
  TCascadeResolver,
  TDbDeleteResult,
  TDbInsertManyResult,
  TDbInsertIgnoreResult,
  TDbInsertManyIgnoreResult,
  TDbDefaultFn,
  TDbDefaultValue,
  TDbInsertIgnoreOptions,
  TInsertOptions,
  TInsertOneOptions,
  TDbInsertResult,
  TDbRemoveGuardContext,
  TBulkWriteOptions,
  TDbReadLock,
  TDbNativePatchItem,
  TDbUpdateOptions,
  TDbUpdateResult,
  TDbWriteLimit,
  DbQuery,
  Uniquery,
  TDbWriteAction,
  TDbWriteCheck,
  TDbWriteGuardContext,
  TDeleteOptions,
  TFkLookupResolver,
  TNestedOwner,
  TIdResolveOptions,
  TTableResolver,
  TNestedPreflight,
  TWriteOptions,
  TTouchManyOptions,
  TWriteTableResolver,
  NullableOptional,
  TValidateRowsError,
  TDbForeignKey,
  TDbRelation,
  TFkLookupTarget,
  FilterFields,
} from "../types";
import {
  findRowsByKeys,
  insertedIdPart,
  pkTupleKey,
  sameKey,
  uniqueKeyTuple,
} from "../shared/keys";
import { navTargetType } from "../shared/nav-relation";
import { SERVER_WRITE } from "../shared/consts";
import { assertInsertOnly, type TInsertOnlyWrite } from "../shared/insert-only";
import { pathPresence, soleUnionMember, unionValueMembers } from "../shared/union-shape";
import {
  fieldValue,
  findAncestorInSet,
  getPath,
  isEmptyObject,
  isEmptyPlainObject,
  isPlainObject,
  mapItems,
} from "../shared/object";
import { dropPath } from "../shared/without-path";
import { isExistingTarget } from "../shared/via-entry";
import { writeOnlyPaths } from "../shared/write-only-paths";

import { guardFilter, guardPaths } from "../query/query-guards";
import { relGuardState } from "../query/relation-filter";

import { parseDefaultLiteral, resolveDesignType } from "./db-readable";

import { keptColumns, keptFieldsOf, planKeep } from "./replace-keep";
import type { TKeepPlan } from "./replace-keep";

export { resolveDesignType };

/** `row` without the keys that are dotted paths; `row` itself when it has none. */
function withoutDottedKeys(row: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(row);
  const flat = entries.filter(([key]) => !key.includes("."));
  return flat.length === entries.length ? row : Object.fromEntries(flat);
}

/** Returns true when `value` is a plain object carrying any `$`-prefixed key (an operator object). */
function _hasOperatorKeys(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  for (const key in value) {
    if (key.startsWith("$")) {
      return true;
    }
  }
  return false;
}

/**
 * Generic database table abstraction driven by Atscript `@db.*` annotations.
 *
 * Extends {@link AtscriptDbReadable} (read operations, field metadata, query
 * translation, relation loading) with write operations, validators, and
 * schema management.
 *
 * ```typescript
 * const adapter = new MongoAdapter(db)
 * const users = new AtscriptDbTable(UsersType, adapter)
 * await users.insertOne({ name: 'John', email: 'john@example.com' })
 * ```
 *
 * @typeParam T - The Atscript annotated type for this table.
 * @typeParam DataType - The inferred data shape from the annotated type.
 */

/**
 * Clones a write payload while dropping every own key whose value is
 * `=== undefined` (`undefined` ≡ absent; `null` stays an explicit NULL), so
 * that defaults, validation, encryption and decomposition never see an
 * `undefined` prop.
 *
 * Recurses into plain objects and into arrays at any depth (plain-object
 * elements are cloned, elements are never dropped or reordered) and never
 * into class instances (`Date`, `Uint8Array`/`Buffer`, `ObjectId`, …), which
 * are kept by reference. Arrays without plain-object elements anywhere below
 * them are kept by reference too. The caller's payload tree is never mutated.
 * @internal exported for the core spec only — not part of the package surface.
 */
export function _cloneWritePayload(source: object): Record<string, unknown> {
  if (typeof source !== "object" || source === null) {
    // Mirrors the former `{ ...p }` clone: a null / primitive payload becomes an
    // (empty) object the validator rejects with a proper ValidatorError.
    return { ...(source as unknown as object) };
  }
  const src = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const value = src[key];
    if (value === undefined) continue;
    out[key] = _cloneWriteValue(value);
  }
  return out;
}

function _cloneWriteValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    let cloned: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const el: unknown = value[i];
      if (isPlainObject(el) || Array.isArray(el)) {
        const c = _cloneWriteValue(el);
        if (c !== el) {
          cloned ??= value.slice();
          cloned[i] = c;
        }
      }
    }
    return cloned ?? value;
  }
  return isPlainObject(value) ? _cloneWritePayload(value) : value;
}

/**
 * The clone for a nested re-entry (`_depth > 0`) and for `preValidateItems`:
 * the root call already deep-pruned the whole tree, so only the row's own
 * keys are (re-)pruned — no recursion, no per-level re-cloning of subtrees.
 */
function _shallowPrunedClone(source: object): Record<string, unknown> {
  const src = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in src) {
    const value = src[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Write options with the internal fields the nested writer and the `*One` wrappers pass through. */
type TInternalWriteOptions<Row> = TWriteOptions<Row> & {
  _depth?: number;
  _action?: TDbWriteAction;
  /**
   * Nested FROM children: every row filter also pins `field` (the child's
   * foreign key to its parent) to the item's value, and an item flagged
   * `strict` that matches nothing is a concurrent re-parenting → `CONFLICT`.
   */
  _ownedBy?: TNestedOwner;
  /**
   * Nested TO / VIA target inserts: receives the rows as written (defaults
   * applied, after the TO phase), aligned with `insertedIds` — the source of a
   * referenced unique field the SDK filled in.
   */
  _insertedRows?: Array<Record<string, unknown>>;
};

/** The stored row a write item targets (`null` = none), pinned once per call. */
type TWriteTarget = Record<string, unknown> | null | undefined;

/** A foreign-key field every stored row must hold — see `AtscriptDbTable._requiredFks`. */
interface TRequiredFk {
  field: string;
  /** The TO relations a nested object of which fills the field. */
  navFields: readonly string[];
  /** Path of the object holding a field inside one. */
  parent?: string;
}

/** A TO relation as a write pins it — see `AtscriptDbTable._toRelations`. */
interface TToRelation {
  navField: string;
  relation: TDbRelation;
  /** The local foreign-key fields… */
  fks: readonly string[];
  /** …and the target field each references. */
  targets: readonly string[];
}

/** Same keys, same key values (across driver representations). */
function sameFilter(a: FilterExpr, b: FilterExpr): boolean {
  const aKeys = Object.keys(a);
  return (
    aKeys.length === Object.keys(b).length &&
    aKeys.every((key) =>
      sameKey((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

/**
 * {@link TDbWriteGuardContext} handed to a write guard: sparse per-index
 * caches of record filters and pre-image reads, allocated on first use.
 * The write reuses a read for its own target pin ({@link readFor}).
 */
class WriteGuardContext<Row> implements TDbWriteGuardContext<Row> {
  private _filters?: Array<FilterExpr | null | undefined>;
  private _reads?: Array<Promise<Row | null> | undefined>;

  constructor(
    readonly action: TDbWriteAction,
    readonly rows: Row[],
    readonly expectedVersions: ReadonlyArray<TDbVersion | undefined>,
    private readonly _table: AtscriptDbTable,
    private readonly _opts?: TIdResolveOptions,
    private readonly _kept?: (row: Record<string, unknown>) => readonly string[],
  ) {}

  keptFields(i: number): readonly string[] {
    return this._kept?.(this.rows[i] as Record<string, unknown>) ?? [];
  }

  filterFor(i: number): FilterExpr | null {
    const filters = (this._filters ??= []);
    let filter = filters[i];
    if (filter === undefined) {
      filter = this._table._recordFilterOrNull(this.rows[i], this._opts);
      filters[i] = filter;
    }
    return filter;
  }

  current(i: number): Promise<Row | null> {
    const reads = (this._reads ??= []);
    let read = reads[i];
    if (!read) {
      const filter = this.filterFor(i);
      read = filter
        ? (this._table.findOne({ filter, controls: {} } as never) as Promise<Row | null>)
        : Promise.resolve(null);
      reads[i] = read;
    }
    return read;
  }

  currentAll(): Promise<Array<Row | null>> {
    const reads = (this._reads ??= []);
    const pending: number[] = [];
    for (let i = 0; i < this.rows.length; i++) {
      if (reads[i]) continue;
      if (this.filterFor(i)) pending.push(i);
      else reads[i] = Promise.resolve(null);
    }
    if (pending.length > 0) {
      // Memoised synchronously, so a concurrent `current(i)` joins this read.
      const found = this._readMany(pending.map((i) => this.filterFor(i)!));
      pending.forEach((i, k) => {
        reads[i] = found.then((rows) => rows[k]!);
      });
    }
    return Promise.all(this.rows.map((_, i) => reads[i]!));
  }

  /**
   * One `findMany` for the `filters` (full rows, like `current(i)`), matched
   * back in memory; a filter the store matched differently (e.g. a
   * case-insensitive collation) is re-read on its own.
   */
  private async _readMany(filters: FilterExpr[]): Promise<Array<Row | null>> {
    const table = this._table;
    const rows = (await table.findMany({
      filter: filters.length === 1 ? filters[0] : { $or: filters },
      controls: {},
    } as never)) as Array<Record<string, unknown>>;
    const used = new Set<Record<string, unknown>>();
    const found = findRowsByKeys(rows, filters as Array<Record<string, unknown>>);
    const out = found.map((row) => {
      if (row) used.add(row);
      return (row ?? null) as Row | null;
    });
    if (used.size < rows.length) {
      for (let k = 0; k < filters.length; k++) {
        if (out[k] === null) {
          out[k] = (await table.findOne({
            filter: filters[k],
            controls: {},
          } as never)) as Row | null;
        }
      }
    }
    return out;
  }

  /** The pre-image `current(i)` read by exactly `filter`, if the guard asked for it. */
  readFor(i: number, filter: FilterExpr): Promise<Row | null> | undefined {
    const read = this._reads?.[i];
    const readBy = this._filters?.[i];
    return read && readBy && sameFilter(readBy, filter) ? read : undefined;
  }
}

/** {@link TDbRemoveGuardContext} handed to a delete guard (one memoised pre-image read). */
class RemoveGuardContext<Row> implements TDbRemoveGuardContext<Row> {
  private _pending?: Promise<Row | null>;

  constructor(
    readonly id: unknown,
    readonly filter: FilterExpr,
    private readonly _table: AtscriptDbTable,
  ) {}

  current(): Promise<Row | null> {
    this._pending ??= this._table.findOne({
      filter: this.filter,
      controls: {},
    } as never) as Promise<Row | null>;
    return this._pending;
  }
}

/** Number of `true` entries. */
function countTrue(flags: readonly boolean[]): number {
  let n = 0;
  for (const flag of flags) if (flag) n++;
  return n;
}

/**
 * A write item matched nothing although its row was relied upon — a replace
 * whose nested TO rows were already written, or a nested child re-parented
 * since the plan. The row changed meanwhile; thrown to roll back — without a
 * transaction, what came before it in the write stays.
 */
function concurrentChange(adapter: BaseDbAdapter): DbError {
  const outcome = adapter.isInTransaction()
    ? "nothing was written, retry"
    : "a part may have been written, read it again before a retry";
  return new DbError("CONFLICT", [
    { path: "", message: `The record changed during the write — ${outcome}` },
  ]);
}

/** Hand-off for a version-exempt patch — shared, never mutated. */
const KEEP_VERSION: TDbUpdateOptions = Object.freeze({ keepVersion: true });

/** The row lock of an array-operator read-modify-write (`_arrayOpsRead`) — shared, never mutated. */
const ARRAY_OPS_LOCK: TDbReadLock = Object.freeze({ mode: "update", wait: "block" });

/** A patch as the adapter's update methods take it: physical keys, field ops apart. */
interface TPhysicalPatch {
  update: Record<string, unknown>;
  ops: TFieldOps | undefined;
}

/**
 * The trailing `TDbUpdateOptions` rest-arg of an adapter update: `[]` when
 * there is nothing to pass, so the common call shape stays unchanged.
 */
function updateOptsArg(keepVersion: boolean, limit?: TDbWriteLimit): [TDbUpdateOptions] | [] {
  if (limit) return [keepVersion ? { keepVersion, limit } : { limit }];
  return keepVersion ? [KEEP_VERSION] : [];
}

/** Extra attempts of a bounded write that affected no rows while matches remain. */
const BOUNDED_WRITE_RETRIES = 3;

/**
 * A bounded write lost its picked rows to concurrent writers on every
 * attempt while rows still matched — retryable, like other row contention.
 */
function boundedWriteContention(): DbError {
  return new DbError("SERIALIZATION_FAILURE", [
    {
      path: "limit",
      message: `Bounded write: concurrent writers took the picked rows on ${BOUNDED_WRITE_RETRIES + 1} attempts while rows still matched — retry`,
    },
  ]);
}

/** How a bounded write reads, sums and zeroes its result type. */
interface TBoundedResult<R> {
  affected(result: R): number;
  add(a: R, b: R): R;
  none(): R;
}

const DELETE_RESULT: TBoundedResult<TDbDeleteResult> = {
  affected: (r) => r.deletedCount,
  add: (a, b) => ({ deletedCount: a.deletedCount + b.deletedCount }),
  none: () => ({ deletedCount: 0 }),
};

const UPDATE_RESULT: TBoundedResult<TDbUpdateResult> = {
  affected: (r) => r.matchedCount,
  add: (a, b) => ({
    matchedCount: a.matchedCount + b.matchedCount,
    modifiedCount: a.modifiedCount + b.modifiedCount,
  }),
  none: () => ({ matchedCount: 0, modifiedCount: 0 }),
};

/** The rows a bounded `updateMany` / `deleteMany` picks (see `_writeBound`). */
interface TWriteBound {
  /** Translated read of the picked rows' primary keys (filter, order, limit). */
  query: DbQuery;
  /** What a `supportsWriteLimit()` adapter receives. */
  writeLimit: TDbWriteLimit;
}

/** Upper bound of keys per `touchMany` statement, count and UPDATE alike (parameter-count safety). */
const TOUCH_MANY_CHUNK = 500;

/** Distinct FK key tuples per `validateRows` lookup query (well under every bind limit). */
const FK_LOOKUP_CHUNK = 500;

/** Looks up the rows foreign keys name, for an adapter whose database does it over the rows of all owners. */
const ownerLinks = new ApplicationIntegrity();

/** A key tuple's identity for the in-memory diff — scalar-text, so `1` and `"1"` agree like the engine compares them. */
function fkTupleKey(values: readonly unknown[]): string {
  return JSON.stringify(values.map((v) => (v instanceof Date ? v.getTime() : String(v))));
}

/**
 * The filter of `updateMany` / `replaceMany` / `deleteMany`:
 * the flat field paths with the nav keys taking relational predicates
 * (`$some` / `$none`), as in the read filter. Before, a nav key was typed as
 * the flat type's empty value, so a predicate failed to typecheck. A table
 * without nav props keeps the plain flat filter.
 */
export type MutationFilter<
  FlatType,
  NavType extends Record<string, unknown>,
> = string extends keyof NavType
  ? FilterExpr<FilterFields<FlatType>>
  : FilterExpr<FilterFields<Omit<FlatType, keyof NavType>>, NavType>;

/** The write mode a standard validator purpose validates in when called without a context. */
/** The validator purpose a write mode validates with (`validateRows`, the write paths). */
const MODE_PURPOSE = { insert: "insert", replace: "bulkReplace", patch: "bulkUpdate" } as const;

const PURPOSE_MODES: Readonly<Record<string, DbValidationContext["mode"]>> = {
  ...Object.fromEntries(Object.entries(MODE_PURPOSE).map(([mode, purpose]) => [purpose, mode])),
  patch: "patch",
};

export class AtscriptDbTable<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
  DataType = TAtscriptDataType<T>,
  FlatType = NullableOptional<FlatOf<T>>,
  A extends BaseDbAdapter = BaseDbAdapter,
  IdType = PrimaryKeyOf<T>,
  OwnProps = NullableOptional<OwnPropsOf<T>>,
  NavType extends Record<string, unknown> = NavPropsOf<T>,
> extends AtscriptDbReadable<T, DataType, FlatType, A, IdType, OwnProps, NavType> {
  // ── Cascade resolver ─────────────────────────────────────────────────────

  protected _cascadeResolver?: TCascadeResolver;
  protected _fkLookupResolver?: TFkLookupResolver;

  // ── Integrity strategy ──────────────────────────────────────────────────

  protected readonly _integrity: IntegrityStrategy;

  // ── Validators ────────────────────────────────────────────────────────────

  protected readonly validators = new Map<string, Validator<T, DataType>>();

  constructor(
    _type: T,
    adapter: A,
    logger?: TGenericLogger,
    _tableResolver?: TTableResolver,
    _writeTableResolver?: TWriteTableResolver,
  ) {
    super(_type, adapter, logger, _tableResolver);
    if (_writeTableResolver) {
      this._writeTableResolver = _writeTableResolver;
    }
    this._integrity = adapter.supportsNativeForeignKeys()
      ? new NativeIntegrity()
      : adapter.enforcesForeignKeyExistence()
        ? new ApplicationCascadeIntegrity()
        : new ApplicationIntegrity();
  }

  /**
   * Sets the cascade resolver for application-level cascade deletes.
   * Called by DbSpace after table creation.
   */
  setCascadeResolver(resolver: TCascadeResolver): void {
    this._cascadeResolver = resolver;
  }

  /**
   * Sets the FK lookup resolver for application-level FK validation.
   * Called by DbSpace after table creation.
   */
  setFkLookupResolver(resolver: TFkLookupResolver): void {
    this._fkLookupResolver = resolver;
  }

  /** {@link AtscriptDbReadable.of} */
  override of(
    owner: OwnerOf<T>,
  ): AtscriptDbTable<T, DataType, FlatType, A, IdType, OwnProps, NavType> {
    return super.of(owner) as this;
  }

  /** {@link AtscriptDbReadable.ofAll} */
  override ofAll(): AtscriptDbTable<T, DataType, FlatType, A, IdType, OwnProps, NavType> {
    return super.ofAll() as this;
  }

  /**
   * On a table bound to an owner (`of()`): refuses a row that names another
   * owner, and fills the owner into one that names none — not into a patch,
   * which never changes it ({@link _patchSetData}). Rows are changed in
   * place. The adapter's guard checks the stored form of each row again.
   * A nested parent over the owner's own foreign key is written before the
   * row, so one that is not the owner is refused here too; it is filled into a
   * parent that has an owner itself.
   * Through `ofAll()` a new row must name one that `of()` can take.
   */
  private _ownRows(rows: ReadonlyArray<Record<string, unknown>>, write: "row" | "patch"): void {
    const owned = this._owned;
    const at = (i: number, path: string) => (rows.length > 1 ? `[${i}].${path}` : path);
    if (!owned) {
      if (write === "patch") return;
      for (const field of this._ownership?.fields ?? []) {
        const i = rows.findIndex((row) => {
          const named = ownerValue(field, row[field.path]);
          return named !== undefined && !isPlainOwner(named);
        });
        if (i !== -1) throw noOwner(at(i, field.path));
      }
      return;
    }
    rows.forEach((row, i) => {
      for (const field of owned) {
        const { path, value } = field;
        if (row[path] === undefined) {
          if (write === "row") row[path] = value;
        } else if (ownerValue(field, row[path]) !== value) {
          throw ownerMismatch(at(i, path));
        }
        for (const { navField, relation, fks, targets } of this._toRelations()) {
          const parent = row[navField];
          const key = targets[fks.indexOf(path)];
          if (key === undefined || !isPlainObject(parent)) continue;
          if (parent[key] === undefined) {
            if (write === "patch") continue;
            // (one without an owner of its own would be a new owner)
            const owned = ownershipOf(relation.targetType())?.fields;
            if (owned?.some((f) => f.path === key && f.name === field.name)) {
              row[navField] = { ...parent, [key]: value };
              continue;
            }
          }
          if (ownerValue(field, parent[key]) !== value) {
            throw ownerMismatch(at(i, `${navField}.${key}`));
          }
        }
      }
    });
  }

  /** Takes the owner out of a change of many rows; through `ofAll()` it is refused there. */
  private _keepOwner(patch: Record<string, unknown>): void {
    for (const { path } of this._ownership?.fields ?? []) {
      if (patch[path] !== undefined && !this._owned) throw ownerMismatch(path);
      delete patch[path];
    }
  }

  // ── Write lifecycle (`@db.writable.*`) ──────────────────────────────────

  /** What a write does with a field it may not set — see `TDbSpaceOptions.unwritable`. */
  private _unwritable: "strip" | "reject" = "strip";

  /**
   * @internal Set by the owning `DbSpace` after table creation — the mode is
   * space-wide (`TDbSpaceOptions.unwritable`), never per table.
   */
  setUnwritable(mode: "strip" | "reject"): void {
    this._unwritable = mode;
  }

  /**
   * `@db.writable.create` / `.update`: the fields of `rows` a
   * `write` may not set — a create-only field in an update (patch or
   * replace), an update-only field in an insert — are dropped, or refused
   * with `FIELD_NOT_WRITABLE` (one entry per field, `[i].` before the path
   * of a batch) under `unwritable: "reject"` (`opts.mode` overrides the
   * space's: `"strip"` for a write guard's values). Runs before validation,
   * defaults and stamps ({@link _insertRows} for an insert). An insert's
   * `null` is no value: dropped, never refused; an insert's nested TO object
   * sets the foreign key it links by (dropped, or refused at the key).
   * `opts.keyed` (a patch or replace by row): the fields that pick the row
   * ({@link _rowFilters} with these options) are no write. Rows are changed
   * in place.
   */
  private _gateUnwritable(
    rows: ReadonlyArray<Record<string, unknown>>,
    write: "insert" | "update",
    opts: { keyed?: TWriteOptions<DataType>; mode?: "strip" | "reject" } = {},
  ): void {
    const insert = write === "insert";
    const fields = insert ? this._meta.updateOnly : this._meta.createOnly;
    if (fields.size === 0) return;
    const strip = (opts.mode ?? this._unwritable) === "strip";
    const links = insert ? this._toLinksBy(fields) : [];
    // By path: a key sent with the TO object linked by it is one entry
    const refused = new Map<string, TDbErrorEntry>();
    rows.forEach((row, i) => {
      const refuse = (field: string) => {
        const path = rows.length > 1 ? `[${i}].${field}` : field;
        if (!refused.has(path)) refused.set(path, fieldNotWritableEntry(path, field, write));
      };
      let picks: ReadonlySet<string> | undefined;
      for (const field of fields) {
        const value = row[field];
        if (value === undefined) continue;
        if (insert && value === null) {
          delete row[field];
          continue;
        }
        if (opts.keyed) {
          picks ??= new Set(Object.keys(this._rowFilterOrEmpty(row, opts.keyed)));
          if (picks.has(field)) continue;
        }
        if (strip) delete row[field];
        else refuse(field);
      }
      for (const { navField, fks } of links) {
        if (!isPlainObject(row[navField])) continue;
        if (strip) delete row[navField];
        else for (const fk of fks) if (fields.has(fk)) refuse(fk);
      }
    });
    if (refused.size > 0) throw new DbError("FIELD_NOT_WRITABLE", [...refused.values()]);
  }

  /**
   * The rows an insert of `payloads` validates and writes: each cloned
   * (`clone`), gated ({@link _gateUnwritable}) and given its defaults — the
   * one insert prep of every row an insert checks or writes, nested ones too.
   */
  private _insertRows(
    payloads: ReadonlyArray<object>,
    clone: (payload: object) => Record<string, unknown>,
    now = Date.now(),
  ): Array<Record<string, unknown>> {
    const rows = payloads.map((p) => clone(p));
    this._gateUnwritable(rows, "insert");
    this._ownRows(rows, "row");
    const makers = this._defaultMakers(now);
    for (const row of rows) this._applyDefaults(row, now, makers);
    return rows;
  }

  /**
   * The one rule of an insert-only table (`@db.mongo.timeseries`,
   * `@db.table.appendOnly`), first in every write: `INSERT_ONLY` for what the
   * `write` asks that such a table does not take, or for being inside a
   * transaction — a pass-through scope too, so every database refuses the
   * same calls.
   */
  private _assertInsertOnly(write?: TInsertOnlyWrite): void {
    const by = this._meta.insertOnlyBy;
    if (!by) return;
    if (write) assertInsertOnly(this.tableName, by, write);
    if (this.adapter.inTransactionScope()) assertInsertOnly(this.tableName, by, "transaction");
  }

  /** {@link _rowFilters} of one row — `{}` when the row names no key. */
  private _rowFilterOrEmpty(
    row: Record<string, unknown>,
    opts: TWriteOptions<DataType>,
  ): FilterExpr {
    try {
      return this._rowFilters([row], opts)[0]!;
    } catch {
      return {};
    }
  }

  // ── Validation ────────────────────────────────────────────────────────────

  /**
   * Returns a cached validator for the given purpose.
   * Built with adapter plugins from {@link BaseDbAdapter.getValidatorPlugins}.
   *
   * Standard purposes: `'insert'`, `'update'`, `'patch'`.
   * Adapters may define additional purposes.
   */
  public getValidator(purpose: string): Validator<T, DataType> {
    // (shared with the objects of `of()`, whose default context differs)
    const key = this._nestedOwner.ownerFilled ? `${purpose} of an owner` : purpose;
    let validator = this.validators.get(key);
    if (!validator) {
      validator = this._withDefaultContext(this._buildValidator(purpose), purpose);
      this.validators.set(key, validator);
    }
    return validator;
  }

  /**
   * A standard purpose's validator called WITHOUT a context validates in that
   * purpose's write mode: `getValidator("insert").validate(row, true)`
   * accepts what an insert accepts — omitted primary key, defaulted, FK and
   * navigation fields. Before, the db plugin saw no mode and ran inert while
   * navigation fields were forced required. An explicit context still wins.
   */
  private _withDefaultContext(
    validator: Validator<T, DataType>,
    purpose: string,
  ): Validator<T, DataType> {
    const mode = PURPOSE_MODES[purpose];
    if (!mode) return validator;
    const validate = (value: unknown, safe?: boolean, context?: unknown) =>
      validator.validate(value, safe, context ?? this._validationCtx(mode));
    return new Proxy(validator, {
      get: (target, key) => (key === "validate" ? validate : Reflect.get(target, key, target)),
    });
  }

  /**
   * The part of a validation context that lets nested rows leave their owner
   * out: their own tables, bound like this one, fill it in.
   */
  private get _nestedOwner(): Pick<DbValidationContext, "ownerFilled"> {
    return { ownerFilled: typeof this._rowsOf === "object" };
  }

  /** A fresh validation context of a write `mode` — the one its write paths build. */
  private _validationCtx(mode: DbValidationContext["mode"]): DbValidationContext {
    this._ensureBuilt();
    return {
      mode,
      navFields: this._meta.navFields,
      ...(mode === "patch" ? { flatMap: this.flatMap } : {}),
      ...this._nestedOwner,
    };
  }

  /** {@link normalizeWriteErrors} for this table: its constraint errors normalized against its metadata. */
  private _normalizeWrite<R>(fn: () => Promise<R>): Promise<R> {
    return normalizeWriteErrors(this._meta, this.tableName, fn);
  }

  /**
   * A write payload as a write in `mode` normalizes it: the
   * type's `@normalize.*` applied with this table's validator options — see
   * `normalizeWritePayload`. An array is normalized row by row. Pure and
   * copy-on-change: the caller's payload is never modified, and the same
   * object comes back when nothing changes. Defaults are not applied and
   * nothing is validated.
   *
   * @param mode - `'insert'`, `'replace'` or `'patch'`.
   */
  public normalizePayload<P extends Record<string, unknown> | Array<Record<string, unknown>>>(
    payload: P,
    mode: ValidatorMode,
  ): P {
    this._ensureBuilt();
    if (!Array.isArray(payload)) return this._normalizeRow(payload, mode) as P;
    return mapItems(payload, (row) => this._normalizeRow(row, mode)) as P;
  }

  /**
   * The fields that the patches `rows` change with `$inc` / `$dec` / `$mul`
   * and that have a limit (`@expect.min` and the like), those of nested rows
   * by their path from here (`lines.qty`). Whether such a patch is refused
   * depends on the stored number, so its answer tells something about it.
   * Nothing is validated.
   */
  public limitedOperators(
    rows: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>,
  ): string[] {
    this._ensureBuilt();
    const paths = new Set<string>();
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      if (!isPlainObject(row)) continue;
      for (const path of opLimitsOf(row, this.flatMap, this._meta.mergePaths)?.paths ?? []) {
        paths.add(path);
      }
      for (const nav of this.relations.keys()) {
        const nested = row[nav];
        if (typeof nested !== "object" || nested === null) continue;
        // (`{ $update: [...] }` — the rows are in the lists of the operators)
        const related = Array.isArray(nested) ? nested : [nested, ...Object.values(nested).flat()];
        const target = this.relatedTable(nav);
        if (!(target instanceof AtscriptDbTable)) continue;
        for (const path of target.limitedOperators(related)) paths.add(`${nav}.${path}`);
      }
    }
    return [...paths];
  }

  /**
   * Validates rows exactly as a write in `mode` would, without writing:
   * each row is cloned, given the defaults / stamps that
   * write applies, and validated with that write's validator and context.
   * Returns one `{ index, path, message }` per problem — `[]` when every row
   * is valid; the caller's rows are not modified.
   *
   * `fk: true` also checks that every foreign key names an existing row
   * (by lookup, on every adapter — native-FK adapters otherwise leave that to
   * the engine at write time); a missing target is reported on each of the
   * key's fields. Rows that fail type validation are not looked up.
   *
   * @param mode - `'insert'` (default), `'replace'` or `'patch'`.
   */
  public async validateRows(
    rows: ReadonlyArray<Record<string, unknown>>,
    mode: "insert" | "replace" | "patch" = "insert",
    opts?: { fk?: boolean },
  ): Promise<TValidateRowsError[]> {
    this._ensureBuilt();
    const validator = this.getValidator(MODE_PURPOSE[mode]);
    const ctx = this._validationCtx(mode);
    this._applyDepthCtx(ctx, 0);
    const now = Date.now();
    const errors: TValidateRowsError[] = [];
    const valid: Array<{ index: number; row: Record<string, unknown> }> = [];
    for (let index = 0; index < rows.length; index++) {
      const raw = rows[index];
      let row: unknown = raw;
      try {
        if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
          const clone =
            mode === "insert"
              ? this._insertRows([raw], _cloneWritePayload, now)[0]!
              : _cloneWritePayload(raw);
          delete clone.$cas;
          if (mode !== "insert") {
            // `@db.writable.*`: a patch or replace by row, like `bulkUpdate` / `bulkReplace`
            this._gateUnwritable([clone], "update", { keyed: {} });
            this._ownRows([clone], mode === "replace" ? "row" : "patch");
            if (mode === "replace") {
              this._applyDefaults(clone, now, this._replaceDefaultMakers(now));
            }
            this._stampOnUpdate(clone, now, mode === "replace");
          }
          row = this._normalizeRow(clone, mode);
        }
        if (validator.validate(row, true, ctx)) {
          const missing =
            mode === "patch"
              ? undefined
              : this._missingFks(row as Record<string, unknown>, this._requiredFks(mode));
          if (missing) for (const e of missing) errors.push({ index, ...e });
          else valid.push({ index, row: row as Record<string, unknown> });
          continue;
        }
        // the validator's entries as a write's error carries them: code, params, custom, details
        for (const e of validator.errors) errors.push({ index, ...e });
      } catch (error) {
        // Depth-limit and other structural refusals the validator throws.
        if (error instanceof DbError) {
          // an entry-less DbError still is a problem of this row
          const entries: TDbErrorEntry[] =
            error.errors.length > 0 ? error.errors : [{ path: "", message: error.message }];
          for (const e of entries) {
            errors.push({
              index,
              path: e.path,
              message: e.message,
              code: e.code ?? error.code,
              ...(e.params === undefined ? {} : { params: e.params }),
            });
          }
          continue;
        }
        errors.push({
          index,
          path: (error as { field?: string }).field ?? "",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (opts?.fk && valid.length > 0) {
      errors.push(...(await this._missingForeignKeys(valid)));
      errors.sort((a, b) => a.index - b.index);
    }
    return errors;
  }

  /**
   * {@link validateRows}' FK lookup: one entry per FK field of each row naming
   * a missing target. Distinct key tuples are looked up in chunks of
   * {@link FK_LOOKUP_CHUNK} — reading the target keys that exist (`$in` for a
   * single-column key, `$or` for a composite one) and diffing in memory, so a
   * batch never exceeds a bind-parameter limit and a miss costs no extra
   * query. A lookup target without `find` (a custom resolver) is counted per
   * chunk, and per tuple only in a chunk that comes up short.
   */
  private async _missingForeignKeys(
    rows: Array<{ index: number; row: Record<string, unknown> }>,
  ): Promise<TValidateRowsError[]> {
    const out: TValidateRowsError[] = [];
    for (const fk of this._meta.foreignKeys.values()) {
      const target = this._fkTargetReader(fk);
      if (!target) continue;
      // Distinct key tuples → the rows naming them.
      const byKey = new Map<string, { values: unknown[]; indexes: number[] }>();
      for (const { index, row } of rows) {
        const values = fk.fields.map((f) => fieldValue(row, f));
        if (values.some((v) => v === null || v === undefined)) continue;
        const key = fkTupleKey(values);
        const entry = byKey.get(key);
        if (entry) entry.indexes.push(index);
        else byKey.set(key, { values, indexes: [index] });
      }
      const tuples = [...byKey.values()];
      const tf = fk.targetFields;
      const filterOf = (values: unknown[]) => Object.fromEntries(tf.map((f, i) => [f, values[i]]));
      for (let at = 0; at < tuples.length; at += FK_LOOKUP_CHUNK) {
        const chunk = tuples.slice(at, at + FK_LOOKUP_CHUNK);
        const filter =
          tf.length === 1
            ? { [tf[0]!]: { $in: chunk.map((t) => t.values[0]) } }
            : { $or: chunk.map((t) => filterOf(t.values)) };
        let missing: typeof chunk;
        if (target.find) {
          const found = new Set(
            (await target.find(filter, tf)).map((r) => fkTupleKey(tf.map((f) => r[f]))),
          );
          missing = chunk.filter((t) => !found.has(fkTupleKey(t.values)));
        } else {
          if ((await target.count(filter)) >= chunk.length) continue;
          missing = [];
          for (const t of chunk)
            if ((await target.count(filterOf(t.values))) === 0) missing.push(t);
        }
        for (const tuple of missing) {
          const shown = tuple.values.map((v) => String(v)).join(", ");
          const message = `References a non-existent record in "${fk.targetTable}" (${shown})`;
          for (const index of tuple.indexes) {
            // the write's FK_MISSING entries, plus the values the message names (as text)
            for (const { path, code, params } of fkMissingEntries(fk.fields, fk.targetTable)) {
              out.push({ index, path, message, code, params: { ...params, values: shown } });
            }
          }
        }
      }
    }
    return out;
  }

  /**
   * The check of the foreign keys a write names: the adapter's own way
   * (`IntegrityStrategy`), and for the rows of an owner one more — the row a
   * key names must belong to the same owner, else it is missing. A database
   * checks its foreign keys over all rows, so this one is made here.
   */
  private async _validateForeignKeys(
    items: Array<Record<string, unknown>>,
    partial?: boolean,
    excludeTargetTable?: string | ReadonlySet<string>,
  ): Promise<void> {
    const all = this._fkLookupResolver;
    if (typeof this._rowsOf !== "object" || !all) {
      await this._integrity.validateForeignKeys(
        items,
        this._meta,
        all,
        this._writeTableResolver,
        partial,
        excludeTargetTable,
      );
      return;
    }
    const { values } = this._rowsOf;
    const { foreignKeys } = this._meta;
    const owned = new Map<string, TFkLookupTarget>();
    for (const fk of foreignKeys.values()) {
      const target = this._ownedFkReader(fk, values);
      if (target) owned.set(fk.targetTable, target);
    }
    const checkedByDb = this._store.enforcesForeignKeyExistence();
    await (checkedByDb ? ownerLinks : this._integrity).validateForeignKeys(
      items,
      checkedByDb
        ? { foreignKeys: new Map([...foreignKeys].filter(([, fk]) => owned.has(fk.targetTable))) }
        : this._meta,
      (tableName) => owned.get(tableName) ?? all(tableName),
      this._writeTableResolver,
      partial,
      excludeTargetTable,
    );
  }

  /**
   * The rows `fk` can name for `owner`, `undefined` when its target belongs to
   * no owner. The target is found by its type, never by its name: a table the
   * space has not used yet, or a second model of it, must not pass unchecked.
   */
  private _ownedFkReader(
    fk: TDbForeignKey,
    owner: Readonly<Record<string, string | number>>,
  ): TFkLookupTarget | undefined {
    const type = fk.targetTypeRef?.();
    const target = type && (this._origin ?? this)._writeTableResolver?.(type);
    return (target as unknown as AtscriptDbTable | undefined)?._ownedFkTarget(owner);
  }

  /**
   * @internal This table as the foreign keys of rows with `owner` see it: its
   * rows with the same value in each owner field both have; `undefined` when
   * it has none of these fields.
   */
  public _ownedFkTarget(
    owner: Readonly<Record<string, string | number>>,
  ): TFkLookupTarget | undefined {
    const shared = this._ownership?.fields?.filter(({ name }) => Object.hasOwn(owner, name));
    if (!shared || shared.length === 0) return undefined;
    // (a value the field cannot hold is no row's owner: the filter then matches nothing)
    const own = Object.fromEntries(
      shared.map((f) => [f.path, ownerValue(f, owner[f.name]) ?? null]),
    );
    const target = fkLookupTargetOf(this._unowned());
    const owned = (filter: Record<string, unknown>) => ({ $and: [own, filter] });
    return {
      count: (filter) => target.count(owned(filter)),
      find: (filter, fields) => target.find!(owned(filter), fields),
    };
  }

  /** How {@link _missingForeignKeys} reads an FK's target table, if it can. */
  private _fkTargetReader(fk: TDbForeignKey): TFkLookupTarget | undefined {
    const lookup =
      (typeof this._rowsOf === "object"
        ? this._ownedFkReader(fk, this._rowsOf.values)
        : undefined) ?? this._fkLookupResolver?.(fk.targetTable);
    if (lookup) return lookup;
    if (!fk.targetTypeRef || !this._writeTableResolver) return undefined;
    const table = this._writeTableResolver(fk.targetTypeRef());
    return table ? fkLookupTargetOf(table) : undefined;
  }

  /** {@link _requiredFks} per mode (lazy). */
  private readonly _requiredFkCache: Partial<Record<"insert" | "replace", TRequiredFk[]>> = {};

  /**
   * The foreign-key fields every row an insert / a replace writes must hold:
   * not optional nor nullable, without a default, and settable by that write.
   * The validator accepts a row without one (a nested TO object or a parent
   * may supply it), so the table checks the rows it writes
   * ({@link _assertRequiredFks}).
   */
  private _requiredFks(mode: "insert" | "replace"): TRequiredFk[] {
    let out = this._requiredFkCache[mode];
    if (!out) {
      const meta = this._meta;
      const unset = mode === "insert" ? meta.updateOnly : meta.createOnly;
      const fields = new Set<string>();
      for (const fk of meta.foreignKeys.values()) for (const f of fk.fields) fields.add(f);
      out = [];
      for (const field of fields) {
        const type = meta.flatMap.get(field);
        if (!type || type.optional || unionValueMembers(type).nullable) continue;
        if (meta.defaults.has(field) || unset.has(field)) continue;
        // Declared by only some members of a union: the row need not hold it.
        if (meta.presence(field) === "partial") continue;
        const links = this._toRelations().filter(({ fks }) => fks.includes(field));
        const dot = field.lastIndexOf(".");
        out.push({
          field,
          navFields: links.map(({ navField }) => navField),
          ...(dot === -1 ? {} : { parent: field.slice(0, dot) }),
        });
      }
      this._requiredFkCache[mode] = out;
    }
    return out;
  }

  /**
   * The error a required field gives for each of `required` that `row` lacks
   * and no nested TO object of it fills; `undefined` when it lacks none.
   */
  private _missingFks(
    row: Record<string, unknown>,
    required: readonly TRequiredFk[],
  ): ValidatorError["errors"] | undefined {
    let missing: ValidatorError["errors"] | undefined;
    for (const { field, navFields, parent } of required) {
      if (fieldValue(row, field) !== undefined) continue;
      if (navFields.some((nav) => isPlainObject(row[nav]))) continue;
      // An absent object lacks nothing: the validator requires it or not.
      if (parent !== undefined && !isPlainObject(getPath(row, parent))) continue;
      (missing ??= []).push(this._requiredError(field));
    }
    return missing;
  }

  /** The error the validator gives for the absent required field `path`. */
  private _requiredError(path: string): ValidatorError["errors"][number] {
    const validator = this._meta.flatMap.get(path)!.validator();
    validator.validate(undefined, true);
    return { ...validator.errors[0]!, path };
  }

  /**
   * Refuses, like any missing required field, a row an insert / a replace is
   * about to write without a required foreign key — never a stored `null`
   * the type does not allow, nor the engine's own NOT NULL error. Runs on the
   * final rows (defaults and write guard applied). `filled`: the fields the
   * write itself sets later (a nested child's link to its parent), picks
   * the rows by, or keeps as stored; the owner of a bound table is filled too.
   */
  private _assertRequiredFks(
    rows: ReadonlyArray<Record<string, unknown>>,
    mode: "insert" | "replace",
    filled?: Iterable<string>,
  ): void {
    let required = this._requiredFks(mode);
    if (filled || this._owned) {
      const names = new Set(filled);
      for (const { path } of this._owned ?? []) names.add(path);
      required = required.filter(({ field }) => !names.has(field));
    }
    if (required.length === 0) return;
    for (let i = 0; i < rows.length; i++) {
      const missing = this._missingFks(rows[i]!, required);
      if (!missing) continue;
      throw new ValidatorError(
        rows.length > 1 ? missing.map((e) => ({ ...e, path: `[${i}].${e.path}` })) : missing,
      );
    }
  }

  /** What is computed once per table for its writes — one object, as `_once` of the readable. */
  private readonly _onceForWrites: {
    nullableSecrets?: Array<{ path: string; parent: string[]; key: string }>;
    /** {@link TDbFieldMeta.insertOnly} columns, physical (see {@link _prepareReplace}). */
    insertOnlyColumns?: readonly string[];
    unstoredPaths?: { ignored: readonly string[][]; merged: readonly string[][] };
    /** The text primary key's own validator — see {@link _mayBeStoredPk}. */
    pkTextValidator?: Validator;
    toRelations?: TToRelation[];
  } = {};

  /**
   * The required write-only paths ({@link writeOnlyPaths}) a stored row may
   * lack — those inside an object that is itself optional or nullable. The
   * validator accepts a patch that replaces the object and omits one (the
   * stored value is kept), so the table checks that there is one
   * ({@link _assertSecretsStored}).
   */
  private _nullableSecrets(): ReadonlyArray<{ path: string; parent: string[]; key: string }> {
    let list = this._onceForWrites.nullableSecrets;
    if (!list) {
      const { flatMap, mergePaths } = this._meta;
      list = [];
      for (const path of writeOnlyPaths(this.type)) {
        const type = flatMap.get(path);
        const dot = path.lastIndexOf(".");
        if (dot === -1 || !type || type.optional || unionValueMembers(type).nullable) continue;
        // A merge-strategy object keeps what it omits, whatever is stored.
        if (mergePaths.has(path.slice(0, dot))) continue;
        if (pathPresence(this.type, path) === "required") continue;
        list.push({ path, parent: path.slice(0, dot).split("."), key: path.slice(dot + 1) });
      }
      this._onceForWrites.nullableSecrets = list;
    }
    return list;
  }

  /** The {@link _nullableSecrets} a replaced object of `patch` leaves out. */
  private _omittedSecrets(patch: Record<string, unknown>): string[] {
    const out: string[] = [];
    for (const { path, parent, key } of this._nullableSecrets()) {
      const object = getPath(patch, parent);
      if (isPlainObject(object) && object[key] === undefined) out.push(path);
    }
    return out;
  }

  /**
   * Refuses, like any missing required field, a patch that omits a required
   * write-only field ({@link _omittedSecrets}) of a row `filter` matches with
   * nothing stored in it. `at` prefixes the error's path.
   */
  private async _assertSecretsStored(
    patch: Record<string, unknown>,
    filter: FilterExpr,
    at = "",
  ): Promise<void> {
    for (const path of this._omittedSecrets(patch)) {
      const unset = this._fieldMapper.translateFilter(
        { $and: [filter, { [path]: null }] } as FilterExpr,
        this._meta,
      );
      if ((await this.adapter.count({ filter: unset, controls: {} })) === 0) continue;
      const error = this._requiredError(path);
      throw new ValidatorError([{ ...error, path: at + error.path }]);
    }
  }

  // ── CRUD operations ───────────────────────────────────────────────────────

  /**
   * Inserts a single record. Delegates to {@link insertMany} for unified
   * nested creation support.
   */
  public async insertOne(
    payload: DbInsert<DataType, NavType>,
    opts: TInsertOneOptions<DataType> & {
      onConflict: "ignore";
      returning: true | readonly (keyof DataType & string)[];
    },
  ): Promise<TDbInsertIgnoreResult & { row?: DataType }>;
  public async insertOne(
    payload: DbInsert<DataType, NavType>,
    opts: TInsertOneOptions<DataType> & { onConflict: "ignore" },
  ): Promise<TDbInsertIgnoreResult>;
  public async insertOne(
    payload: DbInsert<DataType, NavType>,
    opts: TInsertOneOptions<DataType> & { returning: true | readonly (keyof DataType & string)[] },
  ): Promise<TDbInsertResult & { row: DataType }>;
  public async insertOne(
    payload: DbInsert<DataType, NavType>,
    opts?: TInsertOneOptions<DataType>,
  ): Promise<TDbInsertResult>;
  public async insertOne(
    payload: DbInsert<DataType, NavType>,
    opts?: TInsertOneOptions<DataType>,
  ): Promise<TDbInsertResult | TDbInsertIgnoreResult> {
    const { returning, ...insertOpts } = opts ?? {};
    if (!returning) return this._insertOneRow(payload, insertOpts);
    this._ensureBuilt();
    this._assertInsertOnly("readBack");
    // Read-back by primary key in the insert's transaction.
    return this.adapter.withTransaction(async () => {
      const result = await this._insertOneRow(payload, insertOpts);
      if (result.insertedId === undefined) return result;
      const controls = returning === true ? undefined : { $select: [...returning] };
      const row = await this.findById(
        result.insertedId as IdType,
        controls ? ({ controls } as never) : undefined,
      );
      return { ...result, row: row as DataType };
    });
  }

  private async _insertOneRow(
    payload: DbInsert<DataType, NavType>,
    opts: TInsertOptions<DataType>,
  ): Promise<TDbInsertResult | TDbInsertIgnoreResult> {
    const result = await this._insertMany([payload], {
      ...opts,
      _action: "insert",
    } as TInternalWriteOptions<DataType>);
    if ("conflicts" in result) {
      const conflict = result.conflicts.length > 0;
      return conflict ? { conflict } : { insertedId: result.insertedIds[0], conflict };
    }
    return { insertedId: result.insertedIds[0] };
  }

  /**
   * Inserts multiple records with batch-optimized nested creation.
   *
   * Supports **nested creation**: if payloads include data for navigation
   * fields (`@db.rel.to` / `@db.rel.from`), related records are created
   * automatically in batches. TO dependencies are batch-created first
   * (their PKs become our FKs), FROM dependents are batch-created after
   * (they receive our PKs as their FKs). Fully recursive — nested records
   * with their own nav data trigger further batch inserts at each level.
   * Recursive up to `maxDepth` (default 3).
   *
   * `opts.guard` runs once inside the transaction, after
   * defaults + validation, with the prepared rows; `opts.check` runs once
   * after every phase with the inserted rows' primary-key
   * filters — see {@link TWriteOptions}.
   */
  public async insertMany(
    payloads: Array<DbInsert<DataType, NavType>>,
    opts: TInsertOptions<DataType> & { onConflict: "ignore" },
  ): Promise<TDbInsertManyIgnoreResult>;
  public async insertMany(
    payloads: Array<DbInsert<DataType, NavType>>,
    opts?: TInsertOptions<DataType>,
  ): Promise<TDbInsertManyResult>;
  public async insertMany(
    payloads: Array<DbInsert<DataType, NavType>>,
    opts?: TInsertOptions<DataType>,
  ): Promise<TDbInsertManyResult | TDbInsertManyIgnoreResult> {
    return this._insertMany(payloads, opts);
  }

  private async _insertMany(
    payloads: Array<DbInsert<DataType, NavType>>,
    opts?: TInsertOptions<DataType>,
  ): Promise<TDbInsertManyResult | TDbInsertManyIgnoreResult> {
    this._ensureBuilt();
    const {
      _depth,
      _action,
      maxDepth: userMax,
      guard,
      check,
      onConflict,
      lockConflicts,
      _insertedRows,
    } = (opts ?? {}) as TInternalWriteOptions<DataType> & TInsertOptions<DataType>;
    if (onConflict !== undefined && onConflict !== "error" && onConflict !== "ignore") {
      throw invalidQuery("onConflict", `Unknown onConflict mode "${String(onConflict)}"`);
    }
    const ignore = onConflict === "ignore";
    this._assertInsertOnly(ignore ? "ignore" : check ? "readBack" : undefined);
    if (lockConflicts && !ignore) {
      throw invalidQuery("lockConflicts", 'lockConflicts requires onConflict "ignore"');
    }
    // Read BEFORE the write may open its own transaction: whether the caller's
    // transaction continues after this call (adapters avoid leaving locks then).
    const ignoreOpts: TDbInsertIgnoreOptions | undefined = ignore
      ? { inCallerTransaction: this.adapter.isInTransaction() }
      : undefined;
    if (ignoreOpts?.inCallerTransaction && lockConflicts) ignoreOpts.lockConflicts = true;
    const maxDepth = userMax ?? 3;
    const depth = _depth ?? 0;
    const canNest = depth < maxDepth && this._writeTableResolver && this._meta.navFields.size > 0;
    if (!canNest && this._meta.navFields.size > 0) {
      checkDepthOverflow(payloads as Array<Record<string, unknown>>, maxDepth, this._meta);
    }

    const singleStatement =
      this._isSingleStatementWrite(payloads, depth, guard, check) ||
      (depth === 0 && !check && this._isCappedBatch(payloads as Array<Record<string, unknown>>));
    return this._normalizeWrite(() =>
      this._inWriteTransaction(singleStatement, async () => {
        // Clone (dropping `undefined` props — deep at the root call only, the
        // nested re-entries receive already-pruned subtrees), gate + apply defaults.
        let items = this._insertRows(
          payloads,
          depth === 0 ? _cloneWritePayload : _shallowPrunedClone,
        );
        // before validation and every key comparison
        if (depth === 0) this._normalizeRows(items, "insert");
        if (ignore) this._linkToByKeyInIgnoreMode(items);

        // Validate full payload (including nav fields) before any writes.
        // Depth is only enforced at the root call — nested-writer re-entries
        // already had their full tree validated upstream.
        const validator = this.getValidator("insert");
        const ctx = this._validationCtx("insert");
        this._applyDepthCtx(ctx, depth, opts?.countToLevels);
        validateBatch(validator, items, ctx);

        // Validated-stage guard: sees the plaintext rows (defaults applied, nav
        // data attached) and may enrich them — validated again afterwards.
        if (guard) {
          await guard(
            new WriteGuardContext<DataType>(
              _action ?? "insertMany",
              items as DataType[],
              Array.from({ length: items.length }),
              this as AtscriptDbTable,
              opts,
            ),
          );
          // A guard's value the insert cannot set is server code's: dropped, never refused.
          this._gateUnwritable(items, "insert", { mode: "strip" });
          this._ownRows(items, "row");
          validateBatch(validator, items, ctx);
        }
        this._assertRequiredFks(items, "insert");

        // Nav data for the FROM / VIA phases, read from the rows as the guard
        // left them (nav fields are stripped from `items` before the main
        // insert). Their LINK KEYS come from `items` / the inserted ids instead.
        // No row carrying nav data → every nested phase is a no-op: skipped.
        const nested = canNest && this._carriesNav(items);
        if (nested) this._assertInsertOnly("nested");
        let originals = nested ? items.map((item) => ({ ...item })) : [];

        // Encrypt @db.encrypted fields AFTER plaintext validation, BEFORE the adapter.
        await this._toStored(items, "write");

        if (ignore) this._rejectNestedToInIgnoreMode(items);

        // Every nested link must be resolvable — checked (and existing VIA
        // targets read) BEFORE any write, the TO phase included.
        const host = this as any as TNestedWriterHost;
        const viaLinks = nested ? await planNestedInsertLinks(host, originals, items) : undefined;
        // …then those of every deeper level (the root checks the whole tree)
        // and the FROM children's types and foreign keys. A foreign key to a
        // table this write creates rows in is checked when those rows exist.
        if (nested) {
          await preflightNestedWrite(host, originals, "insert", { maxDepth, depth, rows: items });
        }

        // Phase 1: Batch TO dependencies (they must exist before we can set our FKs)
        if (nested) {
          await batchInsertNestedTo(host, items, maxDepth, depth);
        }

        // Strip nav fields, prepare for write
        let prepared: Array<Record<string, unknown>> = [];
        for (const data of items) {
          for (const navField of this._meta.navFields) {
            delete data[navField];
          }
          prepared.push(this._fieldMapper.prepareForWrite(data, this._meta, this.adapter));
        }

        // Validate FK references (application-level, for adapters without native FK support)
        await this._validateForeignKeys(items);

        // Conflict-ignoring mode: core removes in-batch duplicates (earlier row
        // wins), the adapter reports one slot per remaining row. Rows skipped
        // for a conflict are compacted away: the nested phases, the check and
        // the ids below only see inserted rows (dense, aligned with insertedIds).
        let ignored: TDbInsertManyIgnoreResult | undefined;
        if (ignore) {
          ignored = await this._insertIgnoring(prepared, ignoreOpts);
          const keep = ignored.inserted;
          items = keep.map((i) => items[i]!);
          if (nested) originals = keep.map((i) => originals[i]!);
          prepared = keep.map((i) => prepared[i]!);
        }

        // Phase 2: Batch main insert
        const result = ignored ?? (await this.adapter.insertMany(prepared));
        const parentIds = result.insertedIds;
        if (_insertedRows) for (const item of items) _insertedRows.push(item);

        // Phase 3: Batch FROM dependents — linked by the written rows' keys
        if (nested) {
          await batchInsertNestedFrom(host, originals, items, parentIds, maxDepth, depth);
        }

        // Phase 4: Batch VIA relations (insert targets + junction entries)
        if (nested) {
          await batchInsertNestedVia(host, originals, items, parentIds, maxDepth, depth, viaLinks);
        }

        // Post-write check: every inserted row by its resulting primary key.
        if (check) {
          await this._runWriteCheck(
            check,
            _action ?? "insertMany",
            this._insertedPkFilters(items, prepared, result.insertedIds),
          );
        }

        return result;
      }),
    );
  }

  /**
   * Replaces a single record identified by primary key(s).
   * Delegates to {@link bulkReplace} for unified nested relation support.
   */
  public async replaceOne(
    payload: DbRow<DataType, NavType, VersionKeyOf<T> | OwnerKeyOf<T>>,
    opts?: TWriteOptions<DataType>,
  ): Promise<TDbUpdateResult> {
    return this.bulkReplace([payload], {
      ...opts,
      _action: "replace",
    } as TInternalWriteOptions<DataType>);
  }

  /**
   * Replaces multiple records with deep nested relation support.
   *
   * Supports all relation types (TO, FROM, VIA). TO dependencies are
   * replaced first (their PKs become our FKs), FROM dependents are replaced
   * after (they receive our PKs as their FKs), VIA relations clear and
   * re-create junction rows. Fully recursive up to `maxDepth` (default 3).
   *
   * `opts.guard` runs once inside the transaction, after
   * `$cas` extraction, defaults + validation; `opts.check`
   * after every phase — see {@link TWriteOptions}. The nested phases run only
   * for the rows the main replace matched.
   */
  public async bulkReplace(
    payloads: Array<DbRow<DataType, NavType, VersionKeyOf<T> | OwnerKeyOf<T>>>,
    opts?: TWriteOptions<DataType>,
  ): Promise<TDbUpdateResult> {
    this._ensureBuilt();
    this._assertInsertOnly("update");
    const {
      _depth,
      _action,
      _ownedBy,
      maxDepth: userMax,
      guard,
      check,
    } = (opts ?? {}) as TInternalWriteOptions<DataType>;
    const maxDepth = userMax ?? 3;
    const depth = _depth ?? 0;
    const canNest = depth < maxDepth && this._writeTableResolver && this._meta.navFields.size > 0;
    if (!canNest && this._meta.navFields.size > 0) {
      checkDepthOverflow(payloads as Array<Record<string, unknown>>, maxDepth, this._meta);
    }

    const keep = opts?.keep && this._keepPlan(opts.keep);
    const singleStatement = this._isSingleStatementWrite(payloads, depth, guard, check);
    return this._normalizeWrite(() =>
      this._inWriteTransaction(singleStatement, async () => {
        // Phase 0: Setup — clone (dropping `undefined` props), extract $cas FIRST
        // so OCC state never leaks into _applyDefaults, then apply defaults, then
        // validate. Hoist versionColumn — constant per table; one lookup serves
        // the whole batch.
        const versionColumn = this.versionColumn;
        const expectedVersions: Array<TDbVersion | undefined> = Array.from({
          length: payloads.length,
        });
        const clone = depth === 0 ? _cloneWritePayload : _shallowPrunedClone;
        const now = Date.now();
        const items = payloads.map((p, i) => {
          const c = clone(p);
          expectedVersions[i] = separateCas(c, versionColumn, this._casToken);
          return c;
        });
        this._gateUnwritable(items, "update", { keyed: opts ?? {} });
        this._ownRows(items, "row");
        // (a kept field, or an object holding one, left out keeps its stored value, not its default)
        const makers = this._replaceDefaultMakers(now).filter(([f]) => !keep?.optional.has(f));
        for (const item of items) {
          // Stamps after defaults: `@db.onUpdate.inc` counters (defaulted to 0
          // for inserts) leave the payload — the adapter increments them.
          this._applyDefaults(item, now, makers);
          this._stampOnUpdate(item, now, true);
        }
        // before validation and the row lookups by key
        if (depth === 0) this._normalizeRows(items, "replace");

        const validator = this.getValidator("bulkReplace");
        const ctx: DbValidationContext = {
          ...this._validationCtx("replace"),
          kept: keep?.optional,
        };
        this._applyDepthCtx(ctx, depth, opts?.countToLevels);
        validateBatch(validator, this._withoutInjected(items), ctx);

        let guardCtx: WriteGuardContext<DataType> | undefined;
        if (guard) {
          guardCtx = new WriteGuardContext<DataType>(
            _action ?? "replaceMany",
            items as DataType[],
            expectedVersions,
            this as AtscriptDbTable,
            opts,
            (row) => [...this._meta.insertOnly, ...(keep ? this._keptOf(keep, row) : [])],
          );
          if (canNest) await this._gateCallerNestedTo(items, guardCtx, expectedVersions);
          await guard(guardCtx);
          this._ownRows(items, "row");
          validateBatch(validator, this._withoutInjected(items), ctx);
        }
        this._assertRequiredFks(items, "replace", keep?.paths);

        // Nav data for the FROM / VIA phases, from the rows as the guard left them.
        // No item carrying nav data → every nested phase is a no-op: skipped.
        const nested = canNest && this._carriesNav(items);
        const originals = nested ? items.map((item) => ({ ...item })) : [];

        // Encrypt @db.encrypted fields AFTER plaintext validation, BEFORE the adapter.
        await this._toStored(items, "write");

        const host = this as any as TNestedWriterHost;
        // The one row each item targets — identified exactly like the main
        // replace below (primary key first).
        const rowFilters = this._rowFilters(items, opts);
        for (const item of items) for (const f of this._meta.injectedFields) delete item[f];

        // FROM ownership checks BEFORE any write: a rejected nested operation
        // never leaves a partial write, transactions or not.
        const nestedPlan = nested ? await planNestedFromVia(host, originals, "replace") : undefined;
        // The FROM children's types and foreign keys, and the checks of every
        // deeper level — before any write (see insertMany).
        if (nested) {
          await preflightNestedWrite(host, originals, "replace", {
            maxDepth,
            depth,
            owned: nestedPlan?.owned,
            rows: originals,
          });
        }

        // Each item's stored row, read once — for its check filter and its
        // nested TO gate.
        const nestedTo = nested ? items.map((item) => this._carriesNestedTo(item)) : [];
        const targets = await this._pinTargets(
          rowFilters,
          (i) => nestedTo[i] || (check !== undefined && !this._isPkFilter(rowFilters[i]!)),
          guardCtx,
        );

        // Phase 1: TO dependencies (replace parents). Skipped for an item whose
        // main replace cannot match (missing row / stale `$cas`). After a guard
        // only its own TO objects can still be unwritable: server code's, dropped.
        const toApplied = await this._gateNestedTo(
          items,
          nestedTo,
          targets,
          expectedVersions,
          guard ? "strip" : undefined,
        );
        if (toApplied.some(Boolean)) {
          await batchReplaceNestedTo(host, items, maxDepth, depth);
        }

        // Validate FK references (application-level, for adapters without native FK support)
        await this._validateForeignKeys(items);

        // Phase 2: Main replace — strip nav fields, reject direct version writes,
        // prepare, replace each (with per-item expectedVersion when supplied).
        let modifiedCount = 0;
        const matched: boolean[] = [];
        for (let i = 0; i < items.length; i++) {
          const data = items[i]!;
          for (const navField of this._meta.navFields) {
            delete data[navField];
          }
          if (versionColumn !== undefined) {
            assertNoVersionWrites(data, versionColumn);
          }
          const prepared = this._prepareReplace(data);
          const kept = keep ? keptColumns(this._meta, keptFieldsOf(keep, data)) : [];
          if (!this._meta.nestedObjects) for (const column of kept) delete prepared[column];
          const result = await this.adapter.replaceOne(
            this._fieldMapper.translateFilter(rowFilters[i]!, this._meta),
            prepared,
            expectedVersions[i],
            ...(kept.length > 0 ? [{ keep: kept }] : []),
          );
          modifiedCount += result.modifiedCount;
          matched[i] = result.matchedCount > 0;
          if (!matched[i] && (toApplied[i] || _ownedBy?.strict?.[i])) {
            throw concurrentChange(this.adapter);
          }
        }

        // Nested FROM / VIA phases only for the rows the main replace matched.
        const matchedOriginals = originals.filter((_, i) => matched[i]);

        // Phase 3: FROM dependencies (replace children)
        if (matchedOriginals.length > 0) {
          await batchReplaceNestedFrom(host, matchedOriginals, maxDepth, depth, nestedPlan);
        }

        // Phase 4: VIA dependencies (replace junction records)
        if (matchedOriginals.length > 0) {
          await batchReplaceNestedVia(host, matchedOriginals, maxDepth, depth, nestedPlan);
        }

        if (check) {
          await this._runWriteCheck(
            check,
            _action ?? "replaceMany",
            this._writtenPkFilters(rowFilters, targets, matched),
          );
        }

        return { matchedCount: countTrue(matched), modifiedCount };
      }),
    );
  }

  /**
   * Partially updates a single record identified by primary key(s).
   * Delegates to {@link bulkUpdate} for unified nested relation support.
   */
  public async updateOne(
    payload: DbPatch<DataType, NavType>,
    opts?: TWriteOptions<DataType>,
  ): Promise<TDbUpdateResult> {
    return this.bulkUpdate([payload], {
      ...opts,
      _action: "update",
    } as TInternalWriteOptions<DataType>);
  }

  /**
   * Partially updates multiple records with deep nested relation support.
   *
   * Only TO relations (1:1, N:1) are supported for patching. FROM/VIA
   * relations will error — use {@link bulkReplace} for those.
   * Recursive up to `maxDepth` (default 3).
   *
   * `opts.guard` runs once inside the transaction, after
   * `$cas` extraction and validation, with the patches (identifying fields
   * present, `$cas` removed); `opts.check` after every
   * phase — see {@link TWriteOptions}. The nested phases run only for the
   * rows the main patch matched; a nested TO object patches the row the
   * STORED foreign key references.
   */
  public async bulkUpdate(
    payloads: Array<DbPatch<DataType, NavType>>,
    opts?: TWriteOptions<DataType>,
  ): Promise<TDbUpdateResult> {
    this._ensureBuilt();
    // (a data step of a sync rewrites rows as the library itself)
    if (opts !== SERVER_WRITE) this._assertInsertOnly("update");
    const {
      _depth,
      _action,
      _ownedBy,
      maxDepth: userMax,
      guard,
      check,
    } = (opts ?? {}) as TInternalWriteOptions<DataType>;
    const maxDepth = userMax ?? 3;
    const depth = _depth ?? 0;
    const canNest = depth < maxDepth && this._writeTableResolver && this._meta.navFields.size > 0;
    if (!canNest && this._meta.navFields.size > 0) {
      checkDepthOverflow(payloads as Array<Record<string, unknown>>, maxDepth, this._meta);
    }

    const serverWrite = opts === SERVER_WRITE;
    const singleStatement =
      this._isSingleStatementWrite(payloads, depth, guard, check) &&
      this._omittedSecrets(payloads[0] as Record<string, unknown>).length === 0;
    return this._normalizeWrite(() =>
      this._inWriteTransaction(singleStatement, async () => {
        // OCC: extract $cas from each payload BEFORE validation. The strict
        // validator would otherwise reject $cas as an unknown top-level key
        // (it's not part of the schema). Hoist versionColumn once — constant
        // per table; per-payload lookups in a hot loop would waste cycles.
        // Work on a local `cloned` array (with `undefined` props dropped) so the
        // caller's payload array (and payload objects) are never mutated.
        const versionColumn = this.versionColumn;
        const expectedVersions: Array<TDbVersion | undefined> = Array.from({
          length: payloads.length,
        });
        const clone = depth === 0 ? _cloneWritePayload : _shallowPrunedClone;
        // `@db.onUpdate.now`: the caller's values are dropped here; the
        // table's own columns are stamped in Phase 2 once the patch is known
        // to write something (an empty patch stays a no-op).
        const now = Date.now();
        const cloned: Array<Record<string, unknown>> = payloads.map((p, i) => {
          const c = clone(p);
          expectedVersions[i] = separateCas(c, versionColumn, this._casToken);
          return c;
        });
        if (!serverWrite) this._gateUnwritable(cloned, "update", { keyed: opts ?? {} });
        // (the library itself may give a stored row its owner)
        this._ownRows(cloned, serverWrite ? "row" : "patch");
        for (const c of cloned) this._stampOnUpdate(c, now, false, serverWrite);
        // before validation and the row lookups by key
        if (depth === 0) this._normalizeRows(cloned, "patch");

        // Phase 0: Setup — validate full payload (plugin checks nav field constraints)
        const validator = this.getValidator("bulkUpdate");
        const ctx = this._validationCtx("patch");
        this._applyDepthCtx(ctx, depth, opts?.countToLevels);
        validateBatch(validator, this._withoutInjected(cloned), ctx);

        let guardCtx: WriteGuardContext<DataType> | undefined;
        if (guard) {
          guardCtx = new WriteGuardContext<DataType>(
            _action ?? "updateMany",
            cloned as DataType[],
            expectedVersions,
            this as AtscriptDbTable,
            opts,
          );
          await guard(guardCtx);
          this._ownRows(cloned, "patch");
          validateBatch(validator, this._withoutInjected(cloned), ctx);
        }

        // Preserve originals for FROM/VIA phase (nav fields are stripped in Phase 2).
        // No patch carrying nav data → every nested phase is a no-op: skipped.
        const nested = canNest && this._carriesNav(cloned);
        const originals = nested ? cloned.map((p) => ({ ...p })) : [];

        // Encrypt @db.encrypted fields AFTER plaintext validation, BEFORE the adapter.
        // Patch mode also rejects operator objects on encrypted fields (ENC_FIELD_PATCH_OP).
        await this._toStored(cloned, "patch");

        const host = this as any as TNestedWriterHost;
        // The one row each patch targets — primary key first (the filter keys
        // are stripped from the SET below, so they never change).
        const rowFilters = this._rowFilters(cloned, opts);

        if (this._nullableSecrets().length > 0) {
          for (const [i, patch] of cloned.entries()) {
            const at = cloned.length > 1 ? `[${i}].` : "";
            await this._assertSecretsStored(patch, rowFilters[i]!, at);
          }
        }

        // A version token has no touch: refused for every item
        // before any write (a passthrough `withTransaction` would keep earlier ones).
        if (this._meta.versionToken) {
          cloned.forEach((payload, i) => {
            if (
              expectedVersions[i] !== undefined &&
              this._writesNothing(this._patchSetData(payload, rowFilters[i]!, serverWrite))
            ) {
              throw notSupported(
                `A patch that writes no column of its row (key, $cas and relation data only) is a versioned touch, which increments a counter; "${versionColumn!}" is a version token issued by the store`,
                "$cas",
              );
            }
          });
        }

        // Each item's stored row, read once — for its check filter, its nested
        // TO patch, and the primary key of an item addressed by a unique field
        // that carries nested FROM / VIA data (written by the parent's key).
        const nestedTo = nested ? cloned.map((payload) => this._carriesNestedTo(payload)) : [];
        const pkField = this.primaryKeys.length === 1 ? this.primaryKeys[0]! : undefined;
        const needsPk = originals.map(
          (original) =>
            pkField !== undefined &&
            original[pkField] === undefined &&
            this._carriesNestedFromVia(original),
        );
        const targets = await this._pinTargets(
          rowFilters,
          (i) =>
            nestedTo[i] || needsPk[i] || (check !== undefined && !this._isPkFilter(rowFilters[i]!)),
          guardCtx,
        );
        // A missing row: the patch writes nothing for it, nor its nested data.
        needsPk.forEach((need, i) => {
          const stored = targets[i];
          if (need && stored) originals[i]![pkField!] = stored[pkField!];
        });

        // FROM ownership / VIA link checks BEFORE any write: a rejected nested
        // operation never leaves a partial write, transactions or not.
        const nestedPlan = nested ? await planNestedFromVia(host, originals, "patch") : undefined;
        if (nested) {
          await preflightNestedWrite(host, originals, "patch", {
            maxDepth,
            depth,
            owned: nestedPlan?.owned,
          });
        }

        // Phase 1: plan the TO relation patches against the STORED foreign keys
        // (applied after the main patch, only for the rows it matched).
        const toPlans = nestedTo.includes(true)
          ? await planPatchNestedTo(host, cloned, targets)
          : [];

        // Validate FK references (application-level, for adapters without native FK support)
        await this._validateForeignKeys(cloned, true);

        // Phase 2: Main patch — strip nav fields, separate ops, decompose, update each.
        // $cas has already been stripped above; direct-write rejection still runs
        // here so the version column never reaches the SET path.
        let modifiedCount = 0;
        const matched: boolean[] = [];
        // Several rows and no per-row match result needed (nested phases,
        // `check`, strict ownership): a native-patch adapter with a batch hook
        // gets the row patches together, in input order.
        const batch: TDbNativePatchItem[] | undefined =
          cloned.length > 1 &&
          !nested &&
          !check &&
          !_ownedBy?.strict?.includes(true) &&
          this.adapter.nativePatchBatch
            ? []
            : undefined;
        let batchMatched = 0;
        const flushBatch = async () => {
          if (!batch?.length) return;
          const result = await this.adapter.nativePatchBatch!(batch.splice(0));
          batchMatched += result.matchedCount;
          modifiedCount += result.modifiedCount;
        };
        for (let i = 0; i < cloned.length; i++) {
          const payload = cloned[i]!;
          const expectedVersion = expectedVersions[i];
          const filter = rowFilters[i]!;
          const data = this._patchSetData(payload, filter, serverWrite);

          // Reject direct writes to the version column (server-managed).
          if (versionColumn !== undefined) {
            assertNoVersionWrites(data, versionColumn);
          }

          const translatedFilter = this._fieldMapper.translateFilter(filter, this._meta);

          // Empty patch (e.g. only nav props + PK in payload) — three-way split:
          //  1. empty + `$cas`     → falls through and EXECUTES the CAS statement
          //     (`UPDATE … SET version = version + 1 WHERE <pk> AND version = ?`):
          //     the "versioned touch". Hit → { 1, 1 } and a bump; stale/missing
          //     → { 0, 0 }. A CAS predicate is never silently dropped.
          //  2. empty + no `$cas`  → no statement (a no-op must not invalidate
          //     other clients' versions), but `matchedCount` is honest: one
          //     PK-indexed count tells whether the row exists.
          //  3. non-empty          → unchanged below.
          // (A version-token table refused case 1 before any write, above.)
          if (expectedVersion === undefined && this._writesNothing(data)) {
            await flushBatch(); // the lookup sees the patches before it
            matched[i] = (await this.adapter.count({ filter: translatedFilter, controls: {} })) > 0;
            if (!matched[i] && _ownedBy?.strict?.[i]) throw concurrentChange(this.adapter);
            continue;
          }

          // Version-exempt patch: only `@db.column.version.exempt`
          // fields are written and no `$cas` asked for → the adapter must not
          // bump (nor check) the version. Decided on the logical patch, keys only.
          // Passed as a trailing rest-arg only when set, so the common call shape is unchanged.
          const updateOpts = updateOptsArg(
            expectedVersion === undefined &&
              versionColumn !== undefined &&
              isVersionExemptPatch(data, this as AtscriptDbTable),
          );
          // Before the server's own counters are added: those have no limits.
          const limits = this._opLimits(data);
          // The row as the statement names it, a `$cas` included.
          const rowFilter: FilterExpr =
            limits && expectedVersion !== undefined
              ? this._fieldMapper.translateFilter(
                  { ...filter, [versionColumn!]: expectedVersion } as FilterExpr,
                  this._meta,
                )
              : translatedFilter;
          // A versioned touch (empty + `$cas`) writes the row too.
          this._stampTopLevel(data, now, expectedVersion !== undefined);

          let result: TDbUpdateResult;
          if (this.adapter.supportsNativePatch()) {
            // Native patch path: separate top-level ops; patcher handles nested ops internally
            const native = this._physicalPatch(data);
            // (a row with limits is told apart from a missing one: written alone, in order)
            if (limits) await flushBatch();
            else if (batch) {
              batch.push({
                filter: translatedFilter,
                patch: native.update,
                ops: native.ops,
                expectedVersion,
                opts: updateOpts[0],
              });
              continue;
            }
            result = await this.adapter.nativePatch(
              limits
                ? ({ $and: [translatedFilter, limits.within] } as FilterExpr)
                : translatedFilter,
              native.update,
              native.ops,
              expectedVersion,
              ...updateOpts,
            );
          } else {
            // Decompose flattens nested objects into dot-paths, preserving field ops verbatim.
            // A single separateFieldOps pass after flattening catches both top-level and nested ops.
            const { update: translatedUpdate, ops: translatedOps } = this._translatePatch(data);
            // With limits through `updateMany`: its filter is the WHERE of the
            // UPDATE itself. An `updateOne` may pick its row in a subquery
            // first, and a concurrent write could then pass the limit.
            const write = (update: Record<string, unknown>) =>
              limits
                ? this.adapter.updateMany(
                    { $and: [rowFilter, limits.within] } as FilterExpr,
                    update,
                    translatedOps,
                    ...updateOpts,
                  )
                : this.adapter.updateOne(
                    translatedFilter,
                    update,
                    translatedOps,
                    expectedVersion,
                    ...updateOpts,
                  );

            // Resolve array ops via read-modify-write if any __$ keys present
            const arrayOpsFields = getArrayOpsFields(translatedUpdate);
            if (arrayOpsFields.size > 0) {
              // Read-modify-write: two statements — always transactional (this
              // joins the write's own transaction; a single-statement write
              // opened none, so the pair gets one of its own). The read locks
              // the row where the adapter can.
              result = await this.adapter.withTransaction(async () => {
                const current = (await this.adapter.findOne(
                  this._arrayOpsRead({ filter: translatedFilter, controls: {} }),
                )) as Record<string, unknown> | null;
                const resolved = resolveArrayOps(
                  translatedUpdate,
                  current,
                  this as AtscriptDbTable,
                );
                return write(resolved);
              });
            } else {
              result = await write(translatedUpdate);
            }
          }
          if (limits && result.matchedCount === 0) {
            await this._refuseBeyond(rowFilter, limits, i, cloned.length);
          }
          modifiedCount += result.modifiedCount;
          matched[i] = result.matchedCount > 0;
          if (!matched[i] && _ownedBy?.strict?.[i]) throw concurrentChange(this.adapter);
        }
        await flushBatch();

        // Nested phases only for the rows the main patch matched.
        if (toPlans.length > 0) {
          await applyPatchNestedTo(toPlans, maxDepth, depth, matched);
        }
        const matchedOriginals = originals.filter((_, i) => matched[i]);

        // Phase 3: FROM relation patches
        if (matchedOriginals.length > 0) {
          await batchPatchNestedFrom(host, matchedOriginals, maxDepth, depth, nestedPlan);
        }

        // Phase 4: VIA relation patches
        if (matchedOriginals.length > 0) {
          await batchPatchNestedVia(host, matchedOriginals, maxDepth, depth, nestedPlan);
        }

        if (check) {
          await this._runWriteCheck(
            check,
            _action ?? "updateMany",
            this._writtenPkFilters(rowFilters, targets, matched),
          );
        }

        return { matchedCount: countTrue(matched) + batchMatched, modifiedCount };
      }),
    );
  }

  /**
   * Batch versioned touch: bumps the version of every listed
   * row by exactly one, each row guarded by its own expected version. This is
   * the batch fence — `updateMany(orFilter, {})` is not one (an empty patch is
   * a no-op and takes no lock).
   *
   * Each key carries the primary key field(s) (composite supported) plus the
   * version column and NOTHING else — a touch has no payload. Unique indexes
   * do not identify a touch key. Key values are normalized like a write's
   * (`@normalize.*`). `undefined`-valued properties are ignored,
   * like in every write payload. Empty `keys` → `{ 0, 0 }` without a statement.
   *
   * `require: 'all'` (default): a count over the whole key set runs FIRST;
   * a stale or missing row throws {@link CasMismatchError} before any write.
   * The bumps then run as `updateMany(orFilter, {})` chunks of at most
   * {@link TOUCH_MANY_CHUNK} keys inside one adapter transaction; a summed
   * `matchedCount` short of `keys.length` (a row moved between the count and
   * the bump) throws the same error — SQL engines roll every bump back. The
   * pre-count is therefore a deliberate double check on SQL: it is what makes
   * the guarantee hold on adapters whose `withTransaction` is a passthrough
   * (the memory adapter, a Mongo standalone topology) — there it covers the
   * common stale case and the residual race window is accepted.
   * `require: 'any'`: no pre-count, the honest summed result is returned.
   *
   * No `guard`, no `onWrite`; not exposed over HTTP.
   */
  public async touchMany(
    keys: Array<DbPatch<DataType>>,
    opts?: TTouchManyOptions,
  ): Promise<TDbUpdateResult> {
    this._ensureBuilt();
    this._assertInsertOnly("update");
    const versionField = this._meta.versionField;
    if (versionField === undefined) {
      throw invalidQuery("", "touchMany requires @db.column.version");
    }
    if (this._meta.versionToken) {
      throw notSupported(
        `touchMany increments a counter; "${versionField}" is a version token issued by the store`,
      );
    }
    if (keys.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const pkFields = this.primaryKeys;
    const seen = new Set<string>();
    const pairs: FilterExpr[] = [];
    for (const [i, raw] of (keys as Array<Record<string, unknown>>).entries()) {
      const key = this._normalizeRow(raw, "patch");
      const pair: Record<string, unknown> = {};
      for (const pk of pkFields) {
        const value = key[pk] ?? this._owned?.find(({ path }) => path === pk)?.value;
        if (value === undefined) {
          throw invalidQuery(`[${i}].${pk}`, `touchMany: each key must carry its "${pk}"`);
        }
        pair[pk] = value;
      }
      const version = key[versionField];
      if (typeof version !== "number" || !Number.isFinite(version)) {
        throw invalidQuery(
          `[${i}].${versionField}`,
          `touchMany: each key must carry its expected "${versionField}" (number)`,
        );
      }
      for (const [prop, value] of Object.entries(key)) {
        if (value !== undefined && prop !== versionField && !(prop in pair)) {
          throw invalidQuery(
            `[${i}].${prop}`,
            `touchMany: a touch carries no payload — keys hold the primary key and "${versionField}" only, got "${prop}"`,
          );
        }
      }
      const identity = JSON.stringify(pair);
      if (seen.has(identity)) {
        throw invalidQuery(`[${i}]`, `touchMany: duplicate key ${identity}`);
      }
      seen.add(identity);
      pair[versionField] = version;
      pairs.push(pair as FilterExpr);
    }

    const orFilter: FilterExpr = { $or: pairs };
    this._guardMutationFilter(orFilter);
    // Translate the pairs once; the count and every chunk reuse them.
    const translated = (
      this._fieldMapper.translateFilter(orFilter, this._meta) as { $or: FilterExpr[] }
    ).$or;
    const chunks: FilterExpr[] = [];
    for (let start = 0; start < translated.length; start += TOUCH_MANY_CHUNK) {
      chunks.push({ $or: translated.slice(start, start + TOUCH_MANY_CHUNK) });
    }
    const requireAll = (opts?.require ?? "all") === "all";

    if (requireAll) {
      let matched = 0;
      for (const filter of chunks) matched += await this.adapter.count({ filter, controls: {} });
      if (matched < keys.length) {
        throw new CasMismatchError(matched, keys.length);
      }
    }

    // A touch writes the row: `@db.onUpdate.now` / `@db.onUpdate.inc` move
    // with the version.
    const stamps: Record<string, unknown> = {};
    this._stampTopLevel(stamps, Date.now(), true);
    const { update, ops } = isEmptyObject(stamps)
      ? { update: stamps, ops: undefined }
      : this._translatePatch(stamps);

    return this.adapter.withTransaction(async () => {
      let matchedCount = 0;
      let modifiedCount = 0;
      for (const chunk of chunks) {
        // Direct adapter call: an empty patch on a versioned table renders
        // exactly `SET version = version + 1` (Mongo: `$inc`); the table's
        // own `updateMany` short-circuits empty patches on purpose.
        // No TDbUpdateOptions — a touch always bumps.
        const result = await this.adapter.updateMany(chunk, update, ops);
        matchedCount += result.matchedCount;
        modifiedCount += result.modifiedCount;
      }
      if (requireAll && matchedCount !== keys.length) {
        throw new CasMismatchError(matchedCount, keys.length);
      }
      return { matchedCount, modifiedCount };
    });
  }

  /**
   * Deletes a single record by any type-compatible identifier — primary key
   * or single-field unique index. Uses the same resolution logic as `findById`:
   * the id addresses exactly ONE row, primary key first (see
   * {@link resolveRowFilter}); an id that could name several rows is pinned
   * inside the transaction, so the guard, the cascade and the delete all see
   * the same row. Without a guard or a core cascade, outside a caller's
   * transaction, such an id is first deleted by the primary
   * key alone — a row with that key is the row `findById` returns — in one
   * statement; only when that deletes nothing is the id pinned.
   *
   * When the adapter does not support native foreign keys (e.g. MongoDB),
   * cascade and setNull actions are applied before the delete.
   *
   * `opts.guard` runs inside the transaction once the id has
   * resolved to a filter, before cascade / delete — see {@link TDeleteOptions}.
   * `opts.scope` is a row scope: an ambiguous id is pinned
   * among in-scope rows only (see {@link TRowResolveOptions}) and the delete
   * — guard `current()` and cascade included — targets the row only while it
   * matches the scope, so an out-of-scope row answers `{ deletedCount: 0 }`
   * exactly like a missing one.
   * An id that resolves to no filter answers `{ deletedCount: 0 }` without
   * calling the guard.
   */
  public async deleteOne(
    id: IdType | DbRowKey<OwnProps> | { toHexString(): string },
    opts?: TDeleteOptions<DataType>,
  ): Promise<TDbDeleteResult> {
    this._ensureBuilt();
    this._assertInsertOnly("deleteOne");
    const candidates = this._idCandidates(id, opts);
    if (candidates.length === 0) {
      return { deletedCount: 0 };
    }
    const guard = opts?.guard;
    const needsCascade = this._integrity.needsCascade(this._cascadeResolver, this.tableName);
    const run = async (): Promise<TDbDeleteResult> => {
      const pinned = (await this._pinIdCandidates(candidates, opts?.scope))!;
      const filter = this._andScope(pinned, opts?.scope);
      const translated = this._fieldMapper.translateFilter(filter, this._meta);
      if (guard) {
        await guard(new RemoveGuardContext<DataType>(id, filter, this as AtscriptDbTable));
      }
      if (needsCascade) {
        const pin = await this._integrity.cascadeBeforeDelete(
          filter,
          this.tableName,
          this._meta,
          this._cascadeResolver!,
          (f) => this._fieldMapper.translateFilter(f, this._meta),
          this.adapter,
        );
        // Delete the row the cascade ran for, by key — the scope may read
        // data the cascade just changed (a `$some` over a cascaded child).
        if (pin) {
          return pin.length > 0 ? this.adapter.deleteOne(pin[0]) : { deletedCount: 0 };
        }
      }
      return this.adapter.deleteOne(translated);
    };
    /** One DELETE by `filter` under the scope — no read, no transaction. */
    const deleteBy = (filter: FilterExpr) =>
      this.adapter.deleteOne(
        this._fieldMapper.translateFilter(this._andScope(filter, opts?.scope), this._meta),
      );
    return remapDeleteFkViolation(this.tableName, async () => {
      if (guard || needsCascade) return this.adapter.withTransaction(run);
      const first = candidates[0]!;
      if (candidates.length === 1) return deleteBy(first);
      // Key first — not inside a caller's transaction, where a DELETE that
      // misses can still hold locks until it commits (MySQL gap locks).
      if (
        !this.adapter.isInTransaction() &&
        this._isPkFilter(first) &&
        this._mayBeStoredPk(first)
      ) {
        const result = await deleteBy(first);
        if (result.deletedCount > 0) return result;
      }
      // Otherwise pin in a transaction (a row given the key meanwhile still wins there).
      return this.adapter.withTransaction(run);
    });
  }

  // ── Batch operations ──────────────────────────────────────────────────────

  /**
   * Patches every row matching `filter` with `data` (own fields only — no
   * relations, no `$cas`). The payload is validated in `patch`
   * mode, exactly like {@link updateOne}: a type mismatch, `null` on a
   * non-nullable field, `@meta.required` or `@expect.*` failures throw a
   * `ValidatorError` before any statement runs.
   *
   * `opts.limit` bounds the write to the first `limit` matching
   * rows in `opts.sort` order (default: primary key ascending; the primary key
   * always breaks ties). Loop until `matchedCount === 0` to process every
   * match in batches. Not exposed over HTTP.
   *
   * The array operators `$insert`, `$upsert`, `$update` and `$remove`
   * apply to each matched row's own stored array: every row ends
   * with the array `updateOne` gives it. MongoDB applies them in its update
   * statement; the other adapters read the matched rows and write them one
   * by one, by primary key, in one transaction (a table without a primary
   * key throws `INVALID_QUERY` there).
   */
  public async updateMany(
    filter: MutationFilter<FlatType, NavType>,
    data: DbPatch<DataType>,
    opts?: TBulkWriteOptions<FlatType>,
  ): Promise<TDbUpdateResult> {
    this._ensureBuilt();
    this._assertInsertOnly("update");
    this._guardMutationFilter(filter as FilterExpr);
    const bound = this._writeBound(filter as FilterExpr, opts);
    const dataCopy = this._normalizeRow(_cloneWritePayload(data), "patch");
    // updateMany never CAS-checks (locked decision row 2): a single
    // expectedVersion cannot sensibly match N rows with different versions
    // — use bulkUpdate with per-row $cas instead. The auto-bump still
    // happens inside the adapter on every versioned UPDATE, unless the patch
    // writes only `@db.column.version.exempt` fields. Reject $cas
    // here so callers fail loud instead of silently losing the predicate.
    if ("$cas" in dataCopy) {
      throw invalidQuery(
        "$cas",
        "$cas is not supported on updateMany — use bulkUpdate with per-row $cas " +
          "for version-locked batch updates",
      );
    }
    this._rejectNavWrite(dataCopy, "updateMany");
    const serverWrite = opts === SERVER_WRITE;
    if (!serverWrite) this._gateUnwritable([dataCopy], "update");
    this._ownRows([dataCopy], "patch");
    if (!serverWrite) this._keepOwner(dataCopy);
    const now = Date.now();
    this._stampOnUpdate(dataCopy, now, false, serverWrite);
    // A cascade names a foreign key inside an object by its path, as a
    // decomposed patch does — no key the validator knows.
    const checked = serverWrite ? withoutDottedKeys(dataCopy) : dataCopy;
    validateBatch(this.getValidator("bulkUpdate"), [checked], {
      mode: "patch",
      flatMap: this.flatMap,
      navFields: this._meta.navFields,
    });
    await this._validateForeignKeys([dataCopy], true);
    await this._assertSecretsStored(dataCopy, filter as FilterExpr);
    this._meta.stripDerived(dataCopy);
    const versionColumn = this.versionColumn;
    if (versionColumn !== undefined) {
      assertNoVersionWrites(dataCopy, versionColumn);
    }
    // Drop what has no storage, then encrypt @db.encrypted fields — BEFORE
    // decomposition, so the patch carries envelope strings; operator objects on
    // encrypted fields are rejected.
    await this._toStored([dataCopy], "patch");
    // Version-exempt patch: decided on the logical payload,
    // before decomposition (keys only — encryption does not change them).
    const keepVersion =
      versionColumn !== undefined && isVersionExemptPatch(dataCopy, this as AtscriptDbTable);
    const limits = this._opLimits(dataCopy);
    // An empty patch stays a no-op (below) — no update time without a write.
    if (!this._writesNothing(dataCopy)) this._stampTopLevel(dataCopy, now);
    const { update, ops } = this._translatePatch(dataCopy);
    // `$insert` / `$upsert` / `$update` / `$remove` need each row's stored
    // array (`$replace` is a plain set by now): applied to each row's own. A native-patch
    // adapter also takes there every write of a field inside an embedded
    // object, which a classic update cannot create under an object stored as
    // `null` — a nested `$replace` included; a top-level one
    // is a plain set of the array.
    const arrayOps = getArrayOpsFields(update);
    if (
      arrayOps.size > 0 ||
      (this.adapter.supportsNativePatch() && writesInsideObjects(update, ops))
    ) {
      return this._normalizeWrite(() =>
        this._updateManyArrayOps(filter as FilterExpr, bound, dataCopy, {
          update,
          ops,
          arrayOps,
          keepVersion,
          limits,
        }),
      );
    }
    const translatedFilter =
      bound?.query.filter ?? this._fieldMapper.translateFilter(filter as FilterExpr, this._meta);
    // Empty patch: nothing to SET (an empty SET list is a SQL syntax error) and
    // a bulk no-op must not bump versions — report the honest match count only.
    if (ops === undefined && isEmptyObject(update)) {
      const matchedCount = await this.adapter.count({ filter: translatedFilter, controls: {} });
      return {
        matchedCount: bound ? Math.min(matchedCount, bound.writeLimit.limit) : matchedCount,
        modifiedCount: 0,
      };
    }
    if (limits) {
      const write = (f: FilterExpr) =>
        this._updateWithin(f, limits, (within) =>
          this.adapter.updateMany(within, update, ops, ...updateOptsArg(keepVersion)),
        );
      return this._normalizeWrite(() =>
        this.adapter.withTransaction(() =>
          bound
            ? this._runBounded(this._lockedPick(bound), UPDATE_RESULT, write, false)
            : write(translatedFilter),
        ),
      );
    }
    return this._normalizeWrite(() => {
      if (!bound) {
        return this.adapter.updateMany(
          translatedFilter,
          update,
          ops,
          ...updateOptsArg(keepVersion),
        );
      }
      return this._runBounded(bound, UPDATE_RESULT, (f, limit) =>
        this.adapter.updateMany(f, update, ops, ...updateOptsArg(keepVersion, limit)),
      );
    });
  }

  /**
   * `updateMany` whose patch carries `$insert` / `$upsert` / `$update` /
   * `$remove`: every matched row gets the array `updateOne`
   * gives it.
   *
   * An adapter with `nativePatchMany` gets the patch as `nativePatch` does,
   * once — per batch of picked keys for a bounded write. Otherwise the keys
   * of the matched rows are read first (in primary-key order, a bounded
   * write's in its sort order), locked where the adapter takes row locks, so
   * the set is judged once, before any write, as one statement judges it.
   * Per batch of keys the rows' operator
   * columns are read, and each row is written by its primary key: the
   * operators resolved against its own arrays — or, on a native-patch adapter
   * without `nativePatchMany`, the patch through `nativePatch`. All in one
   * transaction (the caller's when one is open).
   */
  private async _updateManyArrayOps(
    filter: FilterExpr,
    bound: TWriteBound | undefined,
    data: Record<string, unknown>,
    patch: TPhysicalPatch & {
      arrayOps: Set<string>;
      keepVersion: boolean;
      limits: TOpLimits | undefined;
    },
  ): Promise<TDbUpdateResult> {
    const adapter = this.adapter;
    const opts = updateOptsArg(patch.keepVersion);
    const native = adapter.supportsNativePatch() ? this._nativePatchArgs(data) : undefined;
    const many = adapter.nativePatchMany?.bind(adapter);
    if (native && many) {
      const apply = (f: FilterExpr) => many(f, native.update, native.ops, ...opts);
      const write = (f: FilterExpr) =>
        patch.limits ? this._updateWithin(f, patch.limits, apply) : apply(f);
      const run = () =>
        bound
          ? this._runBounded(bound, UPDATE_RESULT, write, false)
          : write(this._fieldMapper.translateFilter(filter, this._meta));
      return patch.limits ? adapter.withTransaction(run) : run();
    }

    const pk = this._meta.primaryKeys;
    // The logical paths of the operator columns
    const arrayPaths = [...patch.arrayOps].map(
      (column) => this._meta.leafByPhysical.get(column)?.path ?? column,
    );
    if (pk.length === 0) {
      // Every operator field — or the patch, when only `$replace` shows it
      const paths = arrayPaths.length > 0 ? arrayPaths : [""];
      throw new DbError(
        "INVALID_QUERY",
        paths.map((path) => ({
          path,
          message:
            "updateMany applies array patch operators row by row, by primary key — this table has none; patch each row with updateOne or bulkUpdate",
        })),
      );
    }
    const pkColumns = pk.map((field) => this._meta.physicalPath(field));
    const rowControls = this._fieldMapper.translateQuery(
      { filter: {}, controls: { $select: native ? [...pk] : [...pk, ...arrayPaths] } } as Uniquery,
      this._meta,
    ).controls;
    const writeRow: (key: FilterExpr, row: Record<string, unknown>) => Promise<TDbUpdateResult> =
      native
        ? (key) => adapter.nativePatch(key, native.update, native.ops, undefined, ...opts)
        : (key, row) =>
            adapter.updateMany(
              key,
              resolveArrayOps(patch.update, row, this as AtscriptDbTable),
              patch.ops,
              ...opts,
            );
    // The rows of one batch of picked keys, each written by its primary key
    const writeRows = async (keys: FilterExpr): Promise<TDbUpdateResult> => {
      let out = UPDATE_RESULT.none();
      // A locking read too: under REPEATABLE READ (MySQL) a plain read
      // returns the caller's snapshot — arrays older than the picked rows'
      // and no row that started to match after it — while a locking read
      // returns what was locked
      const read = this._arrayOpsRead({ filter: keys, controls: rowControls });
      for (const row of await adapter.findMany(read)) {
        const key = Object.fromEntries(pkColumns.map((column) => [column, row[column]]));
        out = UPDATE_RESULT.add(out, await writeRow(key as FilterExpr, row));
      }
      return out;
    };
    const writeBatch = (keys: FilterExpr) =>
      patch.limits ? this._updateWithin(keys, patch.limits, writeRows) : writeRows(keys);
    return adapter.withTransaction(async () => {
      if (bound) {
        return this._runBounded(this._lockedPick(bound), UPDATE_RESULT, writeBatch, false);
      }
      const pick = this._fieldMapper.translateQuery(
        {
          filter,
          controls: { $sort: Object.fromEntries(pk.map((field) => [field, 1])), $select: [...pk] },
        } as Uniquery,
        this._meta,
      );
      const rows = await adapter.findMany(this._arrayOpsRead(pick));
      let out = UPDATE_RESULT.none();
      for (const keys of pinByPrimaryKey(rows, pkColumns)) {
        out = UPDATE_RESULT.add(out, await writeBatch(keys));
      }
      return out;
    });
  }

  /**
   * `query` as a read of an array-operator read-modify-write (`updateOne` /
   * `bulkUpdate` reading the row, `updateMany` picking its rows and reading
   * their arrays): row-locked (`FOR UPDATE`) where the adapter
   * takes row locks, so a concurrent patch of the same row waits instead of
   * being overwritten, and the read sees the latest committed row, not an
   * older snapshot of the caller's transaction. Always called inside the
   * write's transaction.
   */
  private _arrayOpsRead(query: DbQuery): DbQuery {
    return this.adapter.supportsReadLocks() ? { ...query, lock: ARRAY_OPS_LOCK } : query;
  }

  /** `bound` with its picked rows locked ({@link _arrayOpsRead}). */
  private _lockedPick(bound: TWriteBound): TWriteBound {
    return { ...bound, query: this._arrayOpsRead(bound.query) };
  }

  /** The limits of the field operators in the logical patch `data`, their filters in physical names. */
  private _opLimits(data: Record<string, unknown>): TOpLimits | undefined {
    const limits = opLimitsOf(data, this.flatMap, this._meta.mergePaths);
    if (!limits) return undefined;
    const physical = (filter: FilterExpr) => this._fieldMapper.translateFilter(filter, this._meta);
    return { ...limits, within: physical(limits.within), beyond: physical(limits.beyond) };
  }

  /**
   * Writes the rows of `filter` with field operators on fields that have
   * limits, inside a transaction. A row that would leave them refuses the
   * call before anything is written. `write` gets the filter of the rows that
   * stay inside, so a row changed meanwhile never passes a limit: it is left
   * out, and the call fails as a concurrent change.
   */
  private async _updateWithin(
    filter: FilterExpr,
    limits: TOpLimits,
    write: (filter: FilterExpr) => Promise<TDbUpdateResult>,
  ): Promise<TDbUpdateResult> {
    const beyond = { $and: [filter, limits.beyond] } as FilterExpr;
    const matching = await this.adapter.count({ filter, controls: {} });
    await this._refuseBeyond(beyond, limits);
    const result = await write({ $and: [filter, limits.within] } as FilterExpr);
    if (result.matchedCount < matching && (await this._storedOperands(beyond, limits))) {
      throw concurrentChange(this.adapter);
    }
    return result;
  }

  /**
   * Refuses a write whose field operators leave their limits on the stored
   * row that `filter` finds — with the path, the limit and the own text of the
   * plain value's error, for item `i` of `of`. Nothing happens when no row is found. A row
   * that is inside the limits by now changed since the write missed it.
   */
  private async _refuseBeyond(filter: FilterExpr, limits: TOpLimits, i = 0, of = 1): Promise<void> {
    const row = await this._storedOperands(filter, limits);
    if (!row) return;
    const items: Array<Record<string, unknown>> = Array.from({ length: of }, () => ({}));
    items[i] = limits.resultsFor(row);
    try {
      validateBatch(this.getValidator("bulkUpdate"), items, this._validationCtx("patch"));
    } catch (error) {
      throw error instanceof ValidatorError ? withoutResult(error) : error;
    }
    throw concurrentChange(this.adapter);
  }

  /** The fields of `limits` in the first stored row of `filter`, as it is now (not in an older snapshot). */
  private async _storedOperands(
    filter: FilterExpr,
    limits: TOpLimits,
  ): Promise<Record<string, unknown> | null> {
    const { controls } = this._fieldMapper.translateQuery(
      { filter: {}, controls: { $select: limits.paths } } as Uniquery,
      this._meta,
    );
    const row = await this.adapter.withTransaction(() =>
      this.adapter.findOne(this._arrayOpsRead({ filter, controls })),
    );
    return row && this._fieldMapper.reconstructFromRead(row, this._meta);
  }

  /**
   * A logical patch as `nativePatch` gets it ({@link _physicalPatch}), with
   * the primary-key fields left out (as the decomposition leaves them out of
   * a non-native patch).
   */
  private _nativePatchArgs(data: Record<string, unknown>): TPhysicalPatch {
    const patch = { ...data };
    for (const field of this._meta.primaryKeys) delete patch[field];
    return this._physicalPatch(patch);
  }

  /**
   * Replaces the own fields of every row matching `filter` with `data`. The
   * payload is validated in `replace` mode — every required
   * field must be present — except the primary key, which the filter
   * replaces as a row picker. The types do not know which field is the key,
   * so they ask for none.
   */
  public async replaceMany(
    filter: MutationFilter<FlatType, NavType>,
    data: DbInsert<DataType, NavType>,
  ): Promise<TDbUpdateResult> {
    this._ensureBuilt();
    this._assertInsertOnly("update");
    this._guardMutationFilter(filter as FilterExpr);
    const dataCopy = this._normalizeRow(_cloneWritePayload(data), "replace");
    this._rejectNavWrite(dataCopy, "replaceMany");
    this._gateUnwritable([dataCopy], "update");
    if (!isEmptyObject(dataCopy)) this._ownRows([dataCopy], "row");
    // (an empty record writes nothing, below)
    if (!isEmptyObject(dataCopy)) this._stampOnUpdate(dataCopy, Date.now(), true);
    validateBatch(this.getValidator("bulkReplace"), [dataCopy], {
      mode: "replace",
      navFields: this._meta.navFields,
      keyless: true,
    });
    this._assertRequiredFks([dataCopy], "replace", this.primaryKeys);
    await this._validateForeignKeys([dataCopy]);
    const versionColumn = this.versionColumn;
    if (versionColumn !== undefined) {
      assertNoVersionWrites(dataCopy, versionColumn);
    }
    await this._toStored([dataCopy], "write");
    const named = this._withNamedOwner({}, dataCopy);
    const translated = this._fieldMapper.translateFilter(
      isEmptyObject(named) ? (filter as FilterExpr) : ({ $and: [named, filter] } as FilterExpr),
      this._meta,
    );
    const row = this._prepareReplaceMany(dataCopy);
    if (isEmptyObject(row)) {
      const matchedCount = await this.adapter.count({ filter: translated, controls: {} });
      return { matchedCount, modifiedCount: 0 };
    }
    return this._normalizeWrite(() => this.adapter.replaceMany(translated, row));
  }

  /**
   * A `replaceMany` row: a field `data` leaves out keeps each row's value, an object like a plain
   * column — flattening writes NULL into the columns of an absent object.
   */
  private _prepareReplaceMany(data: Record<string, unknown>): Record<string, unknown> {
    const omitted = this._meta.nestedObjects
      ? []
      : [...this._meta.flattenedParents].filter((p) => !p.includes(".") && data[p] === undefined);
    const prepared = this._prepareReplace(data);
    for (const { path, physicalName } of this._meta.storedDescriptors) {
      if (omitted.some((parent) => path.startsWith(`${parent}.`))) delete prepared[physicalName];
    }
    return prepared;
  }

  /** The {@link planKeep} of a replace's `keep` option — refused on an adapter that cannot keep a field. */
  private _keepPlan(fields: readonly string[]): TKeepPlan | undefined {
    const plan = planKeep(this._meta, fields);
    if (plan && !this.adapter.supportsReplaceKeep()) {
      throw notSupported(
        `The ${this.adapter.constructor.name} adapter cannot leave fields of a replaced row as stored — use an update (PATCH) instead of a replace`,
        "keep",
      );
    }
    return plan;
  }

  /** {@link keptFieldsOf} of a row whose nested TO objects have not set their foreign keys yet. */
  private _keptOf(keep: TKeepPlan, row: Record<string, unknown>): string[] {
    const set = this._toRelations().filter(({ navField }) => isPlainObject(row[navField]));
    return keptFieldsOf(keep, row).filter((path) => !set.some(({ fks }) => fks.includes(path)));
  }

  /**
   * A replace row as the adapter gets it: without its insert-only columns
   * (every column of a `@db.writable.create` field — a default the replace
   * filled, the key it found the row by, a guard's value — and the NULLs the
   * flattening writes for an absent object's columns), so the row keeps its
   * stored values.
   */
  private _prepareReplace(data: Record<string, unknown>): Record<string, unknown> {
    const prepared = this._fieldMapper.prepareForWrite(data, this._meta, this.adapter);
    const insertOnly = (this._onceForWrites.insertOnlyColumns ??= this._meta.storedDescriptors
      .filter((fd) => fd.insertOnly)
      .map((fd) => fd.physicalName));
    for (const column of insertOnly) delete prepared[column];
    return prepared;
  }

  /**
   * Deletes every row matching `filter` (application-level cascades run first
   * where the adapter has no native foreign keys).
   *
   * `opts.limit` bounds the delete to the first `limit`
   * matching rows in `opts.sort` order (default: primary key ascending; the
   * primary key always breaks ties) — for retention sweeps that keep each
   * statement small. Loop until `deletedCount === 0`, not until it is below
   * `limit`: a concurrent writer can make one round delete fewer rows while
   * matches remain. Not exposed over HTTP.
   */
  public async deleteMany(
    filter: MutationFilter<FlatType, NavType>,
    opts?: TBulkWriteOptions<FlatType>,
  ): Promise<TDbDeleteResult> {
    this._ensureBuilt();
    this._assertInsertOnly("deleteMany");
    this._guardMutationFilter(filter as FilterExpr);
    const bound = this._writeBound(filter as FilterExpr, opts);
    const translate = (f: FilterExpr) => this._fieldMapper.translateFilter(f, this._meta);
    if (this._integrity.needsCascade(this._cascadeResolver, this.tableName)) {
      return remapDeleteFkViolation(this.tableName, () =>
        this.adapter.withTransaction(async () => {
          if (!bound) return this._cascadeDelete(filter as FilterExpr, translate);
          // Pin the keys first: the cascade and the delete act on exactly them.
          return this._runBounded(
            bound,
            DELETE_RESULT,
            (f) => this._cascadeDelete(f, (pinned) => pinned),
            false,
          );
        }),
      );
    }
    return remapDeleteFkViolation(this.tableName, () =>
      bound
        ? this._runBounded(bound, DELETE_RESULT, (f, limit) =>
            limit ? this.adapter.deleteMany(f, { limit }) : this.adapter.deleteMany(f),
          )
        : this.adapter.deleteMany(translate(filter as FilterExpr)),
    );
  }

  /**
   * Runs a bounded write. `native` (default: `supportsWriteLimit()`) hands
   * `write` the physical filter and the bound; otherwise the primary keys of
   * the picked rows are read first and `write` gets `filter AND keys` per
   * key batch (no bound) — a pick that finds nothing writes nothing.
   *
   * When the write affected no rows although a row still matches — a
   * concurrent transaction deleted or changed the picked rows between the
   * pick and the write — it runs again, at most
   * {@link BOUNDED_WRITE_RETRIES} more times; an emulated write's next pick
   * is that check. Rows still matching after the last attempt throw a
   * retryable `SERIALIZATION_FAILURE`. So `0` means nothing matched (a loop
   * until `0` cannot stop early); fewer than `limit` stays possible.
   * A native write whose adapter reports `writeLimitIsAtomic()` is never
   * re-checked.
   */
  private async _runBounded<R>(
    bound: TWriteBound,
    result: TBoundedResult<R>,
    write: (filter: FilterExpr, limit?: TDbWriteLimit) => Promise<R>,
    native = this.adapter.supportsWriteLimit(),
  ): Promise<R> {
    const atomic = native && this.adapter.writeLimitIsAtomic();
    const filter = bound.query.filter;
    const pkColumns = this._meta.primaryKeys.map((field) => this._meta.physicalPath(field));
    for (let attempt = 0; ; attempt++) {
      let out: R;
      if (native) {
        out = await write(filter, bound.writeLimit);
      } else {
        const rows = await this.adapter.findMany(bound.query);
        if (rows.length === 0) return result.none();
        out = result.none();
        for (const keys of pinByPrimaryKey(rows, pkColumns)) {
          out = result.add(out, await write({ $and: [filter, keys] }));
        }
      }
      if (atomic || result.affected(out) > 0) return out;
      const last = attempt === BOUNDED_WRITE_RETRIES;
      if (native || last) {
        if (!(await this._boundStillMatches(bound))) return out;
        if (last) throw boundedWriteContention();
      }
    }
  }

  /** Whether any row still matches a bounded write's filter (a one-row key read). */
  private async _boundStillMatches(bound: TWriteBound): Promise<boolean> {
    const { $sort: _sort, $nulls: _nulls, ...controls } = bound.query.controls;
    const probe = await this.adapter.findMany({
      ...bound.query,
      controls: { ...controls, $limit: 1 },
    });
    return probe.length > 0;
  }

  /**
   * Application-level cascade, then the delete. `translate` maps `filter` to
   * the adapter's physical filter (identity for an already-physical one).
   */
  private async _cascadeDelete(
    filter: FilterExpr,
    translate: (f: FilterExpr) => FilterExpr,
  ): Promise<TDbDeleteResult> {
    const pin = await this._integrity.cascadeBeforeDelete(
      filter,
      this.tableName,
      this._meta,
      this._cascadeResolver!,
      translate,
      this.adapter,
    );
    if (pin) {
      // Delete exactly the rows the cascade ran for (pinned by key):
      // re-evaluating `filter` now could miss rows whose match depended
      // on children the cascade just deleted or nulled.
      let deletedCount = 0;
      for (const batch of pin) {
        deletedCount += (await this.adapter.deleteMany(batch)).deletedCount;
      }
      return { deletedCount };
    }
    return this.adapter.deleteMany(translate(filter));
  }

  /**
   * Validates `opts` of a bounded `updateMany` / `deleteMany` and returns the
   * translated read of the rows it picks (filter, order with the primary-key
   * tie-breaker, `limit`, primary-key projection), or `undefined` when the
   * write is unbounded.
   */
  private _writeBound(
    filter: FilterExpr,
    opts: TBulkWriteOptions<any> | undefined,
  ): TWriteBound | undefined {
    if (opts?.limit === undefined) {
      if (opts?.sort !== undefined)
        throw invalidQuery("sort", "sort applies to a bounded write only — set limit");
      return undefined;
    }
    const limit = opts.limit;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
      throw invalidQuery("limit", `limit must be a positive integer, got ${String(limit)}`);
    }
    const pk = this._meta.primaryKeys;
    if (pk.length === 0) {
      throw invalidQuery("limit", "a bounded write needs a primary key to order and pin its rows");
    }
    let sort: Record<string, 1 | -1>;
    if (opts.sort !== undefined && Object.keys(opts.sort).length > 0) {
      sort = {};
      for (const [field, dir] of Object.entries(opts.sort)) {
        if (dir !== 1 && dir !== -1)
          throw invalidQuery(`sort.${field}`, "sort direction must be 1 or -1");
        sort[field] = dir;
      }
      guardPaths(this._meta, this.adapter, { controls: { $sort: sort } });
    } else {
      sort = Object.fromEntries(pk.map((field) => [field, 1 as const]));
    }
    const query = this._fieldMapper.translateQuery(
      this._withStableSort({
        filter,
        controls: { $sort: sort, $limit: limit, $select: [...pk] },
      } as Uniquery),
      this._meta,
    );
    const writeLimit: TDbWriteLimit = {
      limit,
      sort: query.controls.$sort as Record<string, 1 | -1>,
    };
    if (query.controls.$nulls) writeLimit.nulls = query.controls.$nulls;
    return { query, writeLimit };
  }

  /** `updateMany` / `replaceMany` write the table's own fields only. */
  private _rejectNavWrite(data: Record<string, unknown>, method: string): void {
    for (const navField of this._meta.navFields) {
      if (data[navField] !== undefined) {
        throw invalidQuery(
          navField,
          `${method} writes the table's own fields only — write relations through the keyed methods (updateOne / bulkUpdate / replaceOne / bulkReplace)`,
        );
      }
    }
  }

  /**
   * A logical patch → the adapter's physical `{ update, ops }`: nested
   * merge-strategy objects decomposed into dot-paths (so nested field ops are
   * caught), field ops separated, keys translated.
   */
  private _translatePatch(data: Record<string, unknown>): TPhysicalPatch {
    return this._physicalPatch(decomposePatch(data, this as AtscriptDbTable));
  }

  /**
   * `patch` → the adapter's physical `{ update, ops }`: its top-level field
   * ops separated (taken out of `patch`), keys translated — what
   * `nativePatch` gets as is.
   */
  private _physicalPatch(patch: Record<string, unknown>): TPhysicalPatch {
    const ops = separateFieldOps(patch);
    return {
      update: this._fieldMapper.translatePatchKeys(patch, this._meta),
      ops: ops ? this._fieldMapper.translateOpsKeys(ops, this._meta) : undefined,
    };
  }

  // ── Schema operations ─────────────────────────────────────────────────────

  /**
   * Synchronizes indexes between Atscript definitions and the database.
   */
  public async syncIndexes(): Promise<void> {
    this._ensureBuilt();
    await this.adapter.syncIndexes();
  }

  /**
   * Ensures the table/collection exists in the database.
   */
  public async ensureTable(): Promise<void> {
    this._ensureBuilt();
    return this.adapter.ensureTable();
  }

  // ── Internal: write preparation ───────────────────────────────────────────

  /** Engine-agnostic guard for user-supplied mutation filters (updateMany/deleteMany/…). */
  protected _guardMutationFilter(filter: FilterExpr): void {
    // Encrypted / geo checks first so `ENC_FIELD_*` codes keep firing, then the
    // path guard: a JSON-descendant or unknown path must never reach the driver.
    guardFilter(this._meta, this.adapter, filter);
    // Relational predicates in a mutation filter need the adapter's write mode.
    guardPaths(this._meta, this.adapter, { filter }, false, relGuardState(true));
  }

  /**
   * `ignored`: the `@db.ignore` (and host-computed) paths, navigation fields
   * aside. `merged`: the merge-strategy objects no replaced object is around,
   * inner ones first — one given empty in a patch writes nothing.
   */
  private _unstoredPaths(): { ignored: readonly string[][]; merged: readonly string[][] } {
    let paths = this._onceForWrites.unstoredPaths;
    if (!paths) {
      const { ignoredFields, navFields, mergePaths } = this._meta;
      const merged = [...mergePaths].filter((path) => {
        for (let at = path.indexOf("."); at !== -1; at = path.indexOf(".", at + 1)) {
          if (!mergePaths.has(path.slice(0, at))) return false;
        }
        return true;
      });
      this._onceForWrites.unstoredPaths = paths = {
        ignored: [...ignoredFields]
          .filter((path) => !navFields.has(path))
          .map((path) => path.split(".")),
        merged: merged.map((path) => path.split(".")).toSorted((a, b) => b.length - a.length),
      };
    }
    return paths;
  }

  /**
   * The last step on validated rows before they are mapped to storage: what
   * has no storage is dropped — every `@db.ignore` path, inside objects,
   * arrays and array operators too, and a merge-strategy object a patch gives
   * empty (or leaves empty here) — and `@db.encrypted` values are encrypted.
   * Rows are changed in place, the objects inside them copied.
   */
  private async _toStored(
    rows: Array<Record<string, unknown>>,
    mode: "write" | "patch",
  ): Promise<void> {
    const { ignored, merged } = this._unstoredPaths();
    for (const path of ignored) for (const row of rows) dropPath(row, path);
    if (mode === "patch") {
      for (const path of merged) for (const row of rows) dropPath(row, path, isEmptyPlainObject);
    }
    await this._encryptItems(rows, mode);
  }

  /**
   * Encrypts `@db.encrypted` field values in place on (already validated)
   * write payloads ({@link _toStored}) — between validation and `prepareForWrite`, so adapters
   * only ever see envelope strings.
   *
   * Parent objects along an encrypted path are shallow-cloned before
   * mutation so caller-shared nested objects are never modified.
   *
   * In `patch` mode, operator objects (`$inc`, `$insert`, …) targeting an
   * encrypted field are rejected with `ENC_FIELD_PATCH_OP` — ciphertext is
   * opaque; only plain re-assignment (which re-encrypts) is allowed.
   */
  protected async _encryptItems(
    items: Array<Record<string, unknown>>,
    mode: "write" | "patch",
  ): Promise<void> {
    const enc = this._encryption;
    if (this._meta.encryptedFields.size === 0 || !enc) {
      return;
    }
    for (const item of items) {
      for (const { path, segments, leaf } of this._encryptedPaths) {
        const parent = this._walkToLeafParent(item, segments, true);
        if (!parent) {
          continue;
        }
        const value = parent[leaf];
        if (value === undefined || value === null) {
          continue;
        }
        if (mode === "patch" && _hasOperatorKeys(value)) {
          throw new DbError("ENC_FIELD_PATCH_OP", [
            {
              path,
              message:
                `Operator patch ops are not allowed on encrypted field "${path}" — ` +
                `assign a plain value instead (it re-encrypts)`,
            },
          ]);
        }
        parent[leaf] = await enc.encrypt(value);
      }
    }
  }

  /**
   * The record filter a guard's `current(i)` reads its pre-image by: `null`
   * when the row has no identifying key (e.g. an auto-increment insert) or
   * the key cannot be resolved — never throws for a missing key. Identified
   * exactly like the write itself (primary key first, then a unique index),
   * so it is always the row the write targets.
   * @internal
   */
  _recordFilterOrNull(row: unknown, opts?: TIdResolveOptions): FilterExpr | null {
    if (!row || typeof row !== "object") return null;
    try {
      return this._extractRecordFilter(row as Record<string, unknown>, opts);
    } catch {
      return null;
    }
  }

  // ── Internal: write targets, post-write check + nested gating ───────────────

  /**
   * Each item's record filter (see {@link _extractRecordFilter}). A nested
   * FROM re-entry (`_ownedBy`) also pins the child's foreign key to its
   * parent, so the write never touches a child of another parent.
   */
  private _rowFilters(
    items: Array<Record<string, unknown>>,
    opts: TWriteOptions<DataType> | undefined,
  ): FilterExpr[] {
    const owner = (opts as TInternalWriteOptions<DataType> | undefined)?._ownedBy?.field;
    return items.map((item) => {
      const filter =
        (opts as unknown) === SERVER_WRITE
          ? this._identifyingFilter(item, opts)
          : this._extractRecordFilter(item, opts);
      return owner === undefined || item[owner] === undefined
        ? filter
        : { ...filter, [owner]: this._prepareFilterValue(owner, item[owner]) };
    });
  }

  /**
   * `rows` as their validator knows them: without what the store adds to a row it reads (the
   * `_id` of a MongoDB model that does not declare it), which only names the row in a write.
   */
  private _withoutInjected(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    const { injectedFields } = this._meta;
    if (!rows.some((row) => injectedFields.some((field) => field in row))) return rows;
    return rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !injectedFields.includes(key))),
    );
  }

  /**
   * Whether a `*One` / `bulk*` write of `payloads` is a single statement that
   * needs no wrapping transaction: one root-level row, no
   * `guard` / `check` (their reads and the write must share one snapshot),
   * no nested navigation data (multi-table phases), and FK references checked
   * by the database (`enforcesForeignKeyExistence()`; application-level FK
   * checks read before writing). The write then calls the adapter outside
   * any transaction of its own — one
   * `insertMany([row])` / `insertManyIgnore([row])` /
   * `replaceOne` / `updateOne` / `nativePatch`, or a read-only `count` for an
   * empty patch; the array-operator read-modify-write still opens a
   * transaction for its pair. Adapters may rely on it.
   */
  private _isSingleStatementWrite(
    payloads: readonly unknown[],
    depth: number,
    guard: unknown,
    check: unknown,
  ): boolean {
    // An insert-only table is written outside any transaction, however many rows
    if (this._meta.timeSeries) return true;
    if (payloads.length !== 1 || depth !== 0 || guard || check) return false;
    if (this._meta.foreignKeys.size > 0 && !this.adapter.enforcesForeignKeyExistence())
      return false;
    const payload = payloads[0];
    if (!payload || typeof payload !== "object") return false;
    for (const navField of this._meta.navFields) {
      const value = (payload as Record<string, unknown>)[navField];
      if (value !== undefined && value !== null) return false;
    }
    return true;
  }

  /**
   * Whether `payloads` are rows of a `@db.mongo.capped` table alone: MongoDB
   * takes no write to a capped collection in a transaction, so they are
   * inserted outside of one.
   */
  private _isCappedBatch(payloads: Array<Record<string, unknown>>): boolean {
    const metadata = this.type.metadata as unknown as ReadonlyMap<string, unknown>;
    return metadata.has("db.mongo.capped") && !this._carriesNav(payloads);
  }

  /** Runs a write body inside the adapter transaction — or directly for a single-statement write. */
  private _inWriteTransaction<R>(singleStatement: boolean, fn: () => Promise<R>): Promise<R> {
    return singleStatement ? fn() : this.adapter.withTransaction(fn);
  }

  /** Whether `filter` names every primary-key field (so it IS the row's exact key). */
  private _isPkFilter(filter: FilterExpr): boolean {
    const pkFields = this.primaryKeys;
    return (
      pkFields.length > 0 &&
      pkFields.every((f) => (filter as Record<string, unknown>)[f] !== undefined)
    );
  }

  /**
   * Whether the primary-key filter's value may be a key: a text value must
   * pass the key field's validator (an email is no `string.uuid`); other
   * kinds were typed when the id resolved. Decides only whether `deleteOne`
   * tries the key first — never which row it deletes.
   */
  private _mayBeStoredPk(filter: FilterExpr): boolean {
    const field = this.primaryKeys[0]!;
    const value = (filter as Record<string, unknown>)[field];
    const type = this.flatMap.get(field);
    if (typeof value !== "string" || !type || resolveDesignType(type) !== "string") return true;
    return (this._onceForWrites.pkTextValidator ??= type.validator()).validate(value, true);
  }

  /**
   * The TO relations with their local foreign-key fields and the target
   * fields they reference (lazily listed) — what a write pins per item for
   * its nested TO phase.
   */
  private _toRelations(): TToRelation[] {
    let relations = this._onceForWrites.toRelations;
    if (!relations) {
      relations = [];
      for (const [navField, relation] of this._meta.relations) {
        if (relation.direction !== "to") continue;
        const fk = this._findFKForRelation(relation);
        relations.push({
          navField,
          relation,
          fks: fk?.localFields ?? [],
          targets: fk?.targetFields ?? [],
        });
      }
      this._onceForWrites.toRelations = relations;
    }
    return relations;
  }

  /**
   * The TO relations a nested object of which sets one of `fields` — its
   * local foreign key (`@db.writable.*`); none for no fields.
   */
  private _toLinksBy(fields: ReadonlySet<string>): TToRelation[] {
    if (fields.size === 0) return [];
    return this._toRelations().filter(({ fks }) => fks.some((f) => fields.has(f)));
  }

  /** Whether any of `rows` carries a (non-null) navigation value — any nested-write work. */
  private _carriesNav(rows: Array<Record<string, unknown>>): boolean {
    for (const nav of this._meta.navFields) if (hasNavValue(rows, nav)) return true;
    return false;
  }

  /** Whether `item` carries nested FROM / VIA data (Phase 3 / 4 work). */
  private _carriesNestedFromVia(item: Record<string, unknown>): boolean {
    for (const [navField, relation] of this._meta.relations) {
      if (relation.direction === "to") continue;
      const nested = item[navField];
      if (nested !== undefined && nested !== null) return true;
    }
    return false;
  }

  /** Whether `item` carries a nested TO object (Phase 1 work). */
  private _carriesNestedTo(item: Record<string, unknown>): boolean {
    return this._toRelations().some(({ navField }) => {
      const nested = item[navField];
      return !!nested && typeof nested === "object" && !Array.isArray(nested);
    });
  }

  /**
   * Reads — once per write call, inside its transaction — the stored row
   * each item `need`s, by the item's record filter: its primary key, version
   * and TO foreign keys, in ONE read for the batch. A pre-image
   * the guard's `current(i)` already read by the same filter is reused.
   * `null` = no such row; `undefined` = not needed.
   */
  private async _pinTargets(
    rowFilters: FilterExpr[],
    need: (i: number) => boolean,
    guardCtx?: WriteGuardContext<unknown>,
  ): Promise<TWriteTarget[]> {
    const targets: TWriteTarget[] = [];
    const pending: number[] = [];
    for (let i = 0; i < rowFilters.length; i++) {
      if (!need(i)) continue;
      const read = guardCtx?.readFor(i, rowFilters[i]!);
      if (read) {
        targets[i] = (await read) as TWriteTarget;
      } else {
        pending.push(i);
      }
    }
    if (pending.length === 0) return targets;

    const select = new Set<string>(this.primaryKeys);
    const versionField = this._meta.versionField;
    if (versionField !== undefined) select.add(versionField);
    for (const { fks } of this._toRelations()) {
      for (const fk of fks) select.add(fk);
    }
    for (const i of pending) {
      for (const field in rowFilters[i]) select.add(field);
    }
    const controls = { $select: [...select] };
    const filters = pending.map((i) => rowFilters[i]!);
    const rows = (await this.findMany({
      filter: filters.length === 1 ? filters[0] : { $or: filters },
      controls,
    } as never)) as Array<Record<string, unknown>>;
    const used = new Set<Record<string, unknown>>();
    const found = findRowsByKeys(rows, filters as Array<Record<string, unknown>>);
    pending.forEach((i, k) => {
      const row = found[k];
      targets[i] = row ?? null;
      if (row) used.add(row);
    });
    // A row the keys did not match in memory (the store compares them
    // differently, e.g. a case-insensitive collation) — read those one by one.
    if (used.size < rows.length) {
      for (const i of pending) {
        if (targets[i] === null) {
          targets[i] = (await this.findOne({
            filter: rowFilters[i],
            controls,
          } as never)) as TWriteTarget;
        }
      }
    }
    return targets;
  }

  /**
   * The exact primary-key filter of every row the write matched: the record
   * filter itself when it is the primary key, else the pinned row's key.
   */
  private _writtenPkFilters(
    rowFilters: FilterExpr[],
    targets: TWriteTarget[],
    matched: boolean[],
  ): FilterExpr[] {
    const out: FilterExpr[] = [];
    for (let i = 0; i < rowFilters.length; i++) {
      if (!matched[i]) continue;
      const target = targets[i];
      const filter = this._isPkFilter(rowFilters[i]!)
        ? rowFilters[i]!
        : target
          ? this._storedPkFilter(target)
          : null;
      if (filter) out.push(filter);
    }
    return out;
  }

  /** Invokes a {@link TWriteOptions.check} with de-duplicated PK filters (inside the transaction). */
  private async _runWriteCheck(
    check: TDbWriteCheck,
    action: TDbWriteAction,
    filters: FilterExpr[],
  ): Promise<void> {
    const pkFields = this.primaryKeys;
    const seen = new Set<string>();
    const unique: Array<Record<string, unknown>> = [];
    for (const filter of filters) {
      const key = pkTupleKey(filter as Record<string, unknown>, pkFields);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(filter as Record<string, unknown>);
    }
    await check({
      action,
      filters: unique,
      transactional: this.adapter.isInTransaction(),
      count: (filter) => this.count({ filter, controls: {} } as never),
    });
  }

  /**
   * Ignore mode never writes a related parent — it would be orphaned when the
   * row is skipped. A TO object that names only the target's key fields
   * (`{ org: { id: 9 } }`) creates nothing: it is a reference to an existing
   * parent, so it becomes the row's foreign key (the existence check follows
   * with the other FK validation). Runs before validation (which would demand
   * the parent's required fields); any other TO object is left for
   * {@link _rejectNestedToInIgnoreMode}.
   */
  private _linkToByKeyInIgnoreMode(items: Array<Record<string, unknown>>): void {
    for (const [navField, relation] of this._meta.relations) {
      if (relation.direction !== "to") continue;
      const fk = this._findFKForRelation(relation);
      if (fk === undefined) continue;
      for (const item of items) {
        const nav = item[navField];
        if (nav === undefined || nav === null || typeof nav !== "object" || Array.isArray(nav)) {
          continue;
        }
        const target = nav as Record<string, unknown>;
        const keys = Object.keys(target);
        const byKey =
          keys.length === fk.targetFields.length &&
          fk.targetFields.every((f) => keys.includes(f) && target[f] != null);
        if (!byKey) continue;
        fk.localFields.forEach((local, i) => {
          const value = target[fk.targetFields[i]!];
          if (item[local] !== undefined && item[local] !== null && !sameKey(item[local], value)) {
            throw invalidQuery(navField, `"${navField}" and "${local}" name different parents`);
          }
          item[local] = value;
        });
        delete item[navField];
      }
    }
  }

  /** Ignore mode: whatever TO object is left would create a related parent (see {@link _linkToByKeyInIgnoreMode}). */
  private _rejectNestedToInIgnoreMode(items: Array<Record<string, unknown>>): void {
    for (const [navField, relation] of this._meta.relations) {
      if (relation.direction !== "to") continue;
      if (items.some((item) => item[navField] !== undefined && item[navField] !== null)) {
        throw invalidQuery(
          navField,
          'onConflict "ignore" cannot create a related parent record — insert it first or reference it by key',
        );
      }
    }
  }

  /**
   * Conflict-ignoring main insert: marks rows repeating an earlier row's
   * primary / unique key tuple (NULL components never collide), sends the rest
   * to the adapter and assembles one slot per input row.
   */
  private async _insertIgnoring(
    prepared: Array<Record<string, unknown>>,
    opts?: TDbInsertIgnoreOptions,
  ): Promise<TDbInsertManyIgnoreResult> {
    const keySets = this.uniqueKeySets;
    const exact = this._meta.exactFields;
    const seen = keySets.map(() => new Set<string>());
    const conflictAt = new Set<number>();
    const send: number[] = [];
    for (let i = 0; i < prepared.length; i++) {
      const row = prepared[i]!;
      // (exact-kind parts by value: "8.0" and "8.00" are one key)
      const tuples = keySets.map((fields) => uniqueKeyTuple(row, fields, exact));
      if (tuples.some((t, k) => t !== undefined && seen[k]!.has(t))) {
        conflictAt.add(i);
        continue;
      }
      tuples.forEach((t, k) => {
        if (t !== undefined) seen[k]!.add(t);
      });
      send.push(i);
    }
    const slots = send.length
      ? await this.adapter.insertManyIgnore(
          send.map((i) => prepared[i]!),
          opts,
        )
      : [];
    if (slots.length !== send.length) {
      throw invalidQuery("", "Adapter insertManyIgnore must return one slot per input row");
    }
    const insertedIds: unknown[] = [];
    const inserted: number[] = [];
    send.forEach((rowIndex, k) => {
      const slot = slots[k];
      if (slot) {
        inserted.push(rowIndex);
        insertedIds.push(slot.insertedId);
      } else {
        conflictAt.add(rowIndex);
      }
    });
    return {
      insertedCount: insertedIds.length,
      insertedIds,
      inserted,
      conflicts: [...conflictAt].toSorted((a, b) => a - b),
    };
  }

  /**
   * The exact primary-key filter of each inserted row: the logical key from
   * the row (SDK defaults applied), else the stored key the adapter wrote into
   * the prepared row (e.g. a driver-assigned `_id`), else the adapter's
   * `insertedIds` — the id itself for a single-field key (auto-increment), the
   * part of the id object for a composite one (a server-generated part). A
   * `@db.default.store` key part comes from `insertedIds` first:
   * the store decides, also over a value the caller sent.
   */
  private _insertedPkFilters(
    items: Array<Record<string, unknown>>,
    prepared: Array<Record<string, unknown>>,
    insertedIds: unknown[],
  ): FilterExpr[] {
    const pkFields = this.primaryKeys;
    if (pkFields.length === 0 && items.length > 0) {
      throw invalidQuery("", "Write check requires a primary key on the table");
    }
    return items.map((item, i) => {
      const key: Record<string, unknown> = {};
      const id = insertedIds[i];
      for (const field of pkFields) {
        const def = this._meta.defaults.get(field);
        let value =
          def?.kind === "fn" && def.fn === "store"
            ? insertedIdPart(id, field, pkFields)
            : undefined;
        if (value === undefined) value = item[field];
        if (value === undefined) value = prepared[i]?.[this._meta.columnMap.get(field) ?? field];
        if (value === undefined) value = insertedIdPart(id, field, pkFields);
        if (value === undefined || value === null) {
          throw invalidQuery(
            field,
            `Write check: cannot resolve the primary key of inserted row [${i}]`,
          );
        }
        key[field] = value;
      }
      return this._pkFilterFrom(key)!;
    });
  }

  /**
   * What a patch SETs on its row (Phase 2 of `bulkUpdate`): a copy of
   * `payload` without its navigation fields, the keys of its row `filter`
   * (they identify the row), derived fields (computed — a row read back
   * patches back as-is) and insert-only fields (never changed after the
   * insert — a guard's value, see `TableMetadata.insertOnly`; a
   * {@link SERVER_WRITE} sets them) and the owner, by the same rule. Empty: the patch writes no column.
   */
  private _patchSetData(
    payload: Record<string, unknown>,
    filter: FilterExpr,
    serverWrite: boolean,
  ): Record<string, unknown> {
    const data = { ...payload };
    for (const navField of this._meta.navFields) delete data[navField];
    for (const key of Object.keys(filter)) delete data[key];
    for (const field of this._meta.injectedFields) delete data[field];
    this._meta.stripDerived(data);
    if (!serverWrite) {
      for (const field of this._meta.insertOnly) delete data[field];
      for (const { path } of this._ownership?.fields ?? []) delete data[path];
    }
    return data;
  }

  /**
   * Whether the logical patch `data` sets no column: it is empty, or holds only
   * replaced objects that keep everything they leave out (write-only fields).
   */
  private _writesNothing(data: Record<string, unknown>): boolean {
    for (const key in data) if (!isPlainObject(data[key])) return false;
    return isEmptyObject(data) || isEmptyObject(decomposePatch(data, this as AtscriptDbTable));
  }

  /** `separateCas`'s token flag: the version column is a store-issued token. */
  private get _casToken(): true | undefined {
    return this._meta.versionToken || undefined;
  }

  /**
   * Drops the nested TO objects of every replace item whose main replace
   * cannot match (pinned row missing, or stale `$cas`) so Phase 1 never
   * writes a related row for a replace that does nothing. Returns, per item,
   * whether its TO objects stay (a later 0-match for such an item is a
   * concurrent change and rolls back).
   *
   * A TO object linked by a `@db.writable.create` foreign key
   * may name only the row the stored key references (the related
   * row sent back as read; a key the database compares equal, {@link
   * sameStoredKey}): naming another would change the key — dropped, or
   * `FIELD_NOT_WRITABLE` at the key under `unwritable: "reject"` (`mode`
   * overrides the space's: `"strip"` for a write guard's objects — the
   * caller's are gated before the guard, {@link _gateCallerNestedTo}). An
   * object without the referenced key is left to the replace's own refusal.
   */
  private async _gateNestedTo(
    items: Array<Record<string, unknown>>,
    nestedTo: boolean[],
    targets: TWriteTarget[],
    expectedVersions: ReadonlyArray<TDbVersion | undefined>,
    mode: "strip" | "reject" = this._unwritable,
  ): Promise<boolean[]> {
    const versionField = this._meta.versionField;
    const createOnly = this._meta.createOnly;
    const links = this._toLinksBy(createOnly);
    const refused: TDbErrorEntry[] = [];
    const kept = items.map(() => false);
    for (const [i, item] of items.entries()) {
      if (!nestedTo[i]) continue;
      const row = targets[i];
      const expected = expectedVersions[i];
      const matches =
        !!row &&
        (expected === undefined ||
          versionField === undefined ||
          sameKey(row[versionField], expected));
      if (!matches) {
        for (const { navField } of this._toRelations()) delete item[navField];
        continue;
      }
      let dropped = false;
      for (const link of links) {
        const { navField, fks, targets: referenced } = link;
        const nested = item[navField];
        if (!isPlainObject(nested) || !isExistingTarget(nested, referenced)) continue;
        if (await this._namesLinkedRow(link, nested, row)) {
          // The linked row keeps its stored key text, as on a patch.
          for (const [k, fk] of fks.entries()) nested[referenced[k]!] = row[fk];
          continue;
        }
        if (mode === "strip") {
          delete item[navField];
          dropped = true;
        } else {
          for (const fk of fks) {
            if (!createOnly.has(fk)) continue;
            refused.push(
              fieldNotWritableEntry(items.length > 1 ? `[${i}].${fk}` : fk, fk, "update"),
            );
          }
        }
      }
      kept[i] = !dropped || this._carriesNestedTo(item);
    }
    if (refused.length > 0) throw new DbError("FIELD_NOT_WRITABLE", refused);
    return kept;
  }

  /**
   * Whether TO object `nested` of `link` names the row `row`'s foreign key
   * references — each key part as the database compares it ({@link
   * sameStoredKey}, the rule of a nested TO patch).
   */
  private async _namesLinkedRow(
    link: TToRelation,
    nested: Record<string, unknown>,
    row: Record<string, unknown>,
  ): Promise<boolean> {
    const table = this._writeTableResolver?.(link.relation.targetType());
    for (const [k, fk] of link.fks.entries()) {
      const field = link.targets[k]!;
      if (!(await sameStoredKey(table, field, row[fk], nested[field]))) return false;
    }
    return true;
  }

  /**
   * A replace's TO objects as the caller sent them, gated ({@link
   * _gateNestedTo}) in the space's mode BEFORE the write guard runs — against
   * the stored rows of the guard's `currentAll()` (one read, which the guard
   * and the target pin reuse). Only for a table linking a TO relation by a
   * `@db.writable.create` key.
   */
  private async _gateCallerNestedTo(
    items: Array<Record<string, unknown>>,
    guardCtx: WriteGuardContext<unknown>,
    expectedVersions: ReadonlyArray<TDbVersion | undefined>,
  ): Promise<void> {
    if (this._toLinksBy(this._meta.createOnly).length === 0) return;
    const nestedTo = items.map((item) => this._carriesNestedTo(item));
    if (!nestedTo.some(Boolean)) return;
    const stored = (await guardCtx.currentAll()) as TWriteTarget[];
    await this._gateNestedTo(items, nestedTo, stored, expectedVersions);
  }

  /**
   * Applies `@db.default` values in place to a row's absent fields — the
   * defaults pass every insert / replace path runs before validation.
   * Static value defaults (`@db.default 'x'`) are filled on EVERY adapter
   * (writing the column's own default explicitly is
   * equivalent to leaving it to the DDL `DEFAULT`, and write guards see the
   * full row). Function defaults (`now` / `uuid` / `increment` / custom) the
   * adapter handles natively are NOT filled — the field stays absent so the
   * engine's own default applies. The version column is never touched.
   * A nested field (`audit.createdAt`) is filled inside its object, only when
   * that object is present (an absent or `null` embedded object stays so), and
   * in every object of an array on the way; a field inside a JSON value or an
   * array has no column default, so the SDK fills its function default too.
   * Every `now` default the SDK fills gets the one time `now` (one per write
   * call, so `createdAt` / `updatedAt` of a new row are equal). `makers` are
   * `now`'s {@link _defaultMakers}: a call filling many rows takes them once.
   */
  protected _applyDefaults(
    data: Record<string, unknown>,
    now = Date.now(),
    makers = this._defaultMakers(now),
  ): Record<string, unknown> {
    for (const [field, make] of makers) {
      if (!field.includes(".")) {
        if (data[field] === undefined) data[field] = make();
      } else if (this._nestedDefaultFillable(field)) {
        fillNested(data, field.split("."), 0, make);
      }
    }
    return data;
  }

  /**
   * The defaults the SDK fills at `now`, with their makers ({@link
   * _sdkDefaultMaker}) — taken once per write call, for every row it fills.
   */
  private _defaultMakers(now: number): Array<[string, () => unknown]> {
    const nativeFns = this.adapter.nativeDefaultFns();
    const makers: Array<[string, () => unknown]> = [];
    for (const [field, def] of this._meta.defaults) {
      const make = this._sdkDefaultMaker(field, def, nativeFns, now);
      if (make) makers.push([field, make]);
    }
    return makers;
  }

  /**
   * {@link _defaultMakers} of a replace by key: a key field left out is no new
   * row, so no generated value stands in for it — the validator then reports
   * it missing, as on an adapter that generates the value natively. A constant
   * default (`@db.default 1`) does name the row.
   */
  private _replaceDefaultMakers(now: number): Array<[string, () => unknown]> {
    const { defaults, originalMetaIdFields: own } = this._meta;
    return this._defaultMakers(now).filter(
      ([field]) =>
        defaults.get(field)?.kind === "value" ||
        // `own`: a `@meta.id` next to a declared MongoDB `_id` names the row too
        !(this.primaryKeys.includes(field) || own.includes(field)),
    );
  }

  /**
   * The SDK's maker of `field`'s default `def` — `undefined` when the SDK
   * leaves it alone: the version column, `increment`, `store` (the store
   * fills it), and function defaults the adapter generates
   * natively (outside a JSON value, see {@link TableMetadata.isGeneratedInCode}).
   */
  private _sdkDefaultMaker(
    field: string,
    def: TDbDefaultValue,
    nativeFns: ReadonlySet<TDbDefaultFn>,
    now: number,
  ): (() => unknown) | undefined {
    // The version column is adapter-managed (auto-bumped on every write, and
    // initialized at insert time by the adapter when the engine has no DDL
    // DEFAULT). Skipping it here keeps `assertNoVersionWrites` happy on the
    // update/replace paths where the field MUST stay absent from the payload.
    if (field === this._meta.versionField) return undefined;
    if (def.kind === "value") return () => this._valueDefault(field, def.value);
    if (
      nativeFns.has(def.fn) &&
      findAncestorInSet(field, this._meta.jsonParents) === undefined &&
      !this._meta.isGeneratedInCode(field)
    ) {
      return undefined;
    }
    // 'increment' is left to the DB (e.g. INTEGER PRIMARY KEY in SQLite), 'store' to the store
    if (def.fn === "now") {
      return this._meta.isTextField(field) ? () => new Date(now).toISOString() : () => now;
    }
    if (def.fn === "uuid") {
      // `@normalize.*` applies to a generated value too
      const type = this._meta.flatMap.get(field);
      return type ? () => normalizeForType(type, crypto.randomUUID()) : () => crypto.randomUUID();
    }
    return undefined;
  }

  /**
   * @internal Whether an insert fills `field`'s default in the SDK — a value
   * default, or a `now` / `uuid` the adapter does not generate natively — so
   * the written row carries it (nested writes link by it). `increment` and
   * native function defaults are the database's: not known before the write.
   */
  public fillsDefaultOnInsert(field: string): boolean {
    this._ensureBuilt();
    const def = this._meta.defaults.get(field);
    return (
      def !== undefined &&
      this._sdkDefaultMaker(field, def, this.adapter.nativeDefaultFns(), 0) !== undefined
    );
  }

  /**
   * `@db.onUpdate.now`: sets each such field of a replace /
   * patch payload to `now`, overriding the caller's value. A nested field
   * (`audit.updatedAt`) is set inside its object only when the payload
   * carries that object — in every item of an array on the way and of the
   * items an array patch operator adds or updates — like
   * {@link _applyDefaults}. `topLevel: false` (a patch) instead drops the
   * caller's values of the table's own columns: {@link _stampTopLevel} sets
   * them once the patch is known to write something. `serverWrite`: a
   * {@link SERVER_WRITE} keeps its insert-only fields.
   */
  private _stampOnUpdate(
    data: Record<string, unknown>,
    now: number,
    topLevel: boolean,
    serverWrite = false,
  ): void {
    // `@db.onUpdate.inc` counters (top-level only): the caller's value is
    // dropped — a patch gets `$inc: 1` from {@link _stampTopLevel}, a replace
    // from the adapter (`col = col + 1`).
    for (const field of this._meta.onUpdateInc) delete data[field];
    // `number.timestamp.created`: never written after the
    // insert — the caller's value (or the default a replace just filled in)
    // is dropped; the adapter keeps the stored one. (A `@db.writable.create`
    // value went through the gate: what is left is the key finding the row.)
    if (!serverWrite) {
      for (const field of this._meta.insertOnly) {
        if (!this._meta.createOnly.has(field)) delete data[field];
      }
    }
    for (const field of this._meta.onUpdateNow) {
      if (!field.includes(".")) {
        if (topLevel) data[field] = now;
        else delete data[field];
      } else if (this._nestedDefaultFillable(field)) {
        stampNested(data, field.split("."), 0, now);
      }
    }
  }

  /**
   * Sets the top-level `@db.onUpdate.now` columns of a non-empty patch to
   * `now` and increments its `@db.onUpdate.inc` counters (`$inc: 1`).
   * `force`: stamp an empty patch too (a touch writes the row).
   */
  private _stampTopLevel(data: Record<string, unknown>, now: number, force = false): void {
    if (!force && isEmptyObject(data)) return;
    for (const field of this._meta.onUpdateNow) {
      if (!field.includes(".")) data[field] = now;
    }
    for (const field of this._meta.onUpdateInc) data[field] = { $inc: 1 };
  }

  /** {@link _nestedDefaultFillable} per nested default path. */
  private readonly _fillableDefaults = new Map<string, boolean>();

  /**
   * Whether every parent of the nested default `field` is one object type —
   * an object, `T | null` of one, or an array of one. Below a tuple or a
   * union of several types the default cannot be placed (the item it belongs
   * to is unknown), so it is not filled.
   */
  private _nestedDefaultFillable(field: string): boolean {
    const cache = this._fillableDefaults;
    let fillable = cache.get(field);
    if (fillable === undefined) {
      fillable = true;
      for (let dot = field.indexOf("."); dot !== -1; dot = field.indexOf(".", dot + 1)) {
        let type = this.flatMap.get(field.slice(0, dot));
        if (type?.type.kind === "union") type = soleUnionMember(type);
        if (type?.type.kind === "array") type = (type.type as TAtscriptTypeArray).of;
        if (type?.type.kind === "union") type = soleUnionMember(type);
        if (type?.type.kind !== "object") {
          fillable = false;
          break;
        }
      }
      cache.set(field, fillable);
    }
    return fillable;
  }

  /**
   * Parsed `@db.default 'literal'` values that are primitives — reused for
   * every row (an object / array default is parsed per row: each row gets
   * its own instance).
   */
  private readonly _primitiveDefaults = new Map<string, unknown>();

  /**
   * The JS value for a `@db.default` literal — see {@link parseDefaultLiteral}:
   * the same value the SQL adapters put into the DDL `DEFAULT` clause. The
   * literal already carries the field's `@normalize.*` (the table metadata
   * normalizes it once), so every level of a nested write fills the value a
   * direct insert stores.
   */
  private _valueDefault(field: string, literal: string): unknown {
    const cache = this._primitiveDefaults;
    if (cache.has(field)) return cache.get(field);
    const fieldType = this._meta.flatMap?.get(field);
    const value = parseDefaultLiteral(fieldType ? resolveDesignType(fieldType) : "string", literal);
    if (value === null || typeof value !== "object") cache.set(field, value);
    return value;
  }

  /**
   * @internal The `@db.default 'literal'` value of each of `fields`, `null`
   * for a field without one — what the engines' `SET DEFAULT` writes.
   */
  _literalDefaults(fields: readonly string[]): Record<string, unknown> {
    this._ensureBuilt();
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      const def = this._meta.defaults.get(field);
      out[field] = def?.kind === "value" ? this._valueDefault(field, def.value) : null;
    }
    return out;
  }

  /**
   * The filter an `updateOne` / `replaceOne` of `payload` targets its row by
   * — the write's own resolution (primary key first, then a unique index;
   * see {@link _extractRecordFilter}), so a caller explaining a write's
   * outcome (e.g. a CAS mismatch) reads exactly the row the write addressed.
   * Throws `INVALID_QUERY` when the payload carries no identifying fields.
   */
  public recordFilter(payload: Record<string, unknown>, opts?: TIdResolveOptions): FilterExpr {
    this._ensureBuilt();
    // keyed by the payload's values as the write stores them
    return this._extractRecordFilter(this._normalizeRow(payload, "patch"), opts);
  }

  /**
   * Extracts a record-identifying filter from a payload.
   *
   * Resolution order:
   * 1. Primary key field(s) — if all PK fields are present in the payload.
   * 2. Single-field unique index — first `@db.index.unique` field found.
   * 3. Compound unique index — first compound unique index whose fields are all present.
   *
   * Only a value names a row: a key of `null`s is no key, `null` in a unique
   * field is stored by any number of rows, and a field operator (`{ $inc: 1 }`) is a change.
   *
   * Throws when no identifying fields can be found. With `isFieldVisible`,
   * a unique index over a hidden field is skipped, as if it
   * did not exist — see {@link identificationsVisibleTo}.
   */
  protected _extractRecordFilter(
    payload: Record<string, unknown>,
    opts?: TIdResolveOptions,
  ): FilterExpr {
    return this._withNamedOwner(this._identifyingFilter(payload, opts), payload);
  }

  /**
   * `filter` of a write through `ofAll()`, with the owner `row` names: no
   * write moves a row to another owner, so one that names the wrong owner
   * finds no row.
   */
  private _withNamedOwner(filter: FilterExpr, row: Record<string, unknown>): FilterExpr {
    if (this._rowsOf !== "all" || !this._ownership?.fields) return filter;
    const named: Record<string, unknown> = {};
    for (const { path } of this._ownership.fields) {
      const value = row[path];
      if (value === undefined) continue;
      if (value === null || typeof value === "object") throw ownerMismatch(path);
      if (!isPlainOwner(value)) throw noOwner(path);
      named[path] = this._prepareFilterValue(path, value);
    }
    return isEmptyObject(named) ? filter : ({ ...named, ...filter } as FilterExpr);
  }

  private _identifyingFilter(
    payload: Record<string, unknown>,
    opts?: TIdResolveOptions,
  ): FilterExpr {
    const pkFields = this.primaryKeys;
    payload = this._withOwnerKeys(payload);

    const names = (field: string) => payload[field] != null && !getDbFieldOp(payload[field]);
    const missingKey = () => {
      const path = pkFields.find((field) => !names(field)) ?? pkFields[0];
      return new DbError("INVALID_QUERY", [
        { path, message: `Missing primary key field "${path}" in payload` },
      ]);
    };

    // 1. Try primary key
    if (pkFields.some((field) => getDbFieldOp(payload[field]))) throw missingKey();
    const pkFilter = pkFields.some(names) ? this._pkFilterFrom(payload) : null;
    if (pkFilter) {
      return pkFilter;
    }

    const identifications = this.identificationsVisibleTo(opts?.isFieldVisible);

    // 2. Try single-field unique index (in `uniqueProps` order)
    const singleFields = new Set<string>();
    for (const ident of identifications) {
      if (ident.source !== "primaryKey" && ident.fields.length === 1) {
        singleFields.add(ident.fields[0]!);
      }
    }
    for (const prop of this.uniqueProps) {
      if (singleFields.has(prop) && names(prop)) {
        return { [prop]: this._prepareFilterValue(prop, payload[prop]) };
      }
    }

    // 3. Try compound unique indexes
    for (const ident of identifications) {
      if (ident.source === "primaryKey" || ident.fields.length < 2) {
        continue;
      }
      if (ident.fields.every(names)) {
        const filter: FilterExpr = {};
        for (const field of ident.fields) {
          filter[field] = this._prepareFilterValue(field, payload[field]);
        }
        return filter;
      }
    }

    // Nothing found — throw
    if (pkFields.length === 0) {
      throw new DbError("INVALID_QUERY", [
        { path: "", message: "No primary key defined — cannot extract filter" },
      ]);
    }
    throw missingKey();
  }

  private _prepareFilterValue(field: string, value: unknown): unknown {
    const fieldType = this.flatMap.get(field);
    return fieldType ? this.adapter.prepareId(value, fieldType) : value;
  }

  /**
   * Populate the depth limit on a `DbValidationContext`. Only the root write
   * call (`depth === 0`) enforces — nested re-entries leave `depthLimit`
   * unset so the full tree is validated once at the root.
   */
  private _applyDepthCtx(ctx: DbValidationContext, depth: number, countToLevels?: boolean): void {
    if (depth !== 0 || this._meta.navFields.size === 0) return;
    if (countToLevels) ctx.countToLevels = true;
    ctx.depthLimit = (this.type.metadata.get("db.depth.limit") as number | undefined) ?? 0;
    ctx.viaTargetKeys = this._viaTargetKeys;
  }

  /**
   * The primary key of the table a `@db.rel.via` nav field leads to, as the
   * nested writer resolves it (`relation.targetType()` → the write table
   * resolver → `primaryKeys`) — the depth gate's link-by-key test.
   */
  private readonly _viaTargetKeys = (nav: TAtscriptAnnotatedType): readonly string[] | undefined =>
    this._writeTableResolver?.(navTargetType(nav))?.primaryKeys;

  /**
   * Pre-validate items (type validation + FK constraints) without inserting them.
   * Used by parent tables to validate FROM children before the main insert,
   * ensuring errors are caught before the parent is committed.
   *
   * @internal Nested-write plumbing — its FK step is a no-op on native-FK
   * adapters. To validate rows yourself, use {@link validateRows}.
   * @param opts.excludeFkTargetTable - Skip FK validation to this table (the parent), or to each of these tables.
   */
  public async preValidateItems(
    items: Array<Record<string, unknown>>,
    opts?: { excludeFkTargetTable?: string | ReadonlySet<string> },
  ): Promise<void> {
    this._ensureBuilt();

    // Type + FK pre-validation only. Depth is authoritatively checked at the
    // root write call against the root table's `@db.depth.limit`; re-applying
    // the child's own limit here would reject children whose own table is
    // unannotated but whose parent's limit admits them.
    const validator = this.getValidator("insert");
    const ctx = this._validationCtx("insert");
    // Children arrive from an already deep-pruned root payload: own keys only.
    const prepared = this._insertRows(items, _shallowPrunedClone);
    validateBatch(validator, prepared, ctx);

    // FK validation — of the rows as they will be written
    await this._validateForeignKeys(prepared, false, opts?.excludeFkTargetTable);
  }

  /**
   * @internal The checks of one nested level below a write's root — see
   * {@link AtscriptDbWritable._preflightNested}: the checks this table's own
   * `mode` write of `entries` would make before writing (`"links"`) or before
   * its main write (`"fks"`), then the levels below it.
   */
  public async _preflightNested(
    entries: Array<Record<string, unknown>>,
    opts: TNestedPreflight,
  ): Promise<void> {
    this._ensureBuilt();
    const { mode, stage, maxDepth, depth } = opts;
    if (stage === "links" && mode !== "patch") {
      this._assertRequiredFks(entries, mode, opts.linkFields);
    }
    // An insert level's rows as its write prepares them (`_insertRows`). With
    // update-only fields, before any check: the gate may drop a nested object,
    // or refuse here, before the root writes. Otherwise only when checked.
    let rows =
      mode === "insert" && this._meta.updateOnly.size > 0
        ? this._insertRows(entries, _shallowPrunedClone)
        : entries;
    const carriesNav = this._carriesNav(rows);
    if (!carriesNav && !(stage === "fks" && opts.checkFks)) return;
    const canNest = depth < maxDepth && this._writeTableResolver !== undefined;
    const host = this as any as TNestedWriterHost;
    if (stage === "links" && !canNest) {
      checkDepthOverflow(rows, maxDepth, this._meta);
      return;
    }
    if (mode === "insert") {
      if (rows === entries) rows = this._insertRows(entries, _shallowPrunedClone);
      if (stage === "links") {
        await planNestedInsertLinks(host, rows, rows, opts.excludeFkTargetTables);
      } else {
        if (opts.checkFks) {
          await this._validateForeignKeys(rows, false, opts.excludeFkTargetTables);
        }
        if (canNest && carriesNav) {
          await preValidateNestedFrom(host, rows, rows, opts.excludeFkTargetTables);
        }
      }
    } else if (stage === "links") {
      assertNestedWriteShapes(host, rows, mode);
    }
    if (canNest && carriesNav) {
      await preflightNestedLevels(
        host,
        rows,
        mode,
        stage,
        maxDepth,
        depth,
        opts.excludeFkTargetTables,
      );
    }
  }

  // ── Internal: validator building ──────────────────────────────────────────

  /**
   * Builds a validator for a given purpose with adapter plugins, from
   * {@link _validatorOptions}.
   *
   * Uses annotation-based `replace` callback to make `@meta.id` and
   * `@db.default` fields optional — works at all nesting levels
   * (including inside nav field target types).
   */
  protected _buildValidator(purpose: string): Validator<T, DataType> {
    return this.createValidator(this._validatorOptions(purpose));
  }

  /** {@link _validatorOptions} by purpose — one object each (it keys the normalizer's cache). */
  private readonly _optionsByPurpose = new Map<string, Partial<TValidatorOptions>>();

  /**
   * The validator options of a purpose: what its validator validates with and
   * what the write normalizes union branches with (see {@link _normalizeRows}).
   */
  private _validatorOptions(purpose: string): Partial<TValidatorOptions> {
    let opts = this._optionsByPurpose.get(purpose);
    if (opts) return opts;
    const adapterPlugins = this.adapter.getValidatorPlugins();
    const mode = PURPOSE_MODES[purpose];
    if (mode) {
      // Standard modes (`bulkUpdate` is "patch") use the shared builder — the
      // same one `@atscript/db-client` runs, so server and client preflight
      // cannot drift. Server-managed fields (`@db.default*`, `@db.rel.FK`,
      // `@db.column.version`) are accepted when absent by the shared plugin's
      // skip list, at every nesting depth.
      opts = dbValidatorOptions(this.type, mode, adapterPlugins);
    } else {
      opts = { plugins: adapterPlugins };
    }
    this._optionsByPurpose.set(purpose, opts);
    return opts;
  }

  /**
   * Applies the type's `@normalize.*` to a write's rows in place of the array
   * (each row copy-on-change — the caller's objects are never touched),
   * before they are validated or compared by key. Union branches are judged
   * with the options of `mode`'s validator. Runs at a write's root only: the
   * nested levels receive their rows from the root's normalized tree.
   */
  private _normalizeRows(rows: Array<Record<string, unknown>>, mode: ValidatorMode): void {
    if (!typeHasNormalizers(this.type)) return;
    const opts = this._validatorOptions(MODE_PURPOSE[mode]);
    for (let i = 0; i < rows.length; i++) {
      rows[i] = normalizeWritePayload(this.type, rows[i]!, mode, opts);
    }
  }

  /** One row of {@link _normalizeRows} (the same object when nothing changes). */
  private _normalizeRow(
    row: Record<string, unknown>,
    mode: ValidatorMode,
  ): Record<string, unknown> {
    if (!typeHasNormalizers(this.type)) return row;
    return normalizeWritePayload(this.type, row, mode, this._validatorOptions(MODE_PURPOSE[mode]));
  }
}

/**
 * Sets `segs` below `value` to `now` (see `_stampOnUpdate`), through
 * arrays and the item lists of array patch operators (`$insert`, `$upsert`,
 * `$replace`, `$update` — not `$remove`).
 */
function stampNested(value: unknown, segs: readonly string[], i: number, now: number): void {
  if (Array.isArray(value)) {
    for (const item of value) stampNested(item, segs, i, now);
    return;
  }
  if (!isPlainObject(value)) return;
  const key = segs[i]!;
  if (i === segs.length - 1) {
    value[key] = now;
    return;
  }
  const next = value[key];
  if (isPlainObject(next) && Object.keys(next).some((k) => k.startsWith("$"))) {
    for (const [op, items] of Object.entries(next)) {
      if (op !== "$remove") stampNested(items, segs, i + 1, now);
    }
  } else {
    stampNested(next, segs, i + 1, now);
  }
}

/**
 * Sets `segs[i..]` to `make()` where it is `undefined`, inside present plain
 * objects only — fanned out over the objects of every array on the way.
 */
function fillNested(value: unknown, segs: readonly string[], i: number, make: () => unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) fillNested(item, segs, i, make);
    return;
  }
  if (!isPlainObject(value)) return;
  const key = segs[i]!;
  if (i === segs.length - 1) {
    if (value[key] === undefined) value[key] = make();
  } else {
    fillNested(value[key], segs, i + 1, make);
  }
}

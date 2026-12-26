import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { fkLookupTargetOf } from "./fk-lookup";
import { AtscriptDbTable } from "./db-table";
import { AtscriptDbView } from "./db-view";
import { DbOwnerSpace } from "./owner-space";
import type { OwnedDbTable, OwnedDbView, TKnown, TOwnedType } from "../owner-types";
import { readThroughRefusal, ViewReadThroughAdapter } from "./view-read-through";
import { isViewType } from "../rel/relation-helpers";
import { viewEntryType } from "../shared/view-entry";
import type { AtscriptDbReadable } from "./db-readable";
import { aliasTargetOf } from "../shared/alias-target";
import type { BaseDbAdapter } from "../base-adapter";
import { aggregateFailure, spaceClosedError } from "../db-error";
import { DbEncryption, type TDbEncryptionOptions } from "../encryption";
import { SERVER_WRITE } from "../shared/consts";
import type { TGenericLogger } from "../logger";
import { NoopLogger } from "../logger";
import type {
  TCascadeTarget,
  TDbForeignKey,
  TFkLookupTarget,
  TReferencingForeignKey,
} from "../types";

const NO_FIELDS: ReadonlySet<string> = new Set();

/**
 * Adapter factory function. Called once per table/view to create a fresh adapter instance.
 * Each readable gets its own adapter (1:1 relationship required by BaseDbAdapter).
 */
export type TAdapterFactory = () => BaseDbAdapter;

/** Options bag for {@link DbSpace} (second constructor argument). */
export interface TDbSpaceOptions {
  /** Logger shared by all tables/views in the space. */
  logger?: TGenericLogger;
  /** Field-level encryption configuration for `@db.encrypted` fields. */
  encryption?: TDbEncryptionOptions;
  /**
   * Runs once from {@link DbSpace.close}, after every adapter was disposed.
   * Pass the resource the space does not own by itself, e.g.
   * `() => driver.close()`. The `createAdapter` helpers of the adapter
   * packages set it to close the driver they built.
   */
  onClose?: () => void | Promise<void>;
  /**
   * What a write does with a field it may not set — a `@db.writable.create`
   * field in a patch or replace, a `@db.writable.update` field in an insert:
   * `"strip"` (default) drops it and writes the rest (a create-only column
   * keeps its stored value); `"reject"` refuses the write with
   * `DbError("FIELD_NOT_WRITABLE")`, one entry per field (moost-db: 400).
   */
  unwritable?: "strip" | "reject";
}

/**
 * A `@db.alias` type only names a join scope inside a view definition — it
 * is never a table or view of its own.
 */
function assertNotAlias(type: TAtscriptAnnotatedType): void {
  const target = aliasTargetOf(type);
  if (target) {
    throw new Error(
      `"${type.id ?? ""}" is a @db.alias of "${target.id ?? ""}" — a join scope, not a table or view; register "${target.id ?? ""}" instead`,
    );
  }
}

interface TWeakMapOf<V> {
  has(key: TAtscriptAnnotatedType): boolean;
  get(key: TAtscriptAnnotatedType): V | undefined;
  set(key: TAtscriptAnnotatedType, value: V): void;
}

/**
 * A database space — a registry of tables and views sharing the same adapter type and driver.
 *
 * `DbSpace` solves the cross-table discovery problem: when table A has a relation
 * to table B, it needs to find and query table B. The space acts as the registry
 * that makes this possible via the table resolver callback.
 *
 * Each table/view gets its own adapter instance (created by the factory), but all
 * share the same space and can discover each other for `$with` relation loading.
 *
 * ```typescript
 * // SQLite
 * const driver = new BetterSqlite3Driver(':memory:')
 * const db = new DbSpace(() => new SqliteAdapter(driver))
 * const users = db.getTable(UsersType)
 * const activeUsers = db.getView(ActiveUsersType)
 * ```
 */
export class DbSpace implements AsyncDisposable {
  /** `await using` support — an alias for {@link close}, installed below where the runtime has the symbol. */
  declare [Symbol.asyncDispose]: () => Promise<void>;

  private _readables = new WeakMap() as TWeakMapOf<AtscriptDbReadable>;

  /** All tables created in this space — used for reverse FK lookup during cascade. */
  private _allTables = new Set<AtscriptDbTable>();

  /**
   * Per-table-name memo of {@link _getCascadeTargets} / {@link _getFkLookupTarget}
   * — both scan every table; cleared whenever a table is added.
   */
  private _cascadeTargets = new Map<string, TCascadeTarget[]>();
  private _fkLookupTargets = new Map<string, TFkLookupTarget | undefined>();
  /** Memo of {@link getReferencedFields} (schema → table → fields), reset whenever a table is added. */
  private _referencedFields?: Map<string | undefined, Map<string, Set<string>>>;

  /** Every table / view handle the space created — flagged closed on {@link close}. */
  private _handles = new Set<AtscriptDbReadable>();

  /** Lazily created adapter for administrative ops (drop table/view) that don't need a registered readable. */
  private _adminAdapter?: BaseDbAdapter;

  /** Every adapter this space created (tables, views, admin) — disposed on close. */
  private _adapters = new Set<BaseDbAdapter>();

  private _onClose?: () => void | Promise<void>;
  private _closing?: Promise<void>;

  protected readonly logger: TGenericLogger;

  /** Encryption service for `@db.encrypted` fields — validated eagerly at construction. */
  protected readonly _encryption?: DbEncryption;

  /** {@link TDbSpaceOptions.unwritable}, handed to every table. */
  private readonly _unwritable: "strip" | "reject" = "strip";

  /**
   * @param adapterFactory - Creates a fresh adapter per table/view.
   * @param loggerOrOptions - Either a logger (legacy signature) or a
   *   {@link TDbSpaceOptions} bag carrying `logger` and/or `encryption`.
   */
  constructor(
    protected readonly adapterFactory: TAdapterFactory,
    loggerOrOptions?: TGenericLogger | TDbSpaceOptions,
  ) {
    if (loggerOrOptions && typeof (loggerOrOptions as TGenericLogger).error === "function") {
      this.logger = loggerOrOptions as TGenericLogger;
    } else {
      const options = (loggerOrOptions ?? {}) as TDbSpaceOptions;
      this.logger = options.logger ?? NoopLogger;
      this._onClose = options.onClose;
      if (options.encryption) {
        this._encryption = new DbEncryption(options.encryption);
      }
      const unwritable = options.unwritable ?? "strip";
      if (unwritable !== "strip" && unwritable !== "reject") {
        throw new Error(
          `DbSpace option "unwritable" must be "strip" or "reject", got ${JSON.stringify(unwritable)}`,
        );
      }
      this._unwritable = unwritable;
    }
  }

  /**
   * This space for the rows of one owner: its tables and views are bound
   * already (`@db.table.ownedBy`), and nothing in it leads to the rows of
   * somebody else.
   *
   * ```typescript
   * const books = db.of({ tenantId })
   * await books.getTable(Invoice).findMany({ filter: { state: 'open' }, controls: {} })
   * ```
   *
   * @param owner - an object with a value for each owner field, by name.
   * @throws DbError `OWNER_INVALID` when a value is empty or no value.
   */
  of(owner: Readonly<Record<string, string | number>>): DbOwnerSpace {
    this._assertOpen();
    return new DbOwnerSpace(this, owner);
  }

  /**
   * Auto-detects whether the type is a table or view and returns the
   * appropriate instance. Uses `@db.view` or `@db.view.for` presence to distinguish.
   */
  get<T extends TAtscriptAnnotatedType>(type: T, logger?: TGenericLogger): AtscriptDbReadable<T> {
    this._assertOpen();
    if (isViewType(type)) {
      return this.getView(type, logger);
    }
    return this.getTable(type, logger);
  }

  /**
   * Returns the table for the given annotated type.
   * Creates the table + adapter on first access, caches for subsequent calls.
   * A table with an owner (`@db.table.ownedBy`) has no rows to give before
   * `of(owner)` or `ofAll()` says whose are meant.
   */
  getTable<T extends TOwnedType>(type: TKnown<T>, logger?: TGenericLogger): OwnedDbTable<T>;
  getTable<T extends TAtscriptAnnotatedType>(type: T, logger?: TGenericLogger): AtscriptDbTable<T>;
  getTable<T extends TAtscriptAnnotatedType>(type: T, logger?: TGenericLogger): AtscriptDbTable<T> {
    this._assertOpen();
    let readable = this._readables.get(type) as AtscriptDbTable<T> | undefined;
    if (!readable) {
      assertNotAlias(type);
      const adapter = this._createAdapter();
      readable = new AtscriptDbTable<T>(
        type,
        adapter as any,
        logger || this.logger,
        (t) => this.get(t) as any,
        (t) => {
          const resolved = this.get(t);
          return resolved instanceof AtscriptDbTable ? (resolved as any) : undefined;
        },
      );
      this._allTables.add(readable as AtscriptDbTable);
      this._cascadeTargets.clear();
      this._fkLookupTargets.clear();
      this._referencedFields = undefined;
      readable.setCascadeResolver((tableName) => this._getCascadeTargets(tableName));
      readable.setFkLookupResolver((tableName, owner) =>
        owner
          ? this._findTable(tableName)?._ownedFkTarget(owner)
          : this._getFkLookupTarget(tableName),
      );
      readable.setEncryption(this._encryption);
      readable.setUnwritable(this._unwritable);
      this._readables.set(type, readable as AtscriptDbReadable);
      this._handles.add(readable as AtscriptDbReadable);
    }
    return readable as AtscriptDbTable<T>;
  }

  /**
   * Returns the view for the given annotated type.
   * Creates the view + adapter on first access, caches for subsequent calls.
   * On an adapter without native views (`supportsNativeViews()`) a
   * managed view reads through its entry table; one that is not a
   * projection view (`AtscriptDbView.readThroughProblems`) throws, every call.
   * So does a `@db.view.writable` view whose rows are not 1:1 with its entry
   * table's (`AtscriptDbView.writableRefusal`).
   */
  getView<T extends TOwnedType>(type: TKnown<T>, logger?: TGenericLogger): OwnedDbView<T>;
  getView<T extends TAtscriptAnnotatedType>(type: T, logger?: TGenericLogger): AtscriptDbView<T>;
  getView<T extends TAtscriptAnnotatedType>(type: T, logger?: TGenericLogger): AtscriptDbView<T> {
    const view = this._getViewUnchecked(type, logger);
    const refusal = readThroughRefusal(view as AtscriptDbView) ?? view.writableRefusal();
    if (refusal !== undefined) throw new Error(refusal);
    return view;
  }

  /**
   * @internal {@link getView} without its refusals — schema sync reports them
   * in its pre-flight, with the view's other problems.
   */
  _getViewUnchecked<T extends TAtscriptAnnotatedType>(
    type: T,
    logger?: TGenericLogger,
  ): AtscriptDbView<T> {
    this._assertOpen();
    let readable = this._readables.get(type) as AtscriptDbView<T> | undefined;
    // Asked of the type: a table already used here would come back as if it were a view.
    if (!isViewType(type) && !aliasTargetOf(type)) {
      throw new Error(`"${type.id ?? ""}" is a table, not a view — use getTable()`);
    }
    if (!readable) {
      assertNotAlias(type);
      readable = new AtscriptDbView<T>(
        type,
        this._viewAdapter(type) as any,
        logger || this.logger,
        (t) => this.get(t) as any,
      );
      readable.setEncryption(this._encryption);
      this._readables.set(type, readable as AtscriptDbReadable);
      this._handles.add(readable as AtscriptDbReadable);
    }
    return readable as AtscriptDbView<T>;
  }

  /**
   * A view's adapter: a factory-fresh one, unless it has no native views
   * (`supportsNativeViews()`) — then a managed view over a table reads
   * through that table's adapter ({@link ViewReadThroughAdapter}).
   */
  private _viewAdapter(type: TAtscriptAnnotatedType): BaseDbAdapter {
    const adapter = this._createAdapter();
    if (adapter.supportsNativeViews()) return adapter;
    const entry = viewEntryType(type);
    if (!entry || isViewType(entry) || aliasTargetOf(entry)) return adapter;
    return new ViewReadThroughAdapter(this.getTable(entry)._store);
  }

  /**
   * Returns the adapter for the given annotated type.
   * Creates the table/view + adapter on first access if needed.
   * The one of a table with an owner answers questions and opens
   * transactions; `getTable(type).ofAll().dbAdapter` also reaches rows.
   */
  getAdapter(type: TAtscriptAnnotatedType): BaseDbAdapter {
    this._assertOpen();
    const readable = this.get(type);
    return readable.dbAdapter;
  }

  /**
   * Drops a table by name. Used by schema sync to remove tables no longer in the schema.
   * See `BaseDbAdapter.dropTableByName` for an adapter that does not support it.
   */
  async dropTableByName(tableName: string, schema?: string): Promise<void> {
    this._assertOpen();
    await this._getAdminAdapter().dropTableByName(tableName, schema);
  }

  /**
   * Drops a view by name. Used by schema sync to remove views no longer in the schema.
   * `schema` — the view's `@db.schema`, when it declares one.
   * See `BaseDbAdapter.dropViewByName` for an adapter that does not support it.
   */
  async dropViewByName(viewName: string, schema?: string): Promise<void> {
    this._assertOpen();
    await this._getAdminAdapter().dropViewByName(viewName, schema);
  }

  /**
   * Drops a group of mutually referencing tables as one operation.
   * Used by schema sync to remove a foreign-key cycle no longer in the schema.
   */
  async dropTablesByName(
    tableNames: string[],
    schemas?: ReadonlyArray<string | undefined>,
  ): Promise<void> {
    this._assertOpen();
    await this._getAdminAdapter().dropTablesByName(tableNames, schemas);
  }

  /**
   * Live foreign keys referencing `tableName`, or `undefined` when the
   * adapter cannot introspect them. Used by schema sync for drop ordering
   * and surviving-reference checks of tables without a registered readable.
   */
  async getReferencingForeignKeys(
    tableName: string,
    schema?: string,
  ): Promise<TReferencingForeignKey[] | undefined> {
    this._assertOpen();
    const adapter = this._getAdminAdapter();
    return adapter.getReferencingForeignKeys?.(tableName, schema);
  }

  /**
   * Whether an object (table or view) named `name` exists — in `schema`, else
   * the connection's default — or `undefined` when the adapter cannot tell
   * (no `getObjectKind`). Used by schema sync for view sources and FK targets
   * outside the inventory.
   */
  async objectExists(name: string, schema?: string): Promise<boolean | undefined> {
    this._assertOpen();
    const adapter = this._getAdminAdapter();
    return adapter.getObjectKind
      ? (await adapter.getObjectKind(name, schema)) !== undefined
      : undefined;
  }

  /**
   * A factory-fresh adapter with NO registered readable. Only the name-taking
   * primitives may run on it (`dropTableByName`, `dropViewByName`,
   * `dropTablesByName`, `getReferencingForeignKeys`) — adapters derive the
   * schema for those from the driver/connection, not from a bound table.
   */
  private _getAdminAdapter(): BaseDbAdapter {
    return (this._adminAdapter ??= this._createAdapter());
  }

  /**
   * A factory-fresh adapter that knows its space (see `BaseDbAdapter.registerSpace`).
   * Optional call: an adapter built against an older `@atscript/db` copy lacks it.
   */
  private _createAdapter(): BaseDbAdapter {
    const adapter = this.adapterFactory();
    (adapter as Partial<Pick<BaseDbAdapter, "registerSpace">>).registerSpace?.(this);
    this._adapters.add(adapter);
    return adapter;
  }

  /** `true` once {@link close} was called. */
  get closed(): boolean {
    return this._closing !== undefined;
  }

  /** Throws `SPACE_CLOSED` once the space is closed. */
  private _assertOpen(): void {
    if (this._closing) throw spaceClosedError();
  }

  /**
   * Closes the space: marks it closed, disposes every adapter it created, then
   * runs the `onClose` hook (the `createAdapter` helpers close their driver
   * there). Idempotent — every call returns the first call's promise. Every
   * step is attempted; failures are collected into an `AggregateError`.
   *
   * It does not cancel or drain in-flight queries: call it after the server
   * stopped accepting requests. After close, `get*` and operations on existing
   * table/view handles throw `DbError("SPACE_CLOSED")`.
   */
  close(): Promise<void> {
    return (this._closing ??= this._doClose());
  }

  private async _doClose(): Promise<void> {
    for (const readable of this._handles) readable._spaceClosed = true;
    const errors: unknown[] = [];
    for (const adapter of this._adapters) {
      try {
        await adapter.dispose?.();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this._onClose?.();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw aggregateFailure("DbSpace close failed", errors);
    }
  }

  /**
   * The fields of table `tableName` (in `@db.schema` `schema`, if any) —
   * logical paths — that a foreign key of a table registered in this space
   * references. For adapters whose column types depend on it (MySQL makes a
   * referenced string a `VARCHAR`): schema sync registers every type it syncs
   * before it maps any of them.
   */
  getReferencedFields(tableName: string, schema?: string): ReadonlySet<string> {
    this._referencedFields ??= this._scanReferencedFields();
    return this._referencedFields.get(schema)?.get(tableName) ?? NO_FIELDS;
  }

  private _scanReferencedFields(): Map<string | undefined, Map<string, Set<string>>> {
    const bySchema = new Map<string | undefined, Map<string, Set<string>>>();
    for (const table of this._allTables) {
      let foreignKeys: Iterable<TDbForeignKey>;
      try {
        foreignKeys = table.foreignKeys.values();
      } catch {
        // A model that fails to build reports that itself, on its own
        // access — it must not break the type mapping of other tables.
        continue;
      }
      for (const fk of foreignKeys) {
        let byTable = bySchema.get(fk.targetSchema);
        if (!byTable) bySchema.set(fk.targetSchema, (byTable = new Map()));
        let fields = byTable.get(fk.targetTable);
        if (!fields) byTable.set(fk.targetTable, (fields = new Set()));
        for (const field of fk.targetFields) fields.add(field);
      }
    }
    return bySchema;
  }

  /**
   * Finds all child tables with FKs pointing to the given parent table name —
   * every key, with or without an `onDelete` action (the integrity strategy
   * picks the ones it acts on). Accesses `table.foreignKeys` which triggers
   * `_flatten()` if needed.
   */
  private _getCascadeTargets(tableName: string): TCascadeTarget[] {
    let targets = this._cascadeTargets.get(tableName);
    if (targets === undefined) {
      targets = this._scanCascadeTargets(tableName);
      this._cascadeTargets.set(tableName, targets);
    }
    return targets;
  }

  private _scanCascadeTargets(tableName: string): TCascadeTarget[] {
    const targets: TCascadeTarget[] = [];
    for (const table of this._allTables) {
      for (const fk of table.foreignKeys.values()) {
        if (fk.targetTable === tableName) {
          targets.push({
            fk,
            childTable: table.tableName,
            defaults: () => table._literalDefaults(fk.fields),
            // (a cascade follows the key whoever owns the child, as a database's own does)
            deleteMany: (filter) => table._unowned().deleteMany(filter as any),
            // the cascade's own write: a create-only foreign key is cleared too
            updateMany: (filter, data) =>
              table._unowned().updateMany(filter as any, data as any, SERVER_WRITE),
            count: (filter) => table._unowned().count({ filter: filter as any }),
          });
        }
      }
    }
    return targets;
  }

  /**
   * Resolves a table name to a queryable target for FK validation.
   * Searches all registered tables for one with the matching table name.
   */
  private _getFkLookupTarget(tableName: string): TFkLookupTarget | undefined {
    if (this._fkLookupTargets.has(tableName)) {
      return this._fkLookupTargets.get(tableName);
    }
    const target = this._scanFkLookupTarget(tableName);
    this._fkLookupTargets.set(tableName, target);
    return target;
  }

  private _scanFkLookupTarget(tableName: string): TFkLookupTarget | undefined {
    const table = this._findTable(tableName);
    return table && fkLookupTargetOf(table._unowned());
  }

  private _findTable(tableName: string): AtscriptDbTable | undefined {
    for (const table of this._allTables) {
      if (table.tableName === tableName) return table;
    }
    return undefined;
  }
}

// `await using space = createAdapter(...)` — only where the runtime defines the symbol.
if (typeof Symbol.asyncDispose === "symbol") {
  DbSpace.prototype[Symbol.asyncDispose] = function (this: DbSpace) {
    return this.close();
  };
}

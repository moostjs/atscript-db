import type { TAtscriptAnnotatedType, TAtscriptDataType } from "@atscript/typescript/utils";
import type {
  AtscriptDbReadable,
  AtscriptDbTable,
  FilterExpr,
  TCrudPermissions,
  TDbInsertIgnoreResult,
  TDbInsertResult,
  TDbRemoveGuardContext,
  TDbUpdateResult,
  TDbWriteAction,
  TDbWriteCheckContext,
  TDbWriteGuardContext,
  TDeleteOptions,
  TTransactionOptions,
  TWriteOptions,
  ValidatorMode,
} from "@atscript/db";
import {
  DbError,
  isEmptyObject,
  isPlainObject,
  reconcileCas,
  writableViewReadOnlyFields,
} from "@atscript/db";
import {
  Body,
  Delete,
  Header,
  HttpError,
  httpKind,
  Patch,
  Post,
  Put,
  Url,
} from "@moostjs/event-http";
import { current, Inherit, Inject, Moost, Optional, Param } from "moost";

import { omitKeys } from "./actions/rows-by-id";
import { AsDbReadableController } from "./as-db-readable.controller";
import { TABLE_DEF } from "./decorators";
import { badRequest, invalidQuery, notFoundError } from "./http-errors";
import { OneIdQuery } from "./one-query";
import { dbErrorToHttp } from "./validation-interceptor";
import { assertWritableBinding, isWritableView, rowSourceOf } from "./writable-view";

const SHAPE_MESSAGE = "Expected an object";

const NO_FIELDS: ReadonlySet<string> = new Set();

const RETURN_REPRESENTATION = /^return\s*=\s*"?representation"?$/i;

/** `Prefer: return=representation` among the header's comma-separated preferences (RFC 7240). */
function prefersRepresentation(prefer: string | undefined): boolean {
  if (!prefer) return false;
  return prefer.split(",").some((p) => RETURN_REPRESENTATION.test(p.split(";")[0]!.trim()));
}

/**
 * Shape gate: a write body must be a plain object (single
 * actions) or an array of plain objects (`*Many`). Anything else — `null`, a
 * primitive, `[1, "x"]` — is rejected with the validator envelope BEFORE any
 * hook runs, so `onWrite` / `guardWrite` never see a non-object.
 */
function assertWriteShape(payload: unknown): void {
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      if (!isPlainObject(payload[i])) throw badRequest(`[${i}]`, SHAPE_MESSAGE, "EXPECTED_OBJECT");
    }
    return;
  }
  if (!isPlainObject(payload)) throw badRequest("", SHAPE_MESSAGE, "EXPECTED_OBJECT");
}

/** The write mode each write action validates and normalizes its rows in. */
const WRITE_MODE: Readonly<Record<TDbWriteAction, ValidatorMode>> = {
  insert: "insert",
  insertMany: "insert",
  replace: "replace",
  replaceMany: "replace",
  update: "patch",
  updateMany: "patch",
};

/** `true` when `data` still has the shape the endpoint received (object, or array of objects for `*Many`). */
function hasWriteShape(data: unknown, many: boolean): boolean {
  if (!many) return isPlainObject(data);
  return Array.isArray(data) && data.every(isPlainObject);
}

/** `path` of `table`, or of a related table it leads to, is `@db.writeOnly`, or inside of such an object. */
function isWriteOnly(table: AtscriptDbReadable<any>, path: string): boolean {
  let at = "";
  for (const name of path.split(".")) {
    const target = at === "" ? table.relatedTable(name) : undefined;
    if (target) {
      return isWriteOnly(target as AtscriptDbReadable<any>, path.slice(name.length + 1));
    }
    at += at === "" ? name : `.${name}`;
    if (table.flatMap.get(at)?.metadata.has("db.writeOnly")) return true;
  }
  return false;
}

/**
 * Full CRUD database controller for Moost that works with any `AtscriptDbTable` +
 * `BaseDbAdapter`. Extends {@link AsDbReadableController} with write operations.
 *
 * Subclass and provide the table via DI:
 * ```ts
 * ‎@TableController(usersTable)
 * export class UsersController extends AsDbController<typeof UserModel> {}
 * ```
 *
 * ### A table's read model
 *
 * Bound to a `@db.view.writable` view (which `extends` its `@db.view.for`
 * table), the controller reads through the view and writes to the table:
 * {@link table} is the entry table, every read endpoint answers view rows
 * (join columns, `@db.compute` and `@db.compute.host` fields included), and
 * writes drop the view's own fields from each body item. The row overlay
 * ({@link transformFilter}) is written in the view's terms; write-side
 * policies run against the TABLE and must name table fields (`checkWrite`'s
 * `ctx.count`, `guardWrite` / `guardRemove`'s `current()`). Boot fails when
 * the view's rows are not 1:1 with the table's (`AtscriptDbView.writableRefusal`).
 * Any other view is a boot error — serve it with {@link AsDbReadableController}.
 *
 * ### Write pipeline
 *
 * ```
 * prepareRequest (when implemented) → shape gate (400)
 *   → onWrite / onRemove (outside any transaction)
 *   → table op — the table's own transaction: validate → guardWrite / guardRemove
 *                (only when overridden) → re-validate → write → nested phases
 *                → checkWrite (only when overridden)
 *   → 404 / 409 disambiguation
 * ```
 *
 * The guard is the table's `guard` write option (`TWriteOptions.guard` /
 * `TDeleteOptions.guard`); overriding `guardWrite` / `guardRemove` is the
 * switch that passes it. `checkWrite` is the `check` write option, with
 * the same switch. Built-in failures are THROWN as `HttpError`
 * (wire-identical to returning them; a throw also rolls back a user-level
 * `withTransaction` wrapper).
 */
@Inherit()
export class AsDbController<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
  DataType = TAtscriptDataType<T>,
> extends AsDbReadableController<T, DataType> {
  // `.table` (writable accessor) is inherited from AsDbReadableController —
  // guarded there with an instanceof check instead of this class's old cast.

  constructor(
    app: Moost,
    @Inject(TABLE_DEF)
    @Optional()
    table?: AtscriptDbTable<T>,
  ) {
    super(app, table);
    assertWritableBinding(this.readable, new.target.name);
    this._readOnlyFields = this.readable.isView
      ? writableViewReadOnlyFields(this.readable.type)
      : NO_FIELDS;
    const proto = AsDbController.prototype as AsDbController;
    this._baseOnWrite = this.onWrite === proto.onWrite;
    const writeArgs = this._hookArgs<TWriteOptions<any>>(
      this.guardWrite !== proto.guardWrite
        ? (ctx: TDbWriteGuardContext<DataType>) => this.guardWrite(ctx)
        : undefined,
      this.usesCheckWrite() ? (ctx: TDbWriteCheckContext) => this.checkWrite(ctx) : undefined,
    );
    // A client's payload may not reach related rows unless the table opts in
    // (`@db.depth.limit`), a `@db.rel.to` object's row included.
    this._writeArgs = this.readable.relations?.size
      ? [{ ...writeArgs[0], countToLevels: true }]
      : writeArgs;
    this._removeArgs = this._hookArgs<TDeleteOptions<any>>(
      this.guardRemove !== proto.guardRemove
        ? (ctx: TDbRemoveGuardContext<DataType>) => this.guardRemove(ctx)
        : undefined,
    );
  }

  protected override buildCrud(): TCrudPermissions {
    const source = rowSourceOf(this.readable);
    // Rows of a time series are inserted; no request names, changes or removes one.
    if (source.timeSeries) {
      const { one: _one, ...reads } = super.buildCrud();
      return { ...reads, insert: [] };
    }
    const crud: TCrudPermissions = {
      ...super.buildCrud(),
      // `insert` lists the POST controls: `onConflict` (`?$onConflict=ignore`)
      // when the adapter implements `insertManyIgnore`.
      insert: source.dbAdapter?.supportsInsertIgnore() ? ["onConflict"] : [],
    };
    // No request changes or removes a row of an append-only table.
    return source.appendOnly ? crud : { ...crud, update: [], replace: [], remove: [] };
  }

  // ── Hooks (overridable) ────────────────────────────────────────────────

  /**
   * Intercepts write operations with the UNTRUSTED body (after the shape gate:
   * an object, or an array of objects), as the write will store it: the
   * type's `@normalize.*` applied — not
   * yet given defaults or validated. The caller's body object is not
   * modified; what the hook returns is normalized and validated by the
   * table. Runs outside any transaction. Return
   * the data in the shape received — an object, or an array of objects for
   * the `*Many` actions; anything else (including `undefined`) aborts with
   * 500 "Not saved". Return an `Error` instance to respond with that error
   * (it is not passed on as data); throw to respond with
   * the thrown error's status. May be async (e.g. to enrich payloads from
   * session / permissions).
   */
  protected onWrite(action: TDbWriteAction, data: unknown): unknown {
    return data;
  }

  /**
   * Intercepts delete operations. Receives the id {@link resolveRowIds}
   * resolved (the one the request carried when it is not overridden).
   * Return `undefined` to abort (500 "Not
   * deleted"); return an `Error` instance to respond with that error.
   * Runs outside any transaction. May be async (e.g. to resolve composite
   * ids from external state).
   */
  protected onRemove(id: unknown): unknown {
    return id;
  }

  /**
   * Validated-stage write guard. Overriding it is the switch:
   * the override is passed to the table as its `guard` write option and runs
   * once inside the table's own transaction, after defaults + validation and
   * before encryption / nested-relation phases. `ctx.rows` are the validated
   * rows (defaults applied on insert/replace; `$cas` removed on update) and
   * may be enriched in place — the table validates them again afterwards.
   * Reject by throwing (an `HttpError` is recommended): the transaction rolls
   * back and the error propagates unchanged. Unmodified controllers pass no
   * guard and pay nothing.
   *
   * Do not swallow `DbError`s (on PostgreSQL the transaction is aborted after
   * a failed statement), and do not await external I/O on SQLite (the guard
   * holds the connection). On MongoDB replica sets the transaction callback —
   * and therefore this guard — may run more than once on transient errors.
   */
  protected guardWrite(_ctx: TDbWriteGuardContext<DataType>): void | Promise<void> {}

  /**
   * Validated-stage remove guard. Same switch semantics as
   * {@link guardWrite}: the override becomes `deleteOne`'s `guard` option and
   * runs inside the table's transaction once `onRemove`'s id resolved to a
   * filter. A missing row still reaches the guard — `ctx.current()` resolves
   * to `null` and the 404 comes after the guard; only an id that cannot be
   * resolved to a filter at all (malformed for the key type) is a 404 before
   * the guard — and, on a `@db.view.writable` view with a row overlay, a row
   * the view does not show inside it.
   */
  protected guardRemove(_ctx: TDbRemoveGuardContext<DataType>): void | Promise<void> {}

  /**
   * Post-write check — a row-level "WITH CHECK". Overriding it
   * is the switch (as with {@link guardWrite}): the override is passed to the
   * table as its `check` write option and runs once per insert / replace /
   * update call (bulk forms included), inside the table's transaction, AFTER
   * the main write and every nested-relation phase. `ctx.filters` holds one
   * exact primary-key filter per written row; `ctx.count(filter)` counts
   * inside the same transaction — e.g. verify that no write moves a row out of
   * a policy filter. Whose row may be written at all belongs into
   * {@link guardWrite}: a write that fails earlier, at a limit or a unique
   * key, never comes here, and its error would tell about a foreign row.
   *
   * ```ts
   * protected async checkWrite(ctx: TDbWriteCheckContext) {
   *   const n = await ctx.count({ $and: [{ $or: ctx.filters }, tenantFilter()] })
   *   if (n !== ctx.filters.length) throw new HttpError(403)
   * }
   * ```
   *
   * Throw to reject: the transaction rolls back and the error propagates
   * unchanged. When `ctx.transactional` is `false` (the adapter's
   * transaction is a pass-through, e.g. a standalone MongoDB) the write is
   * already durable — validate before the write instead (`guardWrite`).
   * Removes have no post-image and never call it.
   */
  protected checkWrite(_ctx: TDbWriteCheckContext): void | Promise<void> {}

  /**
   * The fields (dot-paths) the caller of a `PUT` may not write: a row
   * {@link onWrite} returned without a value for one keeps the stored value,
   * a required field included, instead of resetting it — the table's `keep`
   * write option. For a permission layer whose `onWrite` drops such fields
   * from the body; a value `onWrite` leaves in or adds is written. Called once
   * per request, after `onWrite`. Default: none.
   */
  protected keptOnReplace(
    _action: "replace" | "replaceMany",
  ): readonly string[] | undefined | Promise<readonly string[] | undefined> {
    return undefined;
  }

  /**
   * Whether the table's writes run {@link checkWrite} — by default, when it is
   * overridden. A time series ({@link table}`.timeSeries`) cannot read a
   * written row back and refuses such a write, so a base class that overrides
   * `checkWrite` for every table answers `false` there — only if it checks
   * the submitted rows before the write ({@link guardWrite}). Asked once, when
   * the controller is created.
   */
  protected usesCheckWrite(): boolean {
    return this.checkWrite !== (AsDbController.prototype as AsDbController).checkWrite;
  }

  // ── Transactions ───────────────────────────────────────────────────────

  /**
   * Runs `fn` inside the bound table's adapter transaction (nested calls
   * join it). For custom actions and routes that need one transaction across
   * several table operations. `opts.isolation` sets the
   * level of the transaction this call opens, `opts.join`
   * how a nested call checks it — see `TTransactionOptions`. Inside it,
   * `this.table.findOne(q, { lock: 'update' })` is a locking read (never
   * reachable from a URL — it is a server-side option only).
   */
  protected withTransaction<R>(fn: () => Promise<R>, opts?: TTransactionOptions): Promise<R> {
    return this.table.getAdapter().withTransaction(fn, opts);
  }

  // ── Write pipeline internals ───────────────────────────────────────────

  // The controller's `DataType` and the table's `TAtscriptDataType<T>` are the
  // same type by default but independent generics, so the options are typed
  // loosely here and narrowed at the guard signature.

  /**
   * A `@db.view.writable` view's own fields (join columns, `@db.compute`,
   * `@db.compute.host`) — read-only: {@link _writeBody} drops them. Empty on
   * a table.
   */
  private readonly _readOnlyFields: ReadonlySet<string>;
  /** `onWrite` is not overridden: the body passes through it as is. */
  private readonly _baseOnWrite: boolean;
  /** The table write call's trailing options — see {@link _hookArgs}; `countToLevels` on a table with relations. */
  private readonly _writeArgs: [] | [TWriteOptions<any>];
  /** `deleteOne`'s trailing options — see {@link _hookArgs}. */
  private readonly _removeArgs: [] | [TDeleteOptions<any>];

  /**
   * A table call's trailing options, built once: `guard` / `check` only when
   * the matching hook is overridden, `isFieldVisible` only when `hasField`
   * is (an id or a PK-less payload never resolves through a hidden unique
   * key) — else nothing, so an unmodified controller calls the table exactly
   * as before.
   */
  private _hookArgs<O extends TWriteOptions<any> | TDeleteOptions<any>>(
    guard: O["guard"] | undefined,
    check?: TWriteOptions<any>["check"],
  ): [] | [O] {
    const opts = { ...this._idOpts } as O;
    if (guard) opts.guard = guard;
    if (check) (opts as TWriteOptions<any>).check = check;
    return isEmptyObject(opts as Record<string, unknown>) ? [] : [opts];
  }

  /** The table call's trailing options of a replace: {@link _writeArgs}, with {@link keptOnReplace}. */
  private async _replaceArgs(
    action: "replace" | "replaceMany",
  ): Promise<[] | [TWriteOptions<any>]> {
    // (a writable view's own fields are not the table's: a write never carries them)
    const { readable, table } = this;
    const keep = (await this.keptOnReplace(action))?.filter(
      (path) => table.flatMap.has(path) || !readable.flatMap.has(path),
    );
    return keep?.length ? [{ ...this._writeArgs[0], keep }] : this._writeArgs;
  }

  /** Resolves a hook result: `undefined` aborts with `abortMessage`, an `Error` is thrown, anything else passes. */
  private async _checkHook(pending: unknown, abortMessage: string): Promise<unknown> {
    const result = await pending;
    if (result === undefined) {
      throw new HttpError(500, abortMessage);
    }
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }

  /**
   * Runs `onWrite` on the body as the write will store it (`@normalize.*`
   * applied) and re-applies the shape gate to its output (a
   * non-object is a 500 "Not saved"). A `@db.view.writable` view's read-only
   * fields are dropped from each item first, so a full view
   * row writes back; any other unknown key still fails the table's validator.
   * An insert without an `onWrite` override is not normalized here: the
   * table normalizes it at the write root, and nothing reads it before.
   */
  private async _writeBody(
    action: TDbWriteAction,
    payload: unknown,
    many: boolean,
  ): Promise<Record<string, unknown> | Array<Record<string, unknown>>> {
    const writable = this._writable(
      payload as Record<string, unknown> | Array<Record<string, unknown>>,
    );
    const mode = WRITE_MODE[action];
    const body =
      this._baseOnWrite && mode === "insert"
        ? writable
        : this.table.normalizePayload(writable, mode);
    // (before `onWrite`, which may add operators of the server and drop fields of the body)
    const sent = mode === "patch" ? this.table.limitedOperators(body) : [];
    const data = await this._checkHook(this.onWrite(action, body), "Not saved");
    if (!hasWriteShape(data, many)) {
      throw new HttpError(500, "Not saved");
    }
    if (sent.length > 0) await this._refuseBlindOperators(sent, data as Record<string, unknown>);
    return data as Record<string, unknown> | Array<Record<string, unknown>>;
  }

  /**
   * Refuses `$inc` / `$dec` / `$mul` on a field with a limit that the caller
   * may not read, before anything is read: whether the limit refuses the
   * operator would tell the stored number step by step.
   */
  private async _refuseBlindOperators(
    sent: readonly string[],
    data: Record<string, unknown>,
  ): Promise<void> {
    const written = new Set(this.table.limitedOperators(data));
    const paths = sent.filter((path) => written.has(path));
    if (paths.length === 0) return;
    const readable = await this.readableFields(paths);
    const blind = paths.find((path) => !readable.includes(path) || isWriteOnly(this.table, path));
    if (blind !== undefined) {
      throw badRequest(
        blind,
        `$inc, $dec and $mul are not permitted on "${blind}": it has a limit and cannot be read`,
        "FIELD_OP_UNREADABLE",
        { params: { field: blind } },
      );
    }
  }

  /**
   * Those of `paths` (`hours`, `lines.qty`) that the caller of a `PATCH` may
   * read. Asked for the fields with a limit that the body changes with
   * `$inc` / `$dec` / `$mul`; one that is left out is a 400
   * (`FIELD_OP_UNREADABLE`). `@db.writeOnly` fields are refused anyway.
   * Default: what {@link hasField} shows. For a permission layer whose
   * `hasField` answers by the rights to write: answer by those to read.
   */
  protected readableFields(
    paths: readonly string[],
  ): readonly string[] | Promise<readonly string[]> {
    return paths.filter((path) => this.fieldVisibility.isVisible(path));
  }

  /** Each item of `payload` without {@link _readOnlyFields} (`omitKeys`: a copy only when it carries one). */
  private _writable(
    payload: Record<string, unknown> | Array<Record<string, unknown>>,
  ): Record<string, unknown> | Array<Record<string, unknown>> {
    const readOnly = this._readOnlyFields;
    if (readOnly.size === 0) return payload;
    return Array.isArray(payload)
      ? payload.map((item) => omitKeys(item, readOnly))
      : omitKeys(payload, readOnly);
  }

  /**
   * Normalises the OCC shape of one write item in place through the shared
   * `reconcileCas`: a top-level `version` field in a write
   * body is a `$cas` directive, not a SET — it is lifted to
   * `$cas: { [versionColumn]: version }`; a raw SDK-shaped `$cas` is accepted
   * as sent; both present with different values → 400 at `$cas`; a malformed
   * `$cas` reports `separateCas`'s own message. Returns `true` iff the item is
   * CAS-bearing — callers use this to gate the 404/409 disambiguation
   * `findOne` on `matchedCount === 0`. On a non-versioned table nothing is
   * lifted and a raw `$cas` reaches the table, which rejects it.
   */
  private _resolveCas(
    item: Record<string, unknown>,
    versionColumn: string | undefined,
    pathPrefix = "",
  ): boolean {
    if (versionColumn === undefined) return false;
    try {
      // A `@db.column.version.token` column lifts a string
      const token = this.table.versionToken || undefined;
      return reconcileCas(item, versionColumn, "cas", token) !== undefined;
    } catch (error) {
      if (error instanceof DbError) {
        // The core's answer to the same error (its code kept), under the item's path.
        throw dbErrorToHttp(
          new DbError(
            error.code,
            error.errors.map((e) => ({ ...e, path: `${pathPrefix}${e.path}` })),
            error.message,
          ),
        );
      }
      throw error;
    }
  }

  /**
   * Bulk auto-lift: each item carries its own `version` → `$cas`.
   * NOTE: per-item conflict disambiguation in the response body is deferred
   * (§6.4) — the aggregate `{ matchedCount, modifiedCount }` surfaces partial
   * application; callers can detect mismatches via `matchedCount < N` (`modifiedCount` may
   * be lower for unchanged values, e.g. a version-exempt patch on MySQL / Mongo).
   */
  private _resolveBulkCas(
    rows: Array<Record<string, unknown>>,
    versionColumn: string | undefined,
  ): void {
    if (versionColumn === undefined) return;
    for (let i = 0; i < rows.length; i++) {
      this._resolveCas(rows[i]!, versionColumn, `[${i}].`);
    }
  }

  /**
   * Deletes by id (guard forwarded when overridden) and maps "nothing
   * deleted" to 404. The row overlay ({@link rowOverlay}) is
   * the delete's `scope`: the id resolves among in-scope rows only and an
   * out-of-scope row is not deleted — a 404, exactly like a missing one.
   *
   * On a `@db.view.writable` view the overlay is written in
   * the view's terms — it may name a join column or a `@db.compute` field
   * the table lacks — so the id is resolved through the view inside it first
   * (no row: the 404, before the guard), and the table deletes the row the id
   * addresses only while it holds that view row's primary key.
   */
  private async _deleteOrThrow(id: unknown, overlay: FilterExpr | undefined): Promise<unknown> {
    let scope = overlay;
    if (overlay && isWritableView(this.readable)) {
      const keys = this.table.primaryKeys;
      const row = (await this.readable.findOneByRow(id, {
        ...this._idOpts,
        scope: overlay,
        controls: { $select: [...keys] },
      })) as Record<string, unknown> | null;
      if (!row) throw notFoundError();
      scope = Object.fromEntries(keys.map((key) => [key, row[key]])) as FilterExpr;
    }
    const args: [] | [TDeleteOptions<any>] = scope
      ? [{ ...this._removeArgs[0], scope }]
      : this._removeArgs;
    const result = await this.table.deleteOne(id as never, ...args);
    if (result.deletedCount < 1) {
      throw notFoundError();
    }
    return result;
  }

  // ── Write Endpoints ─────────────────────────────────────────────────────

  /**
   * **POST /** — inserts one or many records.
   *
   * `?$onConflict=ignore` skips rows colliding on the primary
   * key or a unique index instead of answering 409. The response then is
   * `{ insertedId?, conflict }` for an object body and
   * `{ insertedCount, insertedIds, inserted, conflicts }` for an array body.
   * Any other `$` control on POST answers 400.
   *
   * `Prefer: return=representation` (object body) adds the
   * stored row as `row` — exactly what `GET /one/<insertedId>` would answer
   * the caller ({@link prepareRequest} runs again with `endpoint: "one"`,
   * then the `/one` read pipeline) — and the `Preference-Applied` header,
   * on a controller whose {@link returnRepresentation} returns `true`. The
   * preference is ignored otherwise, for an array body, a skipped conflict,
   * or when that read fails (the row stays out; the insert stands).
   */
  @Post("")
  async insert(
    @Body() payload: unknown,
    @Url() url?: string,
    @Header("prefer") prefer?: string,
  ): Promise<unknown> {
    const { controls } = await this.parseRequest("insert", url ?? "");
    const onConflict = this._readOnConflict(controls);
    assertWriteShape(payload);
    const args: [] | [TWriteOptions<any>] = onConflict
      ? [{ ...this._writeArgs[0], onConflict } as TWriteOptions<any>]
      : this._writeArgs;
    if (Array.isArray(payload)) {
      const rows = await this._writeBody("insertMany", payload, true);
      return this.table.insertMany(rows as never, ...(args as []));
    }
    const row = await this._writeBody("insert", payload, false);
    const result = (await this.table.insertOne(row as never, ...(args as []))) as
      | TDbInsertResult
      | TDbInsertIgnoreResult;
    if (
      result.insertedId === undefined ||
      !this.returnRepresentation() ||
      !prefersRepresentation(prefer)
    ) {
      return result;
    }
    const stored = await this._readRepresentation(result.insertedId);
    if (stored === undefined) return result;
    current().get(httpKind.keys.response)?.setHeader("preference-applied", "return=representation");
    return { ...result, row: stored };
  }

  /**
   * Whether `POST /` answers `Prefer: return=representation` with the stored
   * row. Off by default: the read-back runs inside the insert
   * request, and a permission layer must authorize it as a read. Return
   * `true` only when your {@link prepareRequest} authorizes by `ctx.endpoint`
   * — it runs a second time with `endpoint: "one"` for the read-back, and
   * that call must apply the caller's READ grant, not the insert grant.
   */
  protected returnRepresentation(): boolean {
    return false;
  }

  /** The only POST control: `$onConflict` (`error` | `ignore`). Anything else `$…` → 400. */
  private _readOnConflict(controls: Record<string, unknown>): "ignore" | undefined {
    for (const key of Object.keys(controls)) {
      if (key !== "$onConflict") throw invalidQuery(key, `Unsupported control "${key}" on insert`);
    }
    const mode = controls.$onConflict;
    if (mode !== undefined && mode !== "error" && mode !== "ignore") {
      throw invalidQuery(
        "$onConflict",
        `$onConflict must be "error" or "ignore", got ${JSON.stringify(mode)}`,
      );
    }
    return mode === "ignore" ? "ignore" : undefined;
  }

  /**
   * **PUT /** — fully replaces one or many records matched by primary key.
   *
   * When the table opts into OCC (`@db.column.version`), a top-level `version`
   * field in the body is auto-lifted to `$cas` (§6.2 of VERSION_PROPOSAL.md);
   * a raw `$cas` is accepted as sent. On `matchedCount === 0` for a
   * CAS-bearing write, this disambiguates 404 (row gone) vs 409 (version
   * mismatch) via a single `findOne` after the table call.
   */
  @Put("")
  async replace(@Body() payload: unknown): Promise<unknown> {
    await this.parseRequest("replace");
    assertWriteShape(payload);
    const versionColumn = this.table.versionColumn;

    if (Array.isArray(payload)) {
      const rows = (await this._writeBody("replaceMany", payload, true)) as Array<
        Record<string, unknown>
      >;
      this._resolveBulkCas(rows, versionColumn);
      return this.table.bulkReplace(rows as never, ...(await this._replaceArgs("replaceMany")));
    }

    const row = (await this._writeBody("replace", payload, false)) as Record<string, unknown>;
    const hadCas = this._resolveCas(row, versionColumn);
    const result = (await this.table.replaceOne(
      row as never,
      ...(await this._replaceArgs("replace")),
    )) as TDbUpdateResult;
    if (hadCas && result.matchedCount === 0) {
      throw await this._disambiguateMismatch(row, versionColumn!);
    }
    return result;
  }

  /**
   * **PATCH /** — partially updates one or many records matched by primary key.
   *
   * Same OCC semantics as {@link replace} (§6.2 / §6.3). A PK-only body
   * carrying `version` (or `$cas`) is a real write — the "versioned touch":
   * the CAS statement executes and bumps the version on a hit.
   */
  @Patch("")
  async update(@Body() payload: unknown): Promise<unknown> {
    await this.parseRequest("update");
    assertWriteShape(payload);
    const versionColumn = this.table.versionColumn;

    if (Array.isArray(payload)) {
      const rows = (await this._writeBody("updateMany", payload, true)) as Array<
        Record<string, unknown>
      >;
      this._resolveBulkCas(rows, versionColumn);
      return this.table.bulkUpdate(rows as never, ...this._writeArgs);
    }

    const row = (await this._writeBody("update", payload, false)) as Record<string, unknown>;
    const hadCas = this._resolveCas(row, versionColumn);
    const result = (await this.table.updateOne(
      row as never,
      ...this._writeArgs,
    )) as TDbUpdateResult;
    if (hadCas && result.matchedCount === 0) {
      throw await this._disambiguateMismatch(row, versionColumn!);
    }
    return result;
  }

  /**
   * **DELETE /:id** — removes a single record by primary key.
   */
  @Delete(":id")
  async remove(@Param("id") id: string): Promise<unknown> {
    await this.parseRequest("remove");
    const { id: resolved, overlay } = await this._resolveWithOverlay(id, "remove");
    const resolvedId = await this._checkHook(this.onRemove(resolved), "Not deleted");
    return this._deleteOrThrow(resolvedId, overlay);
  }

  /**
   * **DELETE /?field1=val1&field2=val2** — removes a record by composite key
   * (composite primary key or compound unique index).
   */
  @Delete("")
  async removeComposite(@OneIdQuery() query: Record<string, string>): Promise<unknown> {
    await this.parseRequest("remove");
    // No query removes a row of an insert-only table: the table's own refusal answers.
    const { timeSeries, appendOnly } = this.table;
    const idObj = timeSeries || appendOnly ? query : this.extractIdShape(query);
    if (idObj instanceof HttpError) {
      throw idObj;
    }
    const { id: resolved, overlay } = await this._resolveWithOverlay(idObj, "remove");
    const resolvedId = await this._checkHook(this.onRemove(resolved), "Not deleted");
    return this._deleteOrThrow(resolvedId, overlay);
  }
}

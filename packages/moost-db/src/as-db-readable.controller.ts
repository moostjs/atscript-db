import {
  ValidatorError,
  type TAtscriptAnnotatedType,
  type TAtscriptDataType,
} from "@atscript/typescript/utils";
import type {
  AtscriptDbReadable,
  FilterExpr,
  TQueryPathRefs,
  TCrudPermissions,
  TDbActionInfo,
  TDbIntegerRange,
  TDbActionTargetSummary,
  TDbAvailableActions,
  TDbVersion,
  TFieldMeta,
  THostComputeContext,
  THostSelectSource,
  TIdResolveOptions,
  TMetaResponse,
  TQueryPathOp,
  UniqueryControls,
  Uniquery,
  DbReadQuery,
} from "@atscript/db";
import type { AtscriptDbTable } from "@atscript/db";
import {
  amountOf,
  AGGREGATE_CONTROLS,
  DbError,
  andFilters,
  checkHavingKeys,
  checkSortKeys,
  classifyQueryPath,
  collectQueryPaths,
  findSearchIndex,
  holdsNumbers,
  geoIndexNotFoundMessage,
  normalizeComputedSelect,
  parseSnippet,
  resolveNestedOrThrow,
  searchIndexNotFoundMessage,
  searchMemberKind,
  searchPrefixBounds,
  searchTermIntegerRanges,
  selfOrAncestor,
  siblingPath,
  unlistedFilterOp,
  unsupportedOperatorMessage,
  vectorIndexNotFoundMessage,
  writableViewReadOnlyFields,
} from "@atscript/db";
import { Get, HttpError, MoostHttp, Post, Url } from "@moostjs/event-http";
import { current, routeParamsKey, useRouteParams, type EventContext } from "@wooksjs/event-core";
import { useBody } from "@wooksjs/http-body";
import { Inherit, Inject, Moost, Optional, Param, useControllerContext } from "moost";
import {
  isAggregateExpr,
  isAggregateOfExpr,
  isPlainObject,
  resolveAlias,
  resolveNested,
  type InnerColumn,
} from "@uniqu/core";

import { registerAsDbReadableController } from "./actions/controller-registry";
import type { IdValidationSource } from "./actions/id-validation";
import { discoverRowLevelActions, type TDbActionEnvelope } from "./actions/discover";
import { augmentRowsWithActions, getCandidate, unprojectedOf } from "./actions/list-augmenter";
import { targetInvalid, ActionTargetError, errorEntry } from "./actions/action-target-error";
import {
  ACTION_VERDICTS,
  ALLOWED_ACTIONS,
  AVAILABLE_ACTIONS,
  discoverDelegations,
  hasActionDelegations,
  isAuthRefusal,
  mapToSourceIds,
  runAsController,
  runSourceActionBatch,
  type TDelegateSource,
  type TDelegation,
} from "./actions/delegation";
import { validateMultiId, validateSingleId } from "./actions/id-validation";
import { DEFAULT_MAX_ACTION_IDS, readCurrentActionMeta } from "./actions/current-action";
import {
  excludeFilter,
  parseQueryTargetBody,
  RESOLVE_TARGET,
  type TDbActionQueryTarget,
  type TDbResolveQueryInput,
  type TResolvedTarget,
  type TTargetRequest,
} from "./actions/query-target";
import {
  ACTION_FIELDS,
  ACTION_OVERLAY,
  ACTION_SCOPE,
  ACTION_SCOPED,
  nonEmptyFilter,
  ROW_RESOLVE_IDS,
  ROW_RESOLVES,
  withOverlay,
} from "./actions/row-scope";
import type { TDbRowIdInput, TDbRowIdPurpose, TDbRowIdsContext } from "./actions/types";
import {
  candidateIds,
  createScopeContext,
  filterKey,
  type TDbActionScopeContext,
  type TDbActionScopePurpose,
} from "./actions/scope-context";
import {
  actionRowFields,
  alignRowsToIds,
  applyResolvedIds,
  findRowsByIds,
  idKey,
  projectRow,
  requiredFieldsOf,
  splitPaths,
  type TSplitPaths,
  type TAppliedIds,
  type TRowsByIdSource,
} from "./actions/rows-by-id";
import { judgeRowsWhere, useVerdictReason } from "./actions/verdict";
import { defaultCacheControl, readHttpResponse } from "./http-response";
import { rowSourceOf } from "./writable-view";
import {
  ALL_OWNERS,
  BIND_ROWS,
  noRowOwner,
  rowsOfRequest,
  setRowsOfRequest,
  UseRowOwner,
  type TRequestOwner,
  type TRowBinder,
} from "./row-owner";
import { AsReadableController, type TDbControlsType } from "./as-readable.controller";
import { DbEndpoint, RunsHandler } from "./db-endpoint";
import { offlineOf, withOffline } from "./offline";
import { answerAsGet, readsByPost } from "./read-by-post";
import { planHostRead, serveHost, withoutHostFields, type THostRead } from "./host-fields";
import { isMixedMap, mapShape, selectShape } from "./select-shape";
import { READABLE_DEF, resolveBoundReadable } from "./decorators";
import { FieldCapabilityIndex, writeOnlyVerdict, type TGateOp } from "./meta/field-capabilities";
import { bits, freezeShared, identityId, metaVariant } from "./meta/meta-cache";
import {
  controlsError,
  insightError,
  notFoundError,
  refuseControl,
  unknownInsight,
  unknownRelationError,
  versionMismatchError,
} from "./http-errors";
import {
  RelationPredicateGate,
  checkWithDepth,
  childrenOf,
  readRequestContext,
  relTarget,
  hiddenRelationInsight,
  overlayRelationFilter,
  overlayWithFilters,
  snapshotClientWith,
  type TClientWithSnapshot,
} from "./relation-predicates";
import {
  badRequest,
  errorEnvelope,
  invalidQuery,
  NESTED_NOT_SUPPORTED_MESSAGE,
  unknownFieldError,
  validatorErrorToHttp,
  verdictError,
} from "./http-errors";
import { OneIdQuery } from "./one-query";
import { planStrip, stripRows, type TRowShape, type TRowStrip } from "./row-strip";
import { logServerFault } from "./server-fault";
import { dbErrorToHttp } from "./validation-interceptor";
import { controllerOf } from "./actions/controller-access";

/** Gate positions checked after the filter entries, in order; `refs[op]` are their paths. */
const PATH_OPS: readonly Exclude<TQueryPathOp, "filter">[] = [
  "sort",
  "select",
  "groupBy",
  "having",
  "aggregate",
  "bucket",
];
import {
  AGGREGATE_ONLY_CONTROLS,
  GEO_CONTROLS,
  ONE_CONTROLS,
  PAGES_CONTROLS,
  QUERY_CONTROLS,
} from "./permissions/crud-controls";

/** Options of {@link AsDbReadableController.resolveQuery}. */
export interface TDbResolveQueryOpts<K extends string = string> {
  /** Fields to return besides the identity. Gated like `/query` `$select` under `hasField`. */
  select?: readonly K[];
  /** Most rows (default 1000); `q.maxRows` can only lower it. */
  cap?: number;
  /** Server-side restriction, ANDed in. Trusted: not gated, not shown to `prepareRequest`. */
  scope?: FilterExpr;
}

/**
 * Read endpoint a {@link AsDbReadableController.computeHost} /
 * {@link AsDbReadableController.decorateRows} call serves.
 */
export type TDbDecorateEndpoint = "query" | "pages" | "geo" | "one";

/**
 * Context passed to {@link AsDbReadableController.decorateRows}.
 */
export interface TDbDecorateContext {
  /** Endpoint that produced the rows. `/one` and `/one/:id` both report `"one"`. */
  endpoint: TDbDecorateEndpoint;
  /**
   * The effective `$select` the endpoint read with — after
   * `transformProjection`, the `@db.writeOnly` seal and preferred-id
   * widening (`undefined` = no projection). Columns added only to feed an
   * action's `requiredFields` are stripped again before the hook runs.
   */
  projection: UniqueryControls["$select"] | undefined;
  /** The request's parsed controls (`$select`, `$with`, `$actions`, …). Read-only by convention. */
  controls: Record<string, unknown>;
}

/**
 * Context passed to {@link AsDbReadableController.computeHost}: the neutral
 * `THostComputeContext` of `@atscript/db` — `fields`, the host fields this
 * response serves — plus the read's endpoint, projection and controls.
 */
export type TDbComputeHostContext<V = Record<string, unknown>> = THostComputeContext<V> &
  TDbDecorateContext;

/** The row type of a controller bound to `DataType` (`Record<string, unknown>` when untyped). */
type THostRowOf<DataType> = unknown extends DataType ? Record<string, unknown> : DataType;

/**
 * One text / vector / geo index of the bound readable with the LOGICAL field
 * paths it reads — see {@link AsDbReadableController.indexFieldPaths}.
 */
export interface TDbIndexFieldPaths {
  /** The name a request addresses the index by (`$index` for text and geo, `$vector` for vector). */
  name: string;
  /**
   * Other names that address the same index (the adapter's deprecated
   * `TSearchIndexInfo.aliases`); omitted when there are none.
   */
  aliases?: readonly string[];
  type: "text" | "vector" | "geo";
  /**
   * Logical field paths the index reads. An index whose coverage cannot be
   * derived from the model (e.g. a dynamic document-search mapping) lists
   * every field — fail-closed for visibility gating.
   */
  fields: readonly string[];
  /** `true` for the index a request of this type uses when it names none. */
  isDefault: boolean;
}

/**
 * The field visibility of a DB readable controller — see
 * {@link AsDbReadableController.fieldVisibility}.
 */
export interface TDbFieldVisibility {
  /** `true` when `hasField` is overridden (visibility is request-scoped); else every real path is visible. */
  readonly scoped: boolean;
  /**
   * `hasField(path)` and — when {@link scoped} — a `@db.column.derived`
   * field of the bound readable only while its source path is visible too
   * (a derived copy must not outlive a hidden source), a computed view
   * column (`@db.compute`) only while every operand and every
   * intermediate computed field it reads through is, a host-computed field
   * (`@db.compute.host`) only while every input — an object
   * input: its whole subtree — is.
   */
  readonly isVisible: (path: string) => boolean;
  /**
   * The paths sealed out of `readable`'s read projection for this request:
   * its `@db.writeOnly` fields plus, when {@link scoped}, its derived fields
   * whose source `hasField` hides and its computed fields with a hidden operand. `prefix` is `readable`'s path from the
   * controller: `""` for the bound readable, `"rel."` for a `$with` target.
   */
  readonly sealedFor: (readable: AtscriptDbReadable<any>, prefix?: string) => ReadonlySet<string>;
}

/** A parsed `$with` entry; `controls` may be absent (legacy flat shape: `$select` / `$sort` / `$with` on the entry). */
type TWithEntry = {
  name: string;
  filter?: FilterExpr;
  controls?: Record<string, unknown>;
} & Record<string, unknown>;

/** The controller of the event that owns the route params (nearest ancestor that set them). */
function routedController(ctx: EventContext): unknown {
  for (let c: EventContext | undefined = ctx; c; c = c.parent) {
    try {
      c.getOwn(routeParamsKey);
    } catch {
      continue;
    }
    return controllerOf(c);
  }
  return undefined;
}

/**
 * `collectQueryPaths`' aggregate flag for a parsed query: `true` when its
 * `$select` carries computed entries (aggregates, calendar buckets), else
 * `undefined` (aggregate mode iff `$groupBy`).
 */
function computedMode(parsed: { controls?: object }): true | undefined {
  const controls = parsed.controls as { $select?: unknown; $from?: unknown } | undefined;
  // A two-level aggregate is an aggregate, whatever its outer `$select` holds
  if (controls?.$from !== undefined) return true;
  const select = controls?.$select;
  return (Array.isArray(select) && select.some((item) => typeof item !== "string")) || undefined;
}

/**
 * `$groupBy: []` (an aggregate `$select` without `$groupBy` on `/query`) with at
 * least one aggregate entry — the core's ungrouped aggregate. Arithmetic or a
 * bucket alone stays a grouped-only entry.
 */
function isUngroupedAggregate(controls: object | undefined): boolean {
  const c = controls as { $groupBy?: unknown; $select?: unknown } | undefined;
  return (
    Array.isArray(c?.$groupBy) &&
    c.$groupBy.length === 0 &&
    Array.isArray(c.$select) &&
    c.$select.some((item) => isAggregateExpr(item) || isAggregateOfExpr(item))
  );
}

/** The aliases of the computed entries of a `$select` (buckets, aggregates, expressions). */
function computedAliasNames(select: unknown): Set<string> {
  const out = new Set<string>();
  for (const item of Array.isArray(select) ? select : []) {
    if (item !== null && typeof item === "object") {
      const alias = resolveAlias(item as never) as unknown;
      if (typeof alias === "string" && alias) out.add(alias);
    }
  }
  return out;
}

/** The 400 of a `$select` map that both includes and excludes fields. */
function mixedSelect(): HttpError {
  return invalidQuery("$select", "Mixed inclusion/exclusion $select maps are not supported");
}

/** The 400 of a `$from` the adapter (or the endpoint's switch) does not take. */
function nestedNotSupported(): HttpError {
  return dbErrorToHttp(
    new DbError("AGG_NESTED_NOT_SUPPORTED", [
      { path: "$from", message: NESTED_NOT_SUPPORTED_MESSAGE },
    ]),
  );
}

/** The 400 of a filter / sort on a `@db.writeOnly` field. */
function writeOnlyError(path: string, op: "filter" | "sort"): HttpError {
  return verdictError(writeOnlyVerdict(path, op));
}

/**
 * Every path whose value a grouped query returns or orders by: grouping,
 * aggregate / expression operands, `first` / `last` sources, `$rowOrder` and
 * `$sort` keys, calendar-bucket sources, plain `$select` fields.
 */
function returnedPaths(refs: TQueryPathRefs): string[] {
  return [...refs.groupBy, ...refs.aggregate, ...refs.bucket, ...refs.select, ...refs.sort];
}

/** One `@db.column.searchable` field of the `$search` fallback; `prefix` = a `'prefix'` integer's value bounds. */
interface TSearchFallbackField {
  path: string;
  prefix?: TDbIntegerRange;
}

/** Read controls with every projection level sealed — see `_sealControls`. */
type TSealedControls = Record<string, unknown> & {
  $select: UniqueryControls["$select"] | undefined;
};

/** A read's projection once the final `$select` is known — see `AsDbReadableController._projectRead`. */
interface TProjectedRead {
  /** The final `$select` (sealed, widened by the preferred id). */
  readonly select: UniqueryControls["$select"] | undefined;
  /** The paths the final projection keeps (`null` = every field); resolved once, on first use. */
  kept(): string[] | null;
  /** The host-field step; `undefined` when the bound readable has no `@db.compute.host` field. */
  readonly host: THostRead | undefined;
  /** Removes the objects this request sees nothing in — see `AsDbReadableController._emptiedBySeal`. */
  readonly emptied: TRowStrip | undefined;
}

/**
 * Row-level actions sharing one {@link AsDbReadableController.actionRowScope}
 * filter (by object identity, else structurally — `filterKey`); `filter` =
 * that scope AND the row overlay (the gate's).
 */
interface TActionScopeGroup {
  filter: FilterExpr;
  actions: string[];
}

/** What `$actions` augmentation of a read needs, prepared before the read runs. */
interface TAugmentationPrep {
  envelopes: readonly TDbActionEnvelope[];
  resolvedProjection: string[] | null;
  widenedSelect: string[] | null;
  /**
   * The row overlay (resolving alongside the read) when `actionRowScope` is
   * overridden — its groups need the read's rows; `null` =
   * hook not overridden.
   */
  scopeOverlay: Promise<FilterExpr | undefined> | null;
  /** `@DbActionsFrom` delegations whose verdicts join `$actions`. */
  delegations: readonly TDelegation[];
  /** The fields each envelope is judged on. */
  fieldsOf: ReadonlyMap<TDbActionEnvelope, ReadonlySet<string>>;
}

/** What {@link AsDbReadableController.actionFieldVisible} answered per envelope. */
type TActionFields = ReadonlyMap<TDbActionEnvelope, ((path: string) => boolean) | undefined>;

/** Controller classes already warned that `actionRowScope` has no row identity to match by. */
const warnedNoIdentity = new WeakSet<Function>();

/**
 * Read-only database controller for Moost that works with any `AtscriptDbReadable`
 * (tables or views). Provides query, pages, getOne, and meta endpoints.
 *
 * For write operations (insert, replace, update, delete), use {@link AsDbController}.
 * Views bind to this same class — `@ViewController(view)` (an alias of
 * `@ReadableController`) or a constructor-passed view; there is no separate
 * view controller.
 */
@UseRowOwner()
@Inherit()
export class AsDbReadableController<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
  DataType = TAtscriptDataType<T>,
> extends AsReadableController<T, DataType> {
  /**
   * The bound table or view itself. Whatever outlives a request (a memo, a
   * closure) holds this one: on a table with an owner it describes the table
   * and refuses its rows.
   */
  private _model: AtscriptDbReadable<T>;

  /**
   * The bound table or view (`this.table` to write). With {@link rowOwner}
   * it is, in a request, the one of that request's owner — use it there and
   * do not keep it. Outside a request a table with an owner refuses its rows.
   */
  protected get readable(): AtscriptDbReadable<T> {
    return (this.rowOwner && rowsOfRequest<AtscriptDbReadable<T>>(this)) ?? this._model;
  }
  protected set readable(readable: AtscriptDbReadable<T>) {
    this._model = readable;
  }

  /**
   * Whose rows this request works on — required for a table or view with an
   * owner (`@db.table.ownedBy`): the app does not start without it. What it
   * returns is the argument of the table's `of()`: a value, or an object for
   * an owner of several fields. An object, `{ tenantId }`, may also name the
   * owner of one field. Everything the controller does — reads,
   * `$with`, writes, actions, delegated ones, `this.table` in your own code —
   * then works on these rows alone; a row of somebody else is a 404.
   *
   * ```ts
   * protected rowOwner() {
   *   return useSession().tenantId
   * }
   * ```
   *
   * It runs once per request, after the guards and before everything else
   * ({@link prepareRequest} included). May be async; throw (an `HttpError`)
   * to refuse the request. An empty owner refuses it too. Return
   * `ALL_OWNERS` to serve the rows of every owner on purpose.
   *
   * On a table without an owner it is optional, and decides whose related
   * rows `$with` and relational filters reach: return an object that names
   * the owner's fields, `{ tenantId }`.
   */
  protected rowOwner?(): TRequestOwner | Promise<TRequestOwner>;

  /**
   * @internal Binds {@link readable} to the owner of the current request.
   * `again`: also when it is bound (a new event, whose owner may differ).
   */
  [BIND_ROWS](again = false): Promise<void> | undefined {
    if (!this.rowOwner || (!again && rowsOfRequest(this))) return undefined;
    return (async () => {
      const owner = await this.rowOwner!();
      setRowsOfRequest(this, this._model._rowsOfOwner(owner === ALL_OWNERS ? "all" : { owner }));
    })();
  }

  /**
   * The bound readable as a writable table. The canonical readable-controller
   * posture is "generic reads + named `@DbAction` mutations" — action handlers
   * write through this instead of re-importing the DbSpace module for a
   * module-scope `getTable`. On a `@db.view.writable` view it is the view's
   * entry table: the view is that table's read model, its
   * rows are the table's. Throws for any other view (or non-table readable).
   */
  protected get table(): AtscriptDbTable<T> {
    // `readable` may be undefined here: moost's bind-time method scan probes
    // prototype accessors with the prototype as `this`. Only a REAL non-table
    // readable is a caller error. Duck-typed (write methods present) rather
    // than instanceof — consistent with the partial-mock tolerance elsewhere.
    const rows = this.readable;
    const readable = rows ? rowSourceOf(rows) : undefined;
    if (
      readable &&
      (readable.isView || typeof (readable as { insertOne?: unknown }).insertOne !== "function")
    ) {
      throw new Error(
        `${this.constructor.name} is bound to a ${readable.isView ? "view" : "non-table readable"} ` +
          `("${readable.tableName}") — .table is only available for table-bound controllers ` +
          `and @db.view.writable views.`,
      );
    }
    return readable as AtscriptDbTable<T>;
  }

  /**
   * Per-path capability index: the ONE input both `/meta.fields`
   * and the request gate ({@link checkCapabilities}) are computed from, so
   * metadata and runtime can never diverge.
   *
   * Built on first use and rebuilt whenever the adapter-level capabilities
   * change (`FieldCapabilityIndex.adapterSignature`: geo support, calendar
   * buckets) — PostgreSQL learns PostGIS only during schema sync, which may
   * run after this controller is constructed, so a constructor-time snapshot
   * would keep advertising (and gating) the pre-sync answer.
   */
  protected get capabilities(): FieldCapabilityIndex {
    const readable = this._model;
    const geo = readable.isGeoSearchable();
    const units = readable.calendarBucketUnits();
    const fns = readable.aggregateFns();
    const expr = readable.supportsAggregateExpressions();
    const current = this._capabilities;
    const seen = this._capabilityInputs;
    // Identity fast path: the adapter answered with the very same values (its
    // sets are constants) as when `current` was last confirmed.
    if (
      current &&
      seen &&
      seen.geo === geo &&
      seen.units === units &&
      seen.unitsSize === units.size &&
      seen.fns === fns &&
      seen.fnsSize === fns.size &&
      seen.expr === expr
    ) {
      return current;
    }
    const inputs = { geo, units, unitsSize: units.size, fns, fnsSize: fns.size, expr };
    if (current && current.signature === FieldCapabilityIndex.adapterSignature(readable)) {
      this._capabilityInputs = inputs;
      return current;
    }
    const index = new FieldCapabilityIndex(readable, this._writeOnlySet);
    this._capabilities = index;
    this._capabilityInputs = inputs;
    return index;
  }
  private _capabilities?: FieldCapabilityIndex;
  /** The adapter answers {@link capabilities} last confirmed its index against (identity fast path). */
  private _capabilityInputs?: {
    geo: boolean;
    units: ReadonlySet<unknown>;
    unitsSize: number;
    fns: ReadonlySet<unknown>;
    fnsSize: number;
    expr: boolean;
  };
  /** The client relational-predicate gate, built on first use — see {@link _relationGate}. */
  private _relGate?: RelationPredicateGate;
  /**
   * The client's `$with` tree per request, keyed by its controls object —
   * recorded in {@link validateParsed} before {@link validateControls} (see
   * `snapshotClientWith`).
   */
  private readonly _clientWith = new WeakMap<object, TClientWithSnapshot | null>();

  /** `/meta` is a projection of {@link capabilities}: a rebuilt index rebuilds the cached envelope. */
  protected override metaCacheKey(): unknown {
    return this.capabilities;
  }
  /**
   * THE field-visibility answer every read surface consults:
   * the capability gate, the index gate and `$search` fallback, id
   * resolution, the `@db.writeOnly` / derived seals of the projection and of
   * every `$with` level, `$actions` widening and action `requiredFields`
   * (the actions module reaches it duck-typed, like {@link idSource}).
   */
  protected readonly fieldVisibility: TDbFieldVisibility;
  /** A subclass overrides {@link hasField}: visibility is request-scoped (derived rule, index gate, id options). */
  private readonly _hasFieldOverridden: boolean;
  /**
   * `@db.column.derived` path → its source's logical path, `@db.compute` path
   * → its operands' paths plus the computed fields it reads through, per
   * readable (bound + `$with` targets).
   */
  private readonly _derivedSources = new WeakMap<object, ReadonlyMap<string, readonly string[]>>();
  /** The bound readable's entry of {@link _derivedSources}. */
  private readonly _derivedSource: ReadonlyMap<string, readonly string[]>;
  /** `@db.writeOnly` paths of `$with` target readables, collected once per target. */
  private readonly _targetWriteOnly = new WeakMap<object, ReadonlySet<string>>();
  private readonly _targetOptionalObjects = new WeakMap<object, Map<string, readonly string[]>>();
  /** The forced exclusion `$select` per sealed set (see {@link _sealSelect}). */
  private readonly _exclusionBySealed = new WeakMap<
    ReadonlySet<string>,
    UniqueryControls["$select"]
  >();
  /** The objects of {@link _exclusionBySealed}. */
  private readonly _forcedExclusions = new WeakSet<object>();
  /** {@link widenPreferredIdProjection} of each forced exclusion. */
  private readonly _widenedExclusions = new WeakMap<
    object,
    UniqueryControls["$select"] | undefined
  >();
  /** Own leaf paths per readable (bound + `$with` targets), see {@link _leavesOf}. */
  private readonly _targetLeaves = new WeakMap<object, readonly string[]>();
  /** Own columns per readable, see {@link _columnsOf}. */
  private readonly _targetColumns = new WeakMap<object, ReadonlySet<string>>();
  /** {@link _storedSeals} per sealed set. */
  private readonly _sealedColumns = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
  private _indexFieldPathsCache?: readonly TDbIndexFieldPaths[];
  /** {@link _nativeSearch} per request, keyed by the request's parsed controls. */
  private readonly _nativeSearchByRequest = new WeakMap<object, boolean>();
  /**
   * Id-resolution options: `{ isFieldVisible }` (the
   * {@link fieldVisibility} check, and not `@db.writeOnly`) when a subclass
   * overrides {@link hasField} or a unique key has a write-only field,
   * else `undefined` (the default accepts every real path, so resolution
   * stays unfiltered). A unique index over a hidden or a write-only field is
   * never an identification over HTTP.
   */
  protected readonly _idOpts: TIdResolveOptions | undefined;
  /** Narrowed id sources, one stable object per distinct visible-identification set. */
  private readonly _idSources = new Map<string, IdValidationSource>();
  private readonly _preferredIdSet: ReadonlySet<string>;
  private readonly _overlayIsNoOp: boolean;
  /** `true` when a subclass implements {@link decorateRows} (the override switches the hook on). */
  private readonly _decorates: boolean;
  /** `true` when a subclass overrides {@link transformOne} or {@link transformFilter} (a row overlay may exist). */
  private readonly _hasRowOverlay: boolean;
  /** Per-envelope gate fields, memoized while field visibility is not request-scoped. */
  private readonly _gateFieldsMemo = new WeakMap<TDbActionEnvelope, ReadonlySet<string>>();
  /** `true` when a subclass overrides {@link allowedActions}. */
  private readonly _hasAllowedActions: boolean;
  /** Per cached `/meta` envelope, the row / rows-level envelopes it lists — see {@link _listedRowLevelActions}. */
  private readonly _listedRowLevel = new WeakMap<TMetaResponse, readonly TDbActionEnvelope[]>();
  /** The bound view's `@db.compute.host` fields → their inputs; filled by {@link computeHost}. */
  private readonly _hostFields: ReadonlyMap<string, readonly string[]>;
  /** What `planHostSelect` reads of the bound readable (its fallback field is the request's first visible one). */
  private readonly _hostSource: THostSelectSource;
  /** `true` when a subclass overrides {@link actionRowScope} (the gate, `$actions` and `/meta/actions` apply it). */
  private readonly _hasActionRowScope: boolean;
  /** @internal `true` when a subclass overrides {@link resolveRowIds} (every id-addressed endpoint calls it). */
  readonly [ROW_RESOLVES]: boolean;
  /** `true` when a subclass overrides {@link actionFieldVisible}. */
  private readonly _hasActionFields: boolean;
  /** `true` when the class declares `@DbActionsFrom`. */
  private readonly _hasDelegations: boolean;
  /** `transformProjection` is overridden (a delegation's id paths are checked against it). */
  private readonly _hasProjectionHook: boolean;
  /** path → sibling-ref path for `@db.amount.currency.ref` / `@db.amount.minor.ref` / `@db.unit.ref`. */
  private readonly _quantityRefByPath: ReadonlyMap<string, string>;
  /** `@db.column.searchable` fields — the `$search` fallback when the adapter has no native search. */
  private readonly _searchFallbackFields: readonly TSearchFallbackField[];
  /** `@db.writeOnly` paths — settable in writes, sealed out of every read surface. */
  private readonly _writeOnlySet: ReadonlySet<string>;
  /**
   * Logical paths an exclusion `$select` inverts into: every listed leaf and
   * (on nested-object adapters) object parents — never navigation descendants,
   * which the core path guard rejects.
   */
  private readonly _invertibleFields: readonly string[];

  /** What the strips of server-only paths know of this readable's rows. */
  private readonly _rowShape: TRowShape;

  constructor(
    app: Moost,
    @Inject(READABLE_DEF)
    @Optional()
    readable?: AtscriptDbReadable<T>,
  ) {
    // Omitted readable = a subclass with its own constructor called
    // `super(app)` — resolve from the decorator's class metadata
    // (token / lazy-factory / instance binding). `new.target` is the
    // most-derived class and is legal before super().
    const resolved = readable ?? (resolveBoundReadable(new.target) as AtscriptDbReadable<T>);
    super(resolved.type as T, resolved.tableName, app, resolved.isView ? "view" : "table");
    this._model = resolved;
    this._offline = offlineOf(resolved);
    if (resolved.ownership && !this.rowOwner) {
      throw new Error(`[moost-db] ${new.target.name}: ${noRowOwner(resolved)}`);
    }
    // Own fields only: a related table's `@db.writeOnly` paths (`rel.secret`)
    // are sealed per `$with` level — listing them here put navigation paths
    // into the root `$select` seal, which the core rejects.
    this._writeOnlySet = this._writeOnlyOf(resolved);
    this._derivedSource = this._derivedSourcesOf(resolved);
    this._invertibleFields = this._collectInvertibleFields();
    this._decorates = typeof this.decorateRows === "function";
    this._hostFields = resolved.hostComputedFields ?? new Map();
    if (this._hostFields.size > 0 && typeof this.computeHost !== "function") {
      throw new Error(
        `[moost-db] ${new.target.name}: "${resolved.tableName}" declares @db.compute.host fields ` +
          `(${[...this._hostFields.keys()].join(", ")}) — implement computeHost(rows, ctx) to fill them`,
      );
    }
    this._searchFallbackFields = this._collectSearchFallbackFields();
    this._preferredIdSet = new Set(resolved.preferredId ?? []);
    for (const field of this._preferredIdSet) {
      // Every row carries its identity, whatever `$select` asks for
      if (selfOrAncestor(field, this._writeOnlySet) !== undefined) {
        throw new Error(
          `"${field}" identifies the rows of "${resolved.tableName}", so it cannot be @db.writeOnly — every response would reveal it`,
        );
      }
    }
    this._quantityRefByPath = this._collectQuantityRefs();
    const defaultOverlay = (
      AsReadableController.prototype as unknown as { applyMetaOverlay: unknown }
    ).applyMetaOverlay;
    this._overlayIsNoOp = (this.applyMetaOverlay as unknown) === defaultOverlay;
    const proto = AsDbReadableController.prototype;
    this._hasRowOverlay =
      this.transformOne !== proto.transformOne || this.transformFilter !== proto.transformFilter;
    this._hasActionRowScope = this.actionRowScope !== proto.actionRowScope;
    this._hasActionFields = this.actionFieldVisible !== proto.actionFieldVisible;
    this[ROW_RESOLVES] = this.resolveRowIds !== proto.resolveRowIds;
    this._hasProjectionHook = this.transformProjection !== proto.transformProjection;
    this._hasAllowedActions = this.allowedActions !== proto.allowedActions;
    this._hasDelegations = hasActionDelegations(new.target);
    const scoped = this.hasField !== proto.hasField;
    this._hasFieldOverridden = scoped;
    const isVisible = (path: string): boolean => this._visibleAt(resolved, "", path);
    this.fieldVisibility = {
      scoped,
      isVisible,
      sealedFor: (readable, prefix = "") => this._sealedFor(readable, prefix),
    };
    this._rowShape = {
      columnsBelow: (path) => this._columnsBelow(resolved, path),
      leavesBelow: (path) => this._leavesBelow(resolved, path),
      bareParent: (path) => this._bareParent(path),
    };
    // A write-only key names no row either: a client could try values, and act on the row it hits
    const isSealed = (path: string): boolean =>
      selfOrAncestor(path, this._writeOnlySet) !== undefined;
    const sealsKey = resolved.identifications?.some((ident) => ident.fields.some(isSealed));
    this._idOpts =
      scoped || sealsKey
        ? { isFieldVisible: (path) => !isSealed(path) && isVisible(path) }
        : undefined;
    const invertible = this._invertibleFields;
    this._hostSource = {
      hostComputedFields: this._hostFields,
      preferredId: resolved.preferredId ?? [],
      // read only when an inclusion is left with nothing to read
      get fallbackField() {
        return invertible.find((path) => isVisible(path));
      },
    };
  }

  /**
   * The identifications this request may address rows through: the
   * readable's own, minus unique indexes over fields
   * {@link hasField} hides. Used by `/one?…`, `DELETE /?…` and action `ids`.
   * Stable per distinct outcome, so per-source caches keyed on it hit.
   */
  get idSource(): IdValidationSource {
    const opts = this._idOpts;
    if (!opts) return this._model;
    const visible = this._model.identificationsVisibleTo(opts.isFieldVisible);
    if (visible.length === this._model.identifications.length) return this._model;
    const key = visible.map((ident) => ident.source).join("\x1f");
    let source = this._idSources.get(key);
    if (!source) {
      source = { identifications: visible, fieldDescriptors: this._model.fieldDescriptors };
      this._idSources.set(key, source);
    }
    return source;
  }

  private _collectInvertibleFields(): string[] {
    const out: string[] = [];
    const nav = FieldCapabilityIndex.navPathsOf(this._model);
    const encrypted = new Set<string>();
    for (const fd of this._model.fieldDescriptors) {
      if (fd.ignored) continue;
      if (selfOrAncestor(fd.path, nav) !== undefined) continue;
      if (selfOrAncestor(fd.path, encrypted) !== undefined) continue;
      if (fd.encrypted) encrypted.add(fd.path);
      out.push(fd.path);
    }
    return out;
  }

  private _collectQuantityRefs(): Map<string, string> {
    const out = new Map<string, string>();
    if (!this._model.flatMap) return out;
    for (const [path, entry] of this._model.flatMap) {
      const meta = entry?.metadata;
      const ref = amountOf(meta)?.ref ?? (meta?.get("db.unit.ref") as string | undefined);
      if (ref) out.set(path, siblingPath(path, ref));
    }
    return out;
  }

  /**
   * `readable`'s `@db.column.derived` path → source path, `@db.compute`
   * path → operand paths and `@db.compute.host` path → input paths (an
   * object input with every own leaf below it) map, collected once per readable.
   */
  private _derivedSourcesOf(
    readable: AtscriptDbReadable<any>,
  ): ReadonlyMap<string, readonly string[]> {
    let map = this._derivedSources.get(readable);
    if (!map) {
      const out = new Map<string, readonly string[]>();
      for (const fd of readable.fieldDescriptors ?? []) {
        if (fd.derived?.sourcePath) out.set(fd.path, [fd.derived.sourcePath]);
        // a computed field also depends on the computed fields it reads through
        if (fd.computed) out.set(fd.path, [...fd.computed.operands, ...fd.computed.via]);
        // a host field is visible only while every input — an object input:
        // its whole subtree — is
        if (fd.hostComputed) {
          const { inputs } = fd.hostComputed;
          const below = inputs.flatMap((input) => this._leavesBelow(readable, input));
          out.set(fd.path, [...inputs, ...below]);
        }
      }
      map = out;
      this._derivedSources.set(readable, map);
    }
    return map;
  }

  /**
   * THE field-visibility hook: every gated path consults it before any
   * capability check — filter keys (inside `$and` / `$or` /
   * `$not`, existence predicates included), `$sort`, `$select`,
   * `$groupBy`, `$having` keys, aggregate and calendar-bucket `$field`s,
   * `$with` relation names and sub-query paths, and the `$search` fallback
   * fields. A path it rejects is answered exactly like a nonexistent one
   * (`Unknown field "x"` / `Unknown relation "x"`), so override it to hide
   * fields per request (read scopes). It also governs row
   * identification — a unique index over a hidden field is not an
   * identification for `/one/:id`, `/one?…`, `DELETE`, a PK-less `PATCH` or
   * an action id (primary key and `preferredId` always are) — and the
   * nested-object 400 hint lists visible leaves only. The default accepts every real path
   * (`isValidFieldPath`). `/meta` does NOT consult it — prune hidden fields
   * there with `applyMetaOverlay` ({@link indexFieldPaths} names what each
   * search / geo index reads).
   *
   * An override also gates the engine's indexes: a native
   * text-search index (`$index`, or the default one), a vector index
   * (`$vector`) or a geo index (`/geo`, `$index`) reading a hidden path
   * answers exactly like a nonexistent index (400) — the default one, used
   * by a request naming none, included. The `@db.column.searchable` substring
   * search (sources without a native one) reads visible fields only. A
   * `@db.column.derived` field is visible only while its source path is,
   * and one whose source is hidden is sealed out of every read projection
   * for the request, like a `@db.writeOnly` field. The same holds for a
   * computed view column (`@db.compute`) and each of its operands, including
   * the intermediate computed fields it reads through, and for a view's
   * `@db.compute.host` field and its inputs (it is then not served, and
   * `/meta` drops it).
   */
  protected hasField(path: string): boolean {
    // Guarded for the partial-mock readables in *.spec.ts that omit
    // isValidFieldPath. Real AtscriptDbReadable instances always have it.
    if (typeof this._model.isValidFieldPath === "function") {
      return this._model.isValidFieldPath(path);
    }
    return this._model.flatMap.has(path);
  }

  /**
   * The DB controllers' controls check: an aggregate `/query` (`$groupBy`
   * present) takes the aggregate controls only — `$groupBy`, `$select`,
   * `$having`, `$sort`, `$nulls`, `$rowOrder`, `$skip`, `$limit`, `$count`,
   * `$search`, `$index`, `$from` (and `$actions`, which grouped rows never
   * carry) — and answers any other `$`-control with a 400 rather than ignoring
   * it. `"nested"` (the inner level of a two-level
   * aggregate) is accepted here — its shape is uniqu's `resolveNested`'s.
   * Every other request is checked against its DTO. Override (call `super`)
   * for per-control authorization; the override sees `"nested"` too.
   */
  protected override validateControls(
    controls: Record<string, unknown>,
    type: TDbControlsType,
  ): string | undefined {
    if (type === "nested") return undefined;
    if (type === "query" && controls.$groupBy !== undefined) {
      for (const [key, value] of Object.entries(controls)) {
        // `$actions` asks for row actions, which grouped rows never carry: no effect on the answer.
        if (value !== undefined && key !== "$actions" && !AGGREGATE_CONTROLS.has(key)) {
          return refuseControl(controls, key, `Unknown aggregate control "${key}"`);
        }
      }
      return undefined;
    }
    return super.validateControls(controls, type);
  }

  /**
   * Whether `/query` accepts a two-level aggregate (`$from`) — the switch a
   * permission layer overrides to turn them off (per request, if it likes;
   * prune `/meta.nestedAggregates` with `applyMetaOverlay` then). Default
   * `true`; the adapter must support them too
   * (`supportsNestedAggregates()`), else `$from` is a 400
   * `AGG_NESTED_NOT_SUPPORTED` either way.
   */
  protected nestedAggregates(): boolean {
    return true;
  }

  /**
   * A boolean capability of the readable — `false` when it lacks the method
   * (guarded: partial-mock readables in specs omit the methods).
   */
  private _readableSays(
    method:
      | "supportsConditionalAggregates"
      | "supportsDistinctFieldLists"
      | "supportsNestedAggregates"
      | "supportsNullsPlacement",
  ): boolean {
    const readable = this._model as Partial<AtscriptDbReadable>;
    return typeof readable[method] === "function" && readable[method]!();
  }

  /** {@link nestedAggregates} and the adapter's capability. */
  private _nestedAggregatesOn(): boolean {
    return this.nestedAggregates() && this._readableSays("supportsNestedAggregates");
  }

  /**
   * uniqu's `resolveNested` over a two-level aggregate, after the inner
   * level's capability gate: `isNumericField` answers for visible fields only
   * (a hidden field is `undefined`, never revealing its type), so an outer
   * `sum` / arithmetic / bucket over an inner column known not to hold
   * numbers is a 400 with uniqu's `AGG_NESTED_*` code.
   */
  private _checkNested(controls: Record<string, unknown>): HttpError | undefined {
    const isVisible = this.fieldVisibility.isVisible;
    const descriptors = new Map(this._model.fieldDescriptors.map((fd) => [fd.path, fd]));
    const capabilities = this.capabilities;
    const res = resolveNested(controls, {
      isField: (name) =>
        this._model.flatMap.has(name) ||
        capabilities.navFields.has(name) ||
        capabilities.physicalNames.has(name),
      isNumericField: (field) => {
        if (!isVisible(field)) return undefined;
        const fd = descriptors.get(field);
        return fd ? holdsNumbers(fd) : undefined;
      },
    });
    if (!res.ok) return this._nestedError(res);
    return this._checkOuterPolicy(controls, res.columns);
  }

  /**
   * The outer level of a two-level aggregate reading an inner `$groupBy` FIELD
   * (a table field's values) in a condition or an order: the field's own
   * filter / sort gate applies — the table's `filterable` / `sortable`
   * `'manual'` policy included — exactly as a one-level filter / `$sort` on it
   * would meet. Inner aliases are computed columns, not fields: only the
   * resolved `'key'` columns are.
   */
  private _checkOuterPolicy(
    controls: Record<string, unknown>,
    columns: readonly InnerColumn[],
  ): HttpError | undefined {
    const keys = new Set(columns.filter((c) => c.kind === "key").map((c) => c.name));
    if (keys.size === 0) return undefined;
    const outerAliases = computedAliasNames(controls.$select);
    const isVisible = this.fieldVisibility.isVisible;
    const capabilities = this.capabilities;
    for (const item of (controls.$select as unknown[] | undefined) ?? []) {
      const where = (item as { $where?: unknown } | null)?.$where;
      if (where === undefined) continue;
      for (const ref of collectQueryPaths({ filter: where as FilterExpr }).filter) {
        if (!keys.has(ref.path)) continue;
        const verdict = capabilities.check(
          ref.path,
          "filter",
          isVisible,
          ref.predicate,
          "",
          false,
          ref.ops,
        );
        if (verdict) return verdictError(verdict);
      }
    }
    const ordered = [
      ...Object.keys((controls.$sort as object | undefined) ?? {}).filter(
        (k) => !outerAliases.has(k),
      ),
      ...Object.keys((controls.$rowOrder as object | undefined) ?? {}),
    ];
    for (const key of ordered) {
      if (!keys.has(key)) continue;
      const verdict = capabilities.check(key, "sort", isVisible);
      if (verdict) return verdictError(verdict);
    }
    return undefined;
  }

  /** A failed `resolveNested` as the 400 the core answers (`INVALID_QUERY`, each issue coded). */
  private _nestedError(res: ReturnType<typeof resolveNested>): HttpError | undefined {
    if (res.ok) return undefined;
    return dbErrorToHttp(
      new DbError(
        "INVALID_QUERY",
        res.issues.map(({ path, message, code }) =>
          code ? { path, message, code } : { path, message },
        ),
      ),
    );
  }

  /**
   * Structural capability gate: walks the PARSED query —
   * filter tree, `$sort`, `$select`, `$groupBy`, `$having`, aggregate
   * `$field`s — and checks every root path against {@link capabilities}, the
   * same index `/meta.fields` is projected from. Runs on the wire request,
   * before `transformFilter` / `transformProjection` and before the write-only
   * seal (a `@db.writeOnly` field is selectable; the seal strips it silently).
   *
   * Rejections use the structured envelope `{ message, statusCode: 400,
   * errors: [{ path, message }] }` — `path` is the offending logical path.
   *
   * Expects normalized `$select` computed entries ({@link checkComputedSelect}
   * ran first); a bucket's source is checked like any other path (op
   * `bucket`). After the per-path checks the core `$having` and
   * `$sort` rules run (`checkHavingKeys`, `checkSortKeys`: aliases or
   * `$groupBy` fields only), so a readable mock and a real table answer alike. Last (when {@link hasField} is
   * overridden) the index gate: a text / vector / geo index the request
   * uses must read only visible paths — see {@link indexFieldPaths}.
   */
  protected checkCapabilities(parsed: {
    filter?: FilterExpr;
    controls?: object;
  }): HttpError | undefined {
    const capabilities = this.capabilities;
    const isVisible = this.fieldVisibility.isVisible;
    // Aggregate mode as the core defines it: `$groupBy`, or computed entries
    // (aggregates, calendar buckets) in `$select`.
    const shared = this._sharedRefs;
    const refs =
      shared?.parsed === parsed ? shared.refs : collectQueryPaths(parsed, computedMode(parsed));
    if (refs.unsupportedOperator !== undefined) {
      return invalidQuery(
        refs.unsupportedOperator,
        unsupportedOperatorMessage(refs.unsupportedOperator),
      );
    }
    // Each filter entry is judged on its own predicate class — the same
    // classification the core guard applies — so an existence-only
    // `{ metrics: { $exists: true } }` never exempts `{ metrics: … }` elsewhere.
    // A relational predicate goes through the predicate gate,
    // root filter and `$with` sub-filters sharing one request-wide count.
    const relState = { nodes: 0 };
    for (const ref of refs.filter) {
      if (ref.predicate === "relation") {
        const relError = this._relationGate().checkRef(ref, relState);
        if (relError) return relError;
        continue;
      }
      const verdict = capabilities.check(
        ref.path,
        "filter",
        isVisible,
        ref.predicate,
        "",
        ref.nullTest,
        ref.ops,
      );
      if (verdict) return verdictError(verdict);
    }
    // `$with` sub-filters: the CLIENT's tree as recorded before
    // `validateControls` — row scopes a server hook conjoined there are not
    // client input (not gated, not counted). Without a record (a flow that
    // skipped `validateParsed`), the live tree is judged.
    const liveWith = (parsed.controls as { $with?: unknown } | undefined)?.$with;
    const recorded = parsed.controls ? this._clientWith.get(parsed.controls) : undefined;
    const withRelError = this._relationGate().checkWith(
      recorded === undefined ? liveWith : recorded?.tree,
      relState,
    );
    if (withRelError) return withRelError;
    const mixedError = this._checkMixedSelect(parsed.controls);
    if (mixedError) return mixedError;
    for (const op of PATH_OPS) {
      // A plain `$select` field of an aggregate query must be a `$groupBy` key.
      const gateOp: TGateOp = op === "select" && refs.aggregateMode ? "groupedSelect" : op;
      for (const path of refs[op]) {
        const verdict = capabilities.check(path, gateOp, isVisible);
        if (verdict) return verdictError(verdict);
      }
    }
    // `$having` and grouped `$sort` keys exist (checked above); they must also be aliases
    // or `$groupBy` fields — the core rules, answered here with the same wording.
    const ungrouped = checkHavingKeys(refs) ?? checkSortKeys(refs);
    if (ungrouped) return invalidQuery(ungrouped.path, ungrouped.message);
    const snippetError = this._checkSnippetField(parsed.controls);
    if (snippetError) return snippetError;
    return (
      this.checkGates(parsed) ??
      this._checkIndexGate((parsed.controls ?? {}) as Record<string, unknown>)
    );
  }

  /** The 400 of a `$select` map, at the root or a `$with` level, that both includes and excludes fields. */
  private _checkMixedSelect(controls: object | undefined): HttpError | undefined {
    const { $select, $with } = (controls ?? {}) as Record<string, unknown>;
    if (isMixedMap($select)) return mixedSelect();
    const walked = this._walkWith($with, this._model, "", (rel, _target, _path, nested) =>
      isMixedMap(nested.$select ?? rel.$select) ? mixedSelect() : undefined,
    );
    return walked instanceof HttpError ? walked : undefined;
  }

  /**
   * The `$snippet` field — an excerpt returns its text — passes the `$select`
   * gate: a field this request cannot see answers exactly like an unknown one.
   * A `@db.writeOnly` field is refused (`FIELD_WRITE_ONLY`, op `snippet`). A
   * malformed `$snippet` answers the core's refusal. The projection hooks are
   * checked once the read is planned ({@link _checkSnippet}).
   */
  private _checkSnippetField(controls: object | undefined): HttpError | undefined {
    const raw = (controls as { $snippet?: unknown } | undefined)?.$snippet;
    if (raw === undefined) return undefined;
    let field: string;
    try {
      field = parseSnippet(raw).field;
    } catch (error) {
      return dbErrorToHttp(error as DbError);
    }
    const verdict = this.capabilities.check(field, "select", this.fieldVisibility.isVisible);
    if (verdict) return verdictError(verdict);
    if (selfOrAncestor(field, this._writeOnlySet) !== undefined) {
      return badRequest(
        field,
        `Field "${field}" is @db.writeOnly and cannot be snippeted`,
        "FIELD_WRITE_ONLY",
        {
          params: { field, op: "snippet" },
        },
      );
    }
    return undefined;
  }

  /**
   * A row read's `$snippet` past the capability gate: refused with `$count`
   * (it applies to rows); the field must survive this request's projection —
   * {@link transformProjection} and the seals, run on `$select=<field>`, as
   * if the caller selected it — else it answers exactly like an unknown
   * field; and a `$search` the database's own search does not serve (the
   * `@db.column.searchable` fallback) cannot produce one (`NOT_SUPPORTED`).
   */
  private async _checkSnippet(controls: Record<string, unknown>): Promise<HttpError | undefined> {
    if (controls.$snippet === undefined) return undefined;
    if (controls.$count) {
      return invalidQuery(
        "$snippet",
        "$snippet applies to rows — it cannot be combined with $count",
      );
    }
    const field = parseSnippet(controls.$snippet).field;
    const { finish } = await this._projectRead({ $select: [field] });
    const kept = finish().kept();
    if (kept !== null && selfOrAncestor(field, new Set(kept)) === undefined) {
      return unknownFieldError(field);
    }
    if (controls.$search && controls.$vector === undefined && !this._nativeSearch(controls)) {
      return badRequest(
        "$snippet",
        "$snippet needs the database's text search — this $search is not served by a search index",
        "NOT_SUPPORTED",
      );
    }
    return undefined;
  }

  /** {@link checkCapabilities} reusing `refs` (the walk it makes) when the method is not overridden. */
  private _checkCapabilitiesWith(parsed: Uniquery, refs: TQueryPathRefs): HttpError | undefined {
    if (this.checkCapabilities !== AsDbReadableController.prototype.checkCapabilities) {
      return this.checkCapabilities(parsed);
    }
    this._sharedRefs = { parsed, refs };
    try {
      return this.checkCapabilities(parsed);
    } finally {
      this._sharedRefs = undefined;
    }
  }

  /** The walk of the `parsed` in flight, handed to {@link checkCapabilities} (sync, cleared after). */
  private _sharedRefs?: { parsed: object; refs: TQueryPathRefs };

  /**
   * The core's shared normalizer of `$select` computed entries
   * (`normalizeComputedSelect`) as a 400 with the core's wording and `path`
   * (`$select` / `$groupBy`): entry shapes, calendar-bucket unit / zone /
   * week start / alias, "grouped queries only", "must also appear in
   * $groupBy", alias collisions with this table's fields. Runs once per
   * request, before {@link checkCapabilities}: at the head of
   * {@link validateParsed} — ahead of the controls DTO, which would otherwise
   * answer a bucket in a non-grouped query with a generic type mismatch — or
   * explicitly on the endpoint that skips it (`geo`).
   */
  protected checkComputedSelect(controls: object | undefined): HttpError | undefined {
    const capabilities = this.capabilities;
    const stage = (controls as { $from?: unknown } | undefined)?.$from;
    if (stage !== undefined && !isPlainObject(stage)) {
      // a malformed `$from`: uniqu's coded answer (it reads no schema)
      return this._nestedError(resolveNested(controls as Record<string, unknown>));
    }
    const fields = {
      flatMap: this._model.flatMap,
      physicalNames: capabilities.physicalNames,
      navFields: capabilities.navFields,
    };
    if (stage !== undefined) {
      // A two-level aggregate: the shape rules of both levels first — uniqu's
      // `resolveNested` without schema answers, exactly as the SDK checks it
      // (the numeric answers come after the capability gate, `_checkNested`).
      try {
        resolveNestedOrThrow(controls as Record<string, unknown>, fields);
      } catch (error) {
        return dbErrorToHttp(shapeError(error));
      }
    }
    try {
      // The table is read by the inner level of a two-level aggregate, a
      // grouped query of its own.
      normalizeComputedSelect(
        stage === undefined ? controls : stage,
        fields,
        stage !== undefined || isUngroupedAggregate(controls) || undefined,
      );
    } catch (error) {
      // Every issue, with its code (`AGG_ALIAS_COLLISION`, …); an inner level's
      // under `$from.`, as the SDK reports them.
      const { code, errors } = shapeError(error);
      return dbErrorToHttp(
        new DbError(
          code,
          stage === undefined
            ? errors
            : errors.map((e) => ({ ...e, path: e.path ? `$from.${e.path}` : "$from" })),
        ),
      );
    }
    return undefined;
  }

  /**
   * Root-path existence moved into {@link checkCapabilities}; the insights map
   * only serves `$with` sub-controls here — the URL parser flattens
   * `$with=assignee($select=name)` into the insight `assignee.name`, which is
   * resolved against the target table through `isValidFieldPath`.
   */
  protected override validateInsights(insights: Map<string, unknown>): string | undefined {
    // A relational predicate's navigation key first: a hidden
    // relation answers like a nonexistent one, before its operand paths.
    const hiddenRel = hiddenRelationInsight(insights, (path) => this.hasField(path));
    if (hiddenRel !== undefined) return unknownInsight(insights, hiddenRel);
    const nav = this.capabilities.navFields;
    for (const [key] of insights) {
      if (key === "*") continue;
      // uniqu's marker of a control it could not read (a malformed `$where`,
      // a `$from` inside `$with`, …): no field starts with `$` — fail closed.
      if (key.startsWith("$")) return unknownInsight(insights, key);
      const dot = key.indexOf(".");
      if (dot === -1) continue;
      if (!nav.has(key.slice(0, dot))) continue;
      if (!this._visibleThroughRelations(key)) {
        return unknownInsight(insights, key);
      }
    }
    return undefined;
  }

  /**
   * THE field-visibility rule, for `path` of `readable` reached at `prefix`
   * (`""` for the bound readable, `"author."` for `$with=author(…)`):
   * {@link hasField} accepts the full path and — when it is overridden — that
   * of every source the field is computed from ({@link _derivedSourcesOf}).
   */
  private _visibleAt(readable: AtscriptDbReadable<any>, prefix: string, path: string): boolean {
    if (!this.hasField(prefix + path)) return false;
    if (!this._hasFieldOverridden) return true;
    const sources = this._derivedSourcesOf(readable).get(path);
    return sources === undefined || sources.every((source) => this.hasField(prefix + source));
  }

  /** {@link _visibleAt} for a dotted path crossing relations (`author.posts.title`). */
  private _visibleThroughRelations(path: string): boolean {
    if (!this._hasFieldOverridden) return this.hasField(path);
    let readable: AtscriptDbReadable<any> = this._model;
    let start = 0;
    for (let dot = path.indexOf("."); dot !== -1; dot = path.indexOf(".", start)) {
      const target = relTarget(readable, path.slice(start, dot));
      if (!target) break;
      readable = target;
      start = dot + 1;
    }
    return this._visibleAt(readable, path.slice(0, start), path.slice(start));
  }

  /**
   * {@link checkComputedSelect} (before the controls DTO), on `/pages` the
   * aggregate 400, the controls DTO
   * ({@link validateControls}), then the `$with` relation names at every
   * level — BEFORE the `$with` sub-query paths ({@link validateInsights}),
   * so a hidden or nonexistent nested relation answers `Unknown relation`,
   * never `Unknown field "rel.sub"` — then the insights and
   * the joined-row write-only veto.
   */
  protected override validateParsed(
    parsed: Uniquery,
    type: TDbControlsType,
  ): HttpError | undefined {
    const computedError = this.checkComputedSelect(parsed.controls);
    if (computedError) {
      return computedError;
    }
    const controls = parsed.controls as Record<string, unknown>;
    // Aggregates — grouped or not (an aggregate `$select`) — are `/query`'s
    // (one 400 naming the reason).
    if (type === "pages" && (controls?.$groupBy !== undefined || computedMode(parsed))) {
      // (`$from` counts: computedMode)
      return invalidQuery(
        controls?.$groupBy === undefined ? "$select" : "$groupBy",
        "Aggregate queries are only valid on /query",
      );
    }
    // The client's `$with` tree, before `validateControls` may add to it: its
    // depth is judged, and it is recorded (see `snapshotClientWith`).
    if (controls && typeof controls === "object") {
      const depthError = checkWithDepth(controls.$with);
      if (depthError) return depthError;
      this._clientWith.set(controls, snapshotClientWith(controls.$with) ?? null);
    }
    const refusal = this.validateControls(controls, type);
    if (refusal) {
      return controlsError(controls, refusal);
    }
    // The inner level of a two-level aggregate is validated on its own, so a
    // per-control policy (an override of `validateControls`) sees its
    // `$groupBy` / `$select` too — the root's name inner columns.
    if (type === "query" && isPlainObject(controls.$from)) {
      const nestedRefusal = this.validateControls(controls.$from, "nested");
      if (nestedRefusal) {
        return controlsError(controls.$from, nestedRefusal, "$from");
      }
    }
    const withRelations = controls.$with as Array<{ name: string }> | undefined;
    const unknown = withRelations?.length
      ? this._checkWithRelations(withRelations, this._model, "")
      : undefined;
    if (unknown) {
      return unknown;
    }
    if (parsed.insights) {
      const insights = parsed.insights as Map<string, unknown>;
      const insightsError = this.validateInsights(insights);
      if (insightsError) {
        return insightError(insights, insightsError);
      }
    }
    if (withRelations?.length) {
      // A `$with` sub-filter / sub-sort on a joined table's `@db.writeOnly`
      // field is rejected exactly like the same filter / sort on this table's
      // own write-only field (an equality probe or sort order would leak the
      // sealed value), and so is one on a nested object. Recursive through
      // nested `$with`.
      const vetoed = this._walkWith(withRelations, this._model, "", (rel, target, path, nested) => {
        const refs = collectQueryPaths({
          filter: rel.filter,
          controls: {
            $sort: nested.$sort ?? rel.$sort,
            $nulls: nested.$nulls ?? rel.$nulls,
          },
        });
        const sealed = this._writeOnlyOf(target);
        const filtered = refs.filter.find(
          (ref) => selfOrAncestor(ref.path, sealed) !== undefined,
        )?.path;
        if (filtered !== undefined) return writeOnlyError(`${path}.${filtered}`, "filter");
        const sorted = refs.sort.find((p) => selfOrAncestor(p, sealed) !== undefined);
        if (sorted !== undefined) return writeOnlyError(`${path}.${sorted}`, "sort");
        return this._relationGate().checkObjectOperands(refs, target, `${path}.`);
      });
      if (vetoed instanceof HttpError) return vetoed;
    }
    return undefined;
  }

  // ── $with: one visitor for the veto and the seal ────────

  /**
   * `$with` relation names at every level (nested `$with` included):
   * each segment of an entry's (dotted) name must be a relation of its
   * level's readable that {@link hasField} accepts at its full path from
   * this controller (`rel`, then `rel.sub` for a nested / dotted one) —
   * hidden answers exactly like nonexistent: {@link unknownRelationError}
   * with the entry's name and the relations visible at the level it failed
   * at. A level whose target readable cannot be resolved is not descended.
   */
  private _checkWithRelations(
    withRels: unknown,
    readable: AtscriptDbReadable<any>,
    prefix: string,
  ): HttpError | undefined {
    if (!Array.isArray(withRels)) return undefined;
    for (const rel of withRels as TWithEntry[]) {
      if (typeof rel?.name !== "string") continue;
      let level: AtscriptDbReadable<any> | undefined = readable;
      let path = prefix;
      for (const segment of rel.name.split(".")) {
        if (!level) break;
        const relations: ReadonlyMap<string, unknown> = level.relations ?? new Map();
        if (!relations.has(segment) || !this.hasField(path + segment)) {
          const visible = [...relations.keys()].filter((name) => this.hasField(path + name));
          return unknownRelationError(rel.name, visible);
        }
        path += `${segment}.`;
        level =
          typeof level.relatedTable === "function"
            ? (level.relatedTable(segment) as AtscriptDbReadable<any> | undefined)
            : undefined;
      }
      if (!level) continue;
      const nested = this._checkWithRelations(childrenOf(rel), level, path);
      if (nested) return nested;
    }
    return undefined;
  }

  /** `@db.writeOnly` paths of a `$with` target — its own fields only. */
  private _writeOnlyOf(readable: AtscriptDbReadable<any>): ReadonlySet<string> {
    let set = this._targetWriteOnly.get(readable);
    if (!set) {
      const own = new Set<string>();
      const nav: ReadonlySet<string> = readable.navFields ?? new Set();
      for (const [path, entry] of readable.flatMap ?? []) {
        if (entry?.metadata?.has?.("db.writeOnly") && !nav.has(path)) own.add(path);
      }
      set = own;
      this._targetWriteOnly.set(readable, set);
    }
    return set;
  }

  /** {@link TDbFieldVisibility.sealedFor}. */
  private _sealedFor(readable: AtscriptDbReadable<any>, prefix: string): ReadonlySet<string> {
    const writeOnly = readable === this._model ? this._writeOnlySet : this._writeOnlyOf(readable);
    if (!this._hasFieldOverridden) return writeOnly;
    // A host field has no column to seal: the served set drops it
    const hosts = readable.hostComputedFields as ReadonlyMap<string, unknown> | undefined;
    let out: Set<string> | undefined;
    // Computed fields share operands — ask `hasField` once per source path
    const visible = new Map<string, boolean>();
    const sourceVisible = (source: string): boolean => {
      let v = visible.get(source);
      if (v === undefined) visible.set(source, (v = this.hasField(prefix + source)));
      return v;
    };
    for (const [path, sources] of this._derivedSourcesOf(readable)) {
      if (writeOnly.has(path) || hosts?.has(path) || sources.every(sourceVisible)) continue;
      (out ??= new Set(writeOnly)).add(path);
    }
    return out ?? writeOnly;
  }

  /**
   * Walks a `$with` tree pre-order: `visit(rel, target, path, controls)` for
   * every entry whose target readable resolves (`path` = the entry's dotted
   * path from this controller, `controls` = its sub-controls, `from` = the
   * readable the relation belongs to). The visitor
   * returns replacement sub-controls, an `HttpError` to stop the walk (it is
   * returned as-is), or `undefined` to keep the entry. Returns the rebuilt
   * tree — the same array when nothing changed.
   */
  private _walkWith(
    withRels: unknown,
    readable: AtscriptDbReadable<any>,
    prefix: string,
    visit: (
      rel: TWithEntry,
      target: AtscriptDbReadable<any>,
      path: string,
      controls: Record<string, unknown>,
      from: AtscriptDbReadable<any>,
    ) => Record<string, unknown> | HttpError | undefined,
  ): unknown {
    if (!Array.isArray(withRels) || withRels.length === 0) return withRels;
    let out: unknown[] | undefined;
    for (let i = 0; i < withRels.length; i++) {
      const rel = withRels[i] as TWithEntry;
      const target = relTarget(readable, rel.name);
      if (!target) continue;
      const path = `${prefix}${rel.name}`;
      const nested = rel.controls ?? {};
      const visited = visit(rel, target, path, nested, readable);
      if (visited instanceof HttpError) return visited;
      const children = nested.$with ?? rel.$with;
      const walked = this._walkWith(children, target, `${path}.`, visit);
      if (walked instanceof HttpError) return walked;
      if (visited === undefined && walked === children) continue;
      const controls = { ...(visited ?? nested) };
      if (walked !== undefined) controls.$with = walked;
      out ??= [...withRels];
      out[i] = { ...rel, controls };
    }
    return out ?? withRels;
  }

  /**
   * The strip that takes an optional object out of the rows — and of the
   * related rows of `withRels` — when this request sees nothing in it, but it
   * has a leaf the request may not see: a write-only one, or one `hasField`
   * hides. A document store returns `{}` when only that leaf has a value,
   * `null` or no key when none has, which would tell them apart. A required
   * object is in every row and stays. `undefined` when there is no such
   * object, or the store has no nested objects.
   */
  private _emptiedBySeal(withRels: unknown): TRowStrip | undefined {
    // (optional: the partial-mock readables in *.spec.ts have no adapter)
    if (!this._model.dbAdapter?.supportsNestedObjects?.()) return undefined;
    const { sealedFor, scoped } = this.fieldVisibility;
    const paths = new Set<string>();
    const removable = new Set<string>();
    const add = (readable: AtscriptDbReadable<any>, prefix: string): void => {
      const sealed = sealedFor(readable, prefix);
      if (!scoped && sealed.size === 0) return;
      for (const [leaf, parents] of this._optionalObjectsOf(readable)) {
        if (removable.has(prefix + parents.at(-1)!)) continue;
        if (!sealed.has(leaf) && (!scoped || this.hasField(prefix + leaf))) continue;
        for (const parent of parents) removable.add(prefix + parent);
        paths.add(`${prefix}${leaf.slice(0, leaf.lastIndexOf("."))}.`);
      }
    };
    add(this._model, "");
    this._walkWith(withRels, this._model, "", (_rel, target, path) => {
      add(target, `${path}.`);
      return undefined;
    });
    if (paths.size === 0) return undefined;
    return planStrip([...paths], undefined, {
      bareParent: (path) => (removable.has(path) ? "gone" : undefined),
    });
  }

  /**
   * Each nested leaf of `readable` with the objects around it that a row may
   * lack: the first optional one and those below it. Once per readable.
   */
  private _optionalObjectsOf(
    readable: AtscriptDbReadable<any>,
  ): ReadonlyMap<string, readonly string[]> {
    let map = this._targetOptionalObjects.get(readable);
    if (!map) {
      map = new Map();
      for (const leaf of [...this._leavesOf(readable), ...this._writeOnlyOf(readable)]) {
        const parents: string[] = [];
        for (let at = leaf.indexOf("."); at >= 0; at = leaf.indexOf(".", at + 1)) {
          const parent = leaf.slice(0, at);
          if (parents.length > 0 || readable.flatMap?.get(parent)?.optional === true) {
            parents.push(parent);
          }
        }
        if (parents.length > 0) map.set(leaf, parents);
      }
      this._targetOptionalObjects.set(readable, map);
    }
    return map;
  }

  /**
   * The read controls with every level sealed — the root `$select` (`select`,
   * the {@link transformProjection} result) and each `$with` entry's
   * `$select` lose the paths {@link TDbFieldVisibility.sealedFor} names for
   * their readable (an exclusion is forced when there is no projection), so
   * sealed values never leave the database. Runs AFTER `transformProjection`
   * so permission overlays compose: they see the wire `$select`, this
   * guarantees the seal on whatever they return.
   */
  private _sealControls(
    controls: Record<string, unknown>,
    select: UniqueryControls["$select"] | undefined,
  ): TSealedControls {
    const vis = this.fieldVisibility;
    const $with = this._walkWith(
      controls.$with,
      this._model,
      "",
      (rel, target, path, nested, from) => {
        const sub = (nested.$select ?? rel.$select) as UniqueryControls["$select"] | undefined;
        if (isMixedMap(sub)) throw mixedSelect();
        const sealed = vis.sealedFor(target, `${path}.`);
        // (every field readable: nothing to leave out)
        if (sealed.size === 0 && !this._hasFieldOverridden) return undefined;
        const own = this._sealSelect(sub, sealed, target, `${path}.`);
        const $select = this._withoutHiddenJoinKeys(
          own,
          from._relatedJoinFields(rel.name),
          (key) =>
            selfOrAncestor(key, sealed) === undefined && this._visibleAt(target, `${path}.`, key),
        );
        return $select === sub ? undefined : { ...nested, $select };
      },
    );
    const out: TSealedControls = {
      ...controls,
      $select: this._sealSelect(select, vis.sealedFor(this._model), this._model),
    };
    if ($with !== controls.$with) out.$with = $with;
    return out;
  }

  // ── Index visibility gating ────────────────────────────

  /**
   * The text / vector / geo indexes of the bound readable with the LOGICAL
   * field paths each reads, and which one answers when a request names none.
   * Text and vector entries are the adapter's `getSearchIndexes()` (the names
   * `$index` / `$vector` address, their `fields` and `isDefault`; an entry
   * without `fields` lists every field — fail-closed); geo entries are the
   * `@db.index.geo` indexes. The request gate checks every listed path against
   * {@link hasField} and the `@db.writeOnly` fields; permission
   * overlays use it to prune `/meta` (`searchIndexes`, `searchable`,
   * `vectorSearchable`, `geoSearchable`). Computed once. Override to describe
   * an index the model cannot express.
   */
  protected indexFieldPaths(): readonly TDbIndexFieldPaths[] {
    return (this._indexFieldPathsCache ??= [
      ...this._searchIndexFieldPaths(),
      ...this._geoIndexFieldPaths(),
    ]);
  }

  private _searchIndexFieldPaths(): TDbIndexFieldPaths[] {
    const advertised =
      typeof this._model.getSearchIndexes === "function" ? this._model.getSearchIndexes() : [];
    const out = advertised.map((info): TDbIndexFieldPaths => {
      const entry: TDbIndexFieldPaths = {
        name: info.name,
        type: info.type === "vector" ? "vector" : "text",
        fields: info.fields ?? this._invertibleFields,
        isDefault: info.isDefault === true,
      };
      if (info.aliases?.length) entry.aliases = info.aliases;
      return entry;
    });
    // An adapter that flags no default: the core's default of that type.
    for (const type of ["text", "vector"] as const) {
      const def = findSearchIndex(
        out.filter((entry) => entry.type === type),
        undefined,
      );
      if (def) def.isDefault = true;
    }
    return out;
  }

  /** `@db.index.geo` indexes — their fields carry physical names, mapped back to logical paths. */
  private _geoIndexFieldPaths(): TDbIndexFieldPaths[] {
    const readable = this._model;
    if (!(readable.indexes instanceof Map)) return [];
    // A derived column never shadows the regular field sharing its physical
    // name (document adapters).
    const logical = new Map<string, string>();
    for (const fd of readable.fieldDescriptors) {
      if (fd.ignored) continue;
      const prev = logical.get(fd.physicalName);
      if (prev === undefined || this._derivedSource.has(prev))
        logical.set(fd.physicalName, fd.path);
    }
    const out: TDbIndexFieldPaths[] = [];
    for (const index of readable.indexes.values()) {
      if (index.type !== "geo") continue;
      out.push({
        name: index.name,
        type: "geo",
        fields: index.fields.map((field) => logical.get(field.name) ?? field.name),
        isDefault: out.length === 0,
      });
    }
    return out;
  }

  /**
   * A read may meet a sealed field: {@link hasField} is overridden, or the
   * model has `@db.writeOnly` fields (never readable through a search hit or a
   * grouped value).
   */
  private get _sealsActive(): boolean {
    return this._hasFieldOverridden || this._writeOnlySet.size > 0;
  }

  /** Every path `entry` reads is visible to this request. */
  private _indexVisible(entry: TDbIndexFieldPaths): boolean {
    return entry.fields.every(
      (path) =>
        this.fieldVisibility.isVisible(path) &&
        selfOrAncestor(path, this._writeOnlySet) === undefined,
    );
  }

  /**
   * The 400 of a grouped query reading a `@db.writeOnly` field through any path
   * it returns or orders by ({@link returnedPaths}). A field {@link hasField}
   * hides falls through to the capability gate's `Unknown field`.
   */
  private _checkAggregateSealed(refs: TQueryPathRefs): HttpError | undefined {
    const sealed = returnedPaths(refs).find(
      (path) =>
        selfOrAncestor(path, this._writeOnlySet) !== undefined &&
        this.fieldVisibility.isVisible(path),
    );
    if (sealed === undefined) return undefined;
    return badRequest(
      sealed,
      `Field "${sealed}" is @db.writeOnly and cannot be aggregated`,
      "FIELD_WRITE_ONLY",
      { params: { field: sealed, op: "aggregate" } },
    );
  }

  /**
   * The 400 of a grouped query over a value that HOLDS a field the caller may
   * not read (`max(cfg)` over a write-only `cfg.token`, or over a leaf
   * {@link hasField} hides): it would be returned whole. After the capability
   * gate, which answers for an unknown path and for an object parent; the
   * reply names no inner field.
   */
  private _checkAggregateHolds(refs: TQueryPathRefs): HttpError | undefined {
    const { isVisible, sealedFor } = this.fieldVisibility;
    const sealed = [...sealedFor(this._model)];
    if (this._hasFieldOverridden) {
      sealed.push(...this._leavesOf(this._model).filter((leaf) => !isVisible(leaf)));
    }
    const field = returnedPaths(refs).find((path) =>
      sealed.some((inner) => inner.startsWith(`${path}.`)),
    );
    if (field === undefined) return undefined;
    return badRequest(field, `Field "${field}" cannot be aggregated`, "FIELD_NOT_PERMITTED", {
      params: { field, op: "aggregate" },
    });
  }

  /**
   * Native text search serves this request: the adapter searches natively
   * and — while the readable has sealed fields — the default index (when the
   * request names none) reads only visible fields. A named index is gated by
   * {@link checkCapabilities}. Answered once per request (keyed by its
   * parsed controls).
   */
  private _nativeSearch(controls: Record<string, unknown>): boolean {
    let native = this._nativeSearchByRequest.get(controls);
    if (native === undefined) {
      native = this._resolveNativeSearch(controls);
      this._nativeSearchByRequest.set(controls, native);
    }
    return native;
  }

  private _resolveNativeSearch(controls: Record<string, unknown>): boolean {
    if (!this._model.isSearchable()) return false;
    if (!this._sealsActive) return true;
    if (typeof controls.$index === "string" && controls.$index) return true;
    const def = this.indexFieldPaths().find((e) => e.type === "text" && e.isDefault);
    return def === undefined || this._indexVisible(def);
  }

  /**
   * Index visibility gate (while the readable has sealed fields), run by
   * {@link checkCapabilities} on every read: the geo index `/geo` reads
   * (`$index`, or the default one), the vector index `$vector` names (or the
   * default one) and the text index `$index` names must read only visible
   * paths; otherwise the request is answered exactly like one naming a
   * nonexistent index (the core's wording).
   */
  private _checkIndexGate(controls: Record<string, unknown>): HttpError | undefined {
    if (!this._sealsActive) return undefined;
    const name = typeof controls.$index === "string" ? controls.$index : undefined;
    // `$center` marks a geo search (`/geo` requires it; the other endpoints'
    // controls DTOs reject it). The text / vector gate below still runs.
    if (controls.$center !== undefined) {
      const geoIndexes = this.indexFieldPaths().filter((e) => e.type === "geo");
      const entry =
        name === undefined
          ? geoIndexes.find((e) => e.isDefault)
          : geoIndexes.find((e) => e.name === name);
      // A hidden geo index answers exactly like a nonexistent one: the core's own
      // `GEO_INDEX_MISSING` error, through the same mapping (code included).
      if (entry && !this._indexVisible(entry)) {
        return dbErrorToHttp(
          new DbError("GEO_INDEX_MISSING", [
            { path: name ?? "", message: geoIndexNotFoundMessage(this._model.tableName, name) },
          ]),
        );
      }
    }
    if (!controls.$search) return undefined;
    if (controls.$vector !== undefined) {
      const vectorName = typeof controls.$vector === "string" ? controls.$vector : "";
      const entry = this.indexFieldPaths().find(
        (e) => e.type === "vector" && (vectorName ? e.name === vectorName : e.isDefault),
      );
      if (entry && this._indexVisible(entry)) return undefined;
      return invalidQuery("$vector", vectorIndexNotFoundMessage(vectorName || undefined));
    }
    if (!this._model.isSearchable()) return undefined; // the searchable-column fallback
    if (name) {
      // The core's `$index` resolution: declared names first, then aliases.
      const entry = findSearchIndex(
        this.indexFieldPaths().filter((e) => e.type === "text"),
        name,
      );
      if (!entry || !this._indexVisible(entry)) {
        return invalidQuery("$index", searchIndexNotFoundMessage(name));
      }
      return undefined;
    }
    // No `$index`: the default text index answers — refused like a missing
    // index when it reads a field this request can't see (a native search
    // over it would be a value oracle). `/meta` hides it by the same rule.
    const def = this.indexFieldPaths().find((e) => e.type === "text" && e.isDefault);
    if (def && !this._indexVisible(def)) {
      return invalidQuery("$search", searchIndexNotFoundMessage());
    }
    return undefined;
  }

  /**
   * `/meta`'s search surface as THIS request may use it — the rule of the
   * index gate: indexes reading a hidden or `@db.writeOnly` field are left out
   * of `searchIndexes`; `searchable` / `vectorSearchable` / `geoSearchable`
   * turn off when the index a request naming none would use reads one
   * (`searchable` stays on for the `@db.column.searchable` fallback when any
   * of its fields is visible).
   */
  private _applyIndexVisibility(meta: TMetaResponse): TMetaResponse {
    if (!this._sealsActive) return meta;
    // Every request-dependent answer the narrowing reads: per index whether it
    // is visible, per fallback field whether it is, and native searchability.
    const entries = this.indexFieldPaths();
    const indexVisible = entries.map((e) => this._indexVisible(e));
    const isSearchable = this._model.isSearchable();
    const fallbackVisible = isSearchable
      ? []
      : this._searchFallbackFields.map((f) => this.fieldVisibility.isVisible(f.path));
    return metaVariant(
      this._metaVariants,
      meta,
      `i:${bits(indexVisible)}:${isSearchable ? 1 : 0}:${bits(fallbackVisible)}`,
      () => this._narrowIndexVisibility(meta, entries, indexVisible, isSearchable, fallbackVisible),
    );
  }

  /** {@link _applyIndexVisibility} for the given answers. */
  private _narrowIndexVisibility(
    meta: TMetaResponse,
    entries: readonly TDbIndexFieldPaths[],
    indexVisible: readonly boolean[],
    isSearchable: boolean,
    fallbackVisible: readonly boolean[],
  ): TMetaResponse {
    const visibleDefault = (type: "text" | "vector" | "geo") => {
      const at = entries.findIndex((e) => e.type === type && e.isDefault);
      return at >= 0 && indexVisible[at];
    };
    const has = (type: "text" | "vector" | "geo") => entries.some((e) => e.type === type);
    const anyVisible = (type: "text" | "vector" | "geo") =>
      entries.some((e, i) => e.type === type && indexVisible[i]);
    const hidden = new Set(
      entries.filter((e, i) => e.type !== "geo" && !indexVisible[i]).map((e) => e.name),
    );
    // (an adapter that searches without listing an index is not gated)
    const searchable = isSearchable
      ? !has("text") || visibleDefault("text")
      : fallbackVisible.some(Boolean);
    // The read controls the index gate would refuse, left out of `crud`:
    // `$index` / `$fuzzy` / `$rank` with no visible text index (nor the fallback),
    // `$snippet` with no visible text index that returns excerpts,
    // `$vector` / `$threshold` with no visible vector index, `$search` with
    // neither; `/geo` with no visible geo index.
    const textUsable = searchable || (isSearchable && anyVisible("text"));
    const vectorUsable = anyVisible("vector");
    const unusable = new Set<string>();
    if (has("text") && !anyVisible("text")) unusable.add("index");
    if (meta.searchable && !textUsable) unusable.add("fuzzy").add("rank");
    if (!entries.some((e, i) => e.type === "text" && indexVisible[i] && this._snippets(e.name))) {
      unusable.add("snippet");
    }
    if (has("vector") && !vectorUsable) unusable.add("vector").add("threshold");
    if ((meta.searchable || has("vector")) && !textUsable && !vectorUsable) unusable.add("search");
    const crud: TCrudPermissions = { ...meta.crud };
    if (unusable.size > 0) {
      for (const op of ["query", "pages"] as const) {
        const controls = crud[op];
        if (controls) crud[op] = controls.filter((c) => !unusable.has(c));
      }
    }
    if (has("geo") && !anyVisible("geo")) delete crud.geo;
    return {
      ...meta,
      crud,
      searchIndexes: (meta.searchIndexes ?? []).filter((i) => !hidden.has(i.name)),
      searchable: meta.searchable && searchable,
      vectorSearchable: meta.vectorSearchable && visibleDefault("vector"),
      geoSearchable: meta.geoSearchable && visibleDefault("geo"),
    };
  }

  // ── Hooks (overridable) ────────────────────────────────────────────────

  /**
   * Compute an embedding vector from a search term.
   * Override in subclass to integrate with your embedding provider (OpenAI, etc.).
   * Called when `$vector` is present in query controls.
   */
  protected computeEmbedding(_search: string, _fieldName?: string): Promise<number[]> {
    throw new HttpError(501, "Vector search requires computeEmbedding() to be implemented");
  }

  /**
   * Transform filter before querying. Override to add tenant filtering, etc.
   * May return a Promise for async lookups (session, permissions).
   */
  protected transformFilter(filter: FilterExpr): FilterExpr | Promise<FilterExpr> {
    return filter;
  }

  /**
   * Transform filter for the `/one/:id` and `/one?...` endpoints. Defaults to
   * {@link transformFilter} so any row-level read overlay applied to `/query` /
   * `/pages` also gates id-based reads (existence is not leaked through
   * `findById`). Override to scope `/one` differently.
   */
  protected transformOne(filter: FilterExpr): FilterExpr | Promise<FilterExpr> {
    return this.transformFilter(filter);
  }

  /**
   * Rewrites the sub-filter of a CLIENT relational predicate before it runs
   * — the row overlay of the related table. `path` is the
   * dotted navigation chain from this controller's table: `"ticket"` for
   * `ticket=$some(…)`, `"ticket.team"` for a predicate nested in its
   * operand, `"tickets.issues"` for `$with=tickets(issues=$some(…))`.
   * Default identity.
   *
   * Applied to client predicates only (the URL filter and `$with`
   * sub-filters, on `/query` incl. `$groupBy` and `$count`, `/pages`, `/geo`
   * and `/one`, and a query target's filter), after the request gate and before {@link transformFilter};
   * a nested predicate's operand is rewritten before the operand holding it,
   * and the hook's output is not walked again. Server-side filters
   * ({@link transformFilter}, {@link transformOne}, {@link actionRowScope})
   * never pass through it. Return the operand conjoined with the related
   * rows the caller may see — `$some` then only matches, and `$none` only
   * excludes, on VISIBLE related rows, exactly as `$with` shows them:
   *
   * ```ts
   * protected transformRelationFilter(path: string, filter: FilterExpr) {
   *   return path === "ticket" ? { $and: [{ teamId: { $in: currentTeams() } }, filter] } : filter
   * }
   * ```
   */
  protected transformRelationFilter(
    _path: string,
    filter: FilterExpr,
  ): FilterExpr | Promise<FilterExpr> {
    return filter;
  }

  /** The client relational-predicate gate — one per controller. */
  private _relationGate(): RelationPredicateGate {
    return (this._relGate ??= new RelationPredicateGate({
      readable: this._model,
      hasField: (path) => this.hasField(path),
      visibleAt: (readable, prefix, path) => this._visibleAt(readable, prefix, path),
      writeOnlyOf: (readable) => this._writeOnlyOf(readable),
      capabilities: () => this.capabilities,
    }));
  }

  /**
   * The client filter with every relational predicate operand rewritten by
   * {@link transformRelationFilter} — and `parsed.controls.$with` replaced by
   * its rewritten tree. Costs nothing unless the hook is
   * overridden.
   */
  private async _relationOverlay<F extends FilterExpr | undefined>(parsed: {
    filter?: F;
    controls?: object;
  }): Promise<F> {
    if (this.transformRelationFilter === AsDbReadableController.prototype.transformRelationFilter) {
      return parsed.filter as F;
    }
    const hook = (path: string, filter: FilterExpr) => this.transformRelationFilter(path, filter);
    const controls = parsed.controls as Record<string, unknown> | undefined;
    if (controls?.$with !== undefined) {
      // Only the client's `$with` predicates are overlaid (server-added ones
      // — e.g. a row scope conjoined in `validateControls` — are the policy
      // itself). A client predicate the server hook replaced by a copy would
      // escape the overlay: fail closed instead.
      const recorded = this._clientWith.get(controls);
      // `null` / no recorded predicate: the client's `$with` held none.
      if (recorded !== null && recorded?.predicates.size !== 0) {
        const scope = recorded
          ? { predicates: recorded.predicates, seen: new Set<object>() }
          : undefined;
        controls.$with = await overlayWithFilters(controls.$with, "", hook, scope);
        if (scope && scope.seen.size !== scope.predicates.size) {
          throw new HttpError(
            500,
            "validateControls replaced a client $with relational predicate — wrap the client's $with filter (keep its object), do not copy or drop it",
          );
        }
      }
    }
    return (
      parsed.filter ? await overlayRelationFilter(parsed.filter, "", hook) : parsed.filter
    ) as F;
  }

  /**
   * The subset of the row-level action `names` the caller may run — what
   * `$actions` and `GET /meta/actions/:id` list from.
   * `names` holds only actions {@link buildActions} lists: an
   * action hidden there is in no action list. The default keeps the names
   * present in the per-request `/meta` envelope (`applyMetaOverlay` over the
   * cached one), or all of them when `applyMetaOverlay` is not overridden
   * (no call). Override it to answer from per-action permission checks
   * without building the whole `/meta` overlay on every `$actions` read.
   * Runs after {@link prepareRequest}. Names it returns that are not in
   * `names` are ignored.
   */
  protected allowedActions(
    names: readonly string[],
  ): readonly string[] | Promise<readonly string[]> {
    if (this._overlayIsNoOp) return names;
    return (async () => {
      // This controller's own envelope (`@DbActionsFrom` entries are judged by their source).
      const meta = await (this._hasDelegations ? super.resolveMeta() : this.resolveMeta());
      const present = new Set(meta.actions.map((a) => a.name));
      return names.filter((name) => present.has(name));
    })();
  }

  /**
   * The rows the row-level action `actionName` may run on,
   * as an extra row filter; `undefined` or `{}` = no restriction (the
   * default). Enforced by the action gate — the action's ids / rows are
   * loaded under {@link rowOverlay}, then checked against this filter (or —
   * without an overlay — the filter joins the load), so an id outside it gets
   * the same coded 404 (`code: "NOT_FOUND"`, see `notFoundError`) as a
   * missing one — and reflected in `$actions` and
   * `GET /meta/actions`, which list the action only on rows inside it.
   *
   * The hook receives the candidate rows (`ctx`), so a scope can depend on
   * them — what `ctx.purpose`, `ctx.ids` and `ctx.loadRows` hold, and when the
   * hook is asked before any load, is documented on {@link TDbActionScopeContext}.
   * Called only with at least one candidate, at most once per action per
   * evaluation. An answer restricting nothing (`undefined`, `null`, `{}`)
   * makes the gate load no row at all; a restriction is folded into the one
   * row load. The result only restricts (`ids ∧ rowOverlay ∧ scope`); a throw
   * fails the request — never a silent "allow". The filter runs straight
   * against the bound readable: it may use fields {@link hasField} hides, and
   * nothing of it reaches the response. Runs after {@link prepareRequest} and,
   * on the action route, after the request body is read and
   * {@link resolveRowIds}.
   *
   * Not overriding it costs nothing; a one-parameter override keeps working.
   * moost-db always passes `ctx` — it is optional in the signature only so
   * `super.actionRowScope(name)` calls in existing overrides keep compiling.
   *
   * ```ts
   * protected async actionRowScope(action: string, ctx: TDbActionScopeContext) {
   *   if (action !== "resolve") return undefined
   *   const issues = await ctx.loadRows(["ticketKey"])
   *   const tickets = await ticketTable.findMany({
   *     filter: { key: { $in: issues.map((i) => i.ticketKey) }, teamId: currentTeamId() },
   *     controls: { $select: ["key"] },
   *   })
   *   return { ticketKey: { $in: tickets.map((t) => t.key) } }
   * }
   * ```
   *
   * The scope may use relational predicates — a server-side
   * filter, so no `@db.rel.filterable` opt-in and no
   * {@link transformRelationFilter} apply. On an Issue controller:
   *
   * ```ts
   * protected actionRowScope(action: string) {
   *   return action === "resolve"
   *     ? { ticket: { $some: { teamId: { $in: currentTeams() }, status: "open" } } }
   *     : undefined
   * }
   * ```
   */
  protected actionRowScope(
    _actionName: string,
    _ctx?: TDbActionScopeContext,
  ): FilterExpr | undefined | Promise<FilterExpr | undefined> {
    return undefined;
  }

  /**
   * The fields the row-level action `actionName` may be judged on where a
   * request lists actions (`$actions`, `GET /meta/actions/:id`): a predicate
   * over field paths, ANDed with {@link hasField}; `undefined` = no further
   * restriction (the default). One such request answers for several actions,
   * while a permission layer may show each of them other fields: a hidden one
   * of its `requiredFields` reaches the action's `disabled` rule as
   * `undefined`, so neither the listing nor a reason tells its value, and an id
   * naming the row by a hidden unique key does not list the action. On the
   * action's own route {@link hasField} answers for that action alone.
   */
  protected actionFieldVisible(
    _actionName: string,
  ): ((path: string) => boolean) | undefined | Promise<((path: string) => boolean) | undefined> {
    return undefined;
  }

  /**
   * The read scope a query target (an action request `{ query }`) resolves
   * under, on top of the action's row overlay — so "every
   * row matching the query" never reaches rows the caller cannot list. A
   * view resolving a delegated action's query target applies it too.
   * Default: `transformFilter({})` (the read overlay of `/query`). Throw an
   * `HttpError` to refuse query targets for the caller (e.g. no read grant).
   *
   * Runs as a READ of this controller: it is called in a child of the
   * action event — of the delegating event for a view resolving a delegated
   * target — (moost `withControllerContext`, the controller's `query`
   * handler) after `prepareRequest({ endpoint: "query", controls, filter })`
   * with the target's own filter and controls — so a permission layer's
   * per-request state is the READ request's (its read grant, the policy of
   * the relations its predicates touch), never the action's, and nothing of
   * it leaks back. The target's query (`q` filter and controls, `exclude`)
   * is validated in that read context ({@link validateControls},
   * {@link checkCapabilities}, {@link hasField}), where the client
   * predicates' {@link transformRelationFilter} also runs: a query target
   * never filters on, nor counts by, a field the caller can't read.
   * {@link resolveQuery} does not call it (there is no action of this
   * controller to scope).
   */
  protected queryTargetScope(
    _action: string,
  ): FilterExpr | undefined | Promise<FilterExpr | undefined> {
    return this.transformFilter({} as FilterExpr);
  }

  /**
   * Transform projection before querying.
   * May return a Promise for async lookups. A request with `$snippet` runs it
   * once more with `$select=<the snippet field>`: the excerpt is served only
   * when the result keeps that field.
   */
  protected transformProjection(
    projection?: UniqueryControls["$select"],
  ): UniqueryControls["$select"] | undefined | Promise<UniqueryControls["$select"] | undefined> {
    return projection;
  }

  // ── Host-computed view fields (@db.compute.host) ───────

  /**
   * The shared projection step of `/query`, `/pages`, `/geo` and `/one`:
   * adds the currency / unit field of each selected quantity and the version
   * field, as if the client had named them and before everything that narrows
   * the read, plans the bound
   * view's host fields out of the wire `$select` (core `planHostSelect` under
   * {@link fieldVisibility}: host fields removed, the
   * requested ones' inputs added), runs {@link transformProjection} on the
   * result (host fields never reach it, nor the db: a host field it names is
   * dropped again), then seals every projection level. `finish` completes it
   * once the endpoint is past its own checks: the preferred-id widening and
   * the host step — what every read endpoint then passes to
   * {@link _runReadWithActions}.
   * @throws HttpError 400 for a `$select` that mixes inclusion and exclusion.
   */
  private async _projectRead(controls: Record<string, unknown>): Promise<{
    sealed: TSealedControls;
    finish: () => TProjectedRead;
  }> {
    const raw = this._widenVersionProjection(
      this.widenQuantityRefProjection(controls.$select as UniqueryControls["$select"]),
    );
    let plan =
      this._hostFields.size > 0
        ? planHostRead(this._hostSource, raw, this.fieldVisibility.isVisible)
        : undefined;
    const transformed = await this.transformProjection(plan ? plan.select : raw);
    if (plan) plan = withoutHostFields(this._hostSource, plan, transformed);
    const sealed = this._sealControls(controls, plan ? plan.select : transformed);
    const finish = (): TProjectedRead => {
      const select = this._widenSealed(sealed.$select);
      let kept: string[] | null | undefined;
      const keptPaths = (): string[] | null =>
        kept === undefined ? (kept = this._resolveProjectionForAugmenter(select)) : kept;
      return {
        select,
        kept: keptPaths,
        host: plan && serveHost(this._hostSource, plan, keptPaths(), this._rowShape),
        emptied: this._emptiedBySeal(sealed.$with),
      };
    };
    return { sealed, finish };
  }

  /**
   * {@link widenPreferredIdProjection} of a sealed `$select` — memoized for the
   * forced exclusion of a read without `$select` (one object per sealed set,
   * see {@link _sealSelect}): its widening depends on the controller alone.
   */
  private _widenSealed(
    select: UniqueryControls["$select"] | undefined,
  ): UniqueryControls["$select"] | undefined {
    if (select === undefined || !this._forcedExclusions.has(select)) {
      return this.widenPreferredIdProjection(select);
    }
    let widened = this._widenedExclusions.get(select);
    if (widened === undefined) {
      const out = this.widenPreferredIdProjection(select);
      if (out !== undefined && out !== select) freezeShared(out);
      this._widenedExclusions.set(select, out);
      widened = out;
    }
    return widened;
  }

  private widenPreferredIdProjection(
    projection?: UniqueryControls["$select"],
  ): UniqueryControls["$select"] | undefined {
    if (projection === undefined) return projection;
    if (Array.isArray(projection)) {
      return this._preferredIdSet.size === 0 ? projection : this._widenArrayProjection(projection);
    }
    return this._widenMapProjection(projection as Record<string, unknown>);
  }

  private _widenArrayProjection(
    projection: readonly unknown[],
  ): UniqueryControls["$select"] | undefined {
    const stringItems = new Set<string>();
    for (const item of projection) {
      if (typeof item === "string") stringItems.add(item);
    }
    let allPresent = true;
    for (const field of this._preferredIdSet) {
      if (!stringItems.has(field)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) return projection as UniqueryControls["$select"];
    const out = [...projection] as unknown[];
    for (const field of this._preferredIdSet) {
      if (!stringItems.has(field)) out.push(field);
    }
    return out as UniqueryControls["$select"];
  }

  private _widenMapProjection(
    projection: Record<string, unknown>,
  ): UniqueryControls["$select"] | undefined {
    if (Object.keys(projection).length === 0) return projection as UniqueryControls["$select"];
    const shape = mapShape(projection);
    const included = new Set(shape.included);
    const excluded = new Set(shape.excluded);
    if (this._preferredIdSet.size === 0) return projection as UniqueryControls["$select"];

    if (excluded.size === 0) {
      let allPresent = true;
      for (const field of this._preferredIdSet) {
        if (!included.has(field)) {
          allPresent = false;
          break;
        }
      }
      if (allPresent) return projection as UniqueryControls["$select"];
      const widened: Record<string, 1> = {};
      for (const k of included) widened[k] = 1;
      for (const field of this._preferredIdSet) widened[field] = 1;
      return widened as UniqueryControls["$select"];
    }

    const widened: Record<string, 1> = {};
    for (const path of this._invertExclusion(excluded)) widened[path] = 1;
    for (const field of this._preferredIdSet) widened[field] = 1;
    return widened as UniqueryControls["$select"];
  }

  /**
   * The logical paths an exclusion keeps. A path goes when it, an ancestor
   * or a descendant is excluded: excluding an object parent excludes its
   * whole subtree, and a kept parent would carry an excluded child back
   * (its other leaves stay listed on their own). Dropping only the exact
   * paths would let `$select=-a` return `a`'s leaves.
   */
  private _invertExclusion(excluded: ReadonlySet<string>): string[] {
    return this._invertibleFields.filter((path) => {
      if (selfOrAncestor(path, excluded) !== undefined) return false;
      const prefix = `${path}.`;
      for (const key of excluded) {
        if (key.startsWith(prefix)) return false;
      }
      return true;
    });
  }

  /**
   * Auto-includes the sibling-ref field whenever its `@db.amount.currency.ref`
   * / `@db.amount.minor.ref` / `@db.unit.ref` quantity is selected — UI must never get a value without
   * its dimension. A field the controller hides ({@link hasField}) is not
   * added. No-op when `$select` is undefined (full row covers it).
   */
  private widenQuantityRefProjection(
    projection?: UniqueryControls["$select"],
  ): UniqueryControls["$select"] | undefined {
    if (this._quantityRefByPath.size === 0 || projection === undefined) {
      return projection;
    }
    if (Array.isArray(projection)) {
      return this._widenQuantityArrayProjection(projection);
    }
    return this._widenQuantityMapProjection(projection as Record<string, unknown>);
  }

  private _widenQuantityArrayProjection(
    projection: readonly unknown[],
  ): UniqueryControls["$select"] | undefined {
    const stringItems = new Set<string>();
    for (const item of projection) {
      if (typeof item === "string") stringItems.add(item);
    }
    const { isVisible } = this.fieldVisibility;
    const toAdd: string[] = [];
    for (const [valuePath, refPath] of this._quantityRefByPath) {
      if (stringItems.has(valuePath) && !stringItems.has(refPath) && isVisible(refPath)) {
        toAdd.push(refPath);
        stringItems.add(refPath);
      }
    }
    if (toAdd.length === 0) return projection as UniqueryControls["$select"];
    return [...projection, ...toAdd] as UniqueryControls["$select"];
  }

  private _widenQuantityMapProjection(
    projection: Record<string, unknown>,
  ): UniqueryControls["$select"] | undefined {
    if (Object.keys(projection).length === 0) return projection as UniqueryControls["$select"];
    const shape = mapShape(projection);
    const included = new Set(shape.included);
    const excluded = new Set(shape.excluded);

    if (excluded.size === 0) {
      const { isVisible } = this.fieldVisibility;
      const toAdd: string[] = [];
      for (const [valuePath, refPath] of this._quantityRefByPath) {
        if (included.has(valuePath) && !included.has(refPath) && isVisible(refPath)) {
          toAdd.push(refPath);
        }
      }
      if (toAdd.length === 0) return projection as UniqueryControls["$select"];
      const widened: Record<string, 1> = {};
      for (const k of included) widened[k] = 1;
      for (const k of toAdd) widened[k] = 1;
      return widened as UniqueryControls["$select"];
    }

    // Exclusion form: don't silently override an explicit exclusion of a ref dimension.
    return projection as UniqueryControls["$select"];
  }

  /**
   * Adds the `@db.column.version` field to an inclusion: a row that is saved
   * back without it is not checked for conflicts. Not a field the controller
   * hides ({@link hasField}); an exclusion that names it is followed.
   */
  private _widenVersionProjection(
    projection: UniqueryControls["$select"] | undefined,
  ): UniqueryControls["$select"] | undefined {
    const version = this._model.versionColumn;
    const shape = selectShape(projection);
    if (version === undefined || shape.kind === "all") return projection;
    const named = shape.kind === "list" ? shape.items : shape.included;
    // (an empty map or an exclusion reads every field it does not name)
    if (shape.kind === "map" && (named.length === 0 || shape.excluded.length > 0))
      return projection;
    if (named.includes(version) || !this.fieldVisibility.isVisible(version)) return projection;
    return (
      shape.kind === "list" ? [...named, version] : { ...shape.map, [version]: 1 }
    ) as UniqueryControls["$select"];
  }

  /** Normalize a post-`widenPreferredIdProjection` $select into `string[] | null` (`null` = all fields). */
  private _resolveProjectionForAugmenter(
    select: UniqueryControls["$select"] | undefined,
  ): string[] | null {
    const shape = selectShape(select);
    if (shape.kind === "all") return null;
    if (shape.kind === "list") {
      return [...new Set(shape.items.filter((item): item is string => typeof item === "string"))];
    }
    const { included, excluded } = shape;
    if (excluded.length > 0) return this._invertExclusion(new Set(excluded));
    return included.length > 0 ? [...included] : null;
  }

  /**
   * The row / rows-level actions this controller lists at all: those the
   * cached `/meta` envelope lists — the names
   * {@link buildActions} returned when it was built — in `/meta.actions`
   * order. `$actions`, `GET /meta/actions…` and a view delegating to this
   * controller start from it, so they always agree with the current
   * `/meta.actions` (rebuilt with it, never per request).
   */
  private async _listedRowLevelActions(
    rowLevel: readonly TDbActionEnvelope[],
  ): Promise<readonly TDbActionEnvelope[]> {
    const meta = await this._builtMeta();
    let listed = this._listedRowLevel.get(meta);
    if (!listed) {
      const names = new Set(meta.actions.map((a) => a.name));
      listed = rowLevel.filter((e) => names.has(e.info.name));
      this._listedRowLevel.set(meta, listed);
    }
    return listed;
  }

  /**
   * The {@link _listedRowLevelActions} narrowed to {@link allowedActions}; no
   * hook call when neither it nor `applyMetaOverlay` is overridden.
   */
  private async _resolveAugmentEnvelopes(): Promise<readonly TDbActionEnvelope[] | null> {
    const discovered = discoverRowLevelActions(this.constructor as Function, this.app, this.logger);
    // No row action at all: nothing to list, and no `/meta` build needed to tell.
    if (discovered.length === 0) return null;
    const rowLevelEnvelopes = await this._listedRowLevelActions(discovered);
    if (rowLevelEnvelopes.length === 0) return null;
    this._warnScopeWithoutIdentity();
    if (this._overlayIsNoOp && !this._hasAllowedActions) return rowLevelEnvelopes;
    const allowed = new Set(await this.allowedActions(rowLevelEnvelopes.map((e) => e.info.name)));
    const filtered = rowLevelEnvelopes.filter((e) => allowed.has(e.info.name));
    return filtered.length === 0 ? null : filtered;
  }

  /**
   * Once per class: `actionRowScope` is overridden (a permission layer always
   * does) while the controller's OWN row-level actions can't be scoped — the
   * readable has no identity, so `$actions` withholds every action with a
   * non-empty row scope. Silent for controllers without own row actions.
   */
  private _warnScopeWithoutIdentity(): void {
    const ctor = this.constructor as Function;
    if (
      !this._hasActionRowScope ||
      this._model.preferredId.length > 0 ||
      warnedNoIdentity.has(ctor)
    ) {
      return;
    }
    warnedNoIdentity.add(ctor);
    this.logger.warn(
      `actionRowScope() is overridden but "${this._model.tableName}" has no primary key — ` +
        `\`$actions\` withholds every action with a non-empty row scope`,
    );
  }

  /**
   * Returns a widened `$select` only when at least one `requiredFields` entry
   * is missing; `null` means "no widening needed". Of an object the select
   * reads in part only the other leaves are added. A field the request may
   * not see (`hasField`, derived source) is never added, nor
   * a host field (no column) — the action predicate sees it as
   * `undefined`.
   */
  private _widenSelectForActions(
    envelopes: readonly TDbActionEnvelope[],
    baseSelect: readonly string[],
  ): string[] | null {
    const result = new Set(baseSelect);
    for (const e of envelopes) {
      for (const f of requiredFieldsOf(e.raw)) {
        if (this._hostFields.has(f) || !this.fieldVisibility.isVisible(f)) continue;
        for (const path of unprojectedOf(f, result, this._rowShape)) result.add(path);
      }
    }
    return result.size > baseSelect.length ? [...result] : null;
  }

  /** `rowOverlay`: the request's row overlay, when the caller resolves it anyway (`/one`). */
  private async _prepareAugmentation(
    controls: Record<string, unknown>,
    projected: TProjectedRead,
    rowOverlay = () => this.rowOverlay(),
  ): Promise<TAugmentationPrep | null> {
    if (!controls.$actions) return null;
    const [own, delegations] = await Promise.all([
      this._resolveAugmentEnvelopes(),
      this._activeDelegations(),
    ]);
    if (own === null && delegations.length === 0) return null;
    const envelopes = own ?? [];
    let scopeOverlay: Promise<FilterExpr | undefined> | null = null;
    if (this._hasActionRowScope && envelopes.length > 0) {
      // Candidate-free, so it overlaps the read; the scope groups need the
      // read's rows (awaited in `_finishRows`).
      scopeOverlay = rowOverlay();
      scopeOverlay.catch(() => {});
    }
    let resolvedProjection = projected.kept();
    let widenedSelect: string[] | null = null;
    if (resolvedProjection !== null) {
      // A delegation's id paths are selected and KEPT: the client addresses
      // the source through them.
      const kept = new Set(resolvedProjection);
      for (const { paths } of delegations) for (const path of paths) kept.add(path);
      if (kept.size > resolvedProjection.length) widenedSelect = resolvedProjection = [...kept];
      widenedSelect = this._widenSelectForActions(envelopes, resolvedProjection) ?? widenedSelect;
    }
    const visible = await this._actionFields(envelopes);
    const fieldsOf = new Map(envelopes.map((e) => [e, this._listedFields(e, visible)]));
    return { envelopes, resolvedProjection, widenedSelect, scopeOverlay, delegations, fieldsOf };
  }

  /**
   * {@link actionRowScope} of every action in `names` for one evaluation
   * (`ctx`, in parallel, alongside `overlay`), grouped by filter — object
   * identity first, then structural equality (`filterKey`), so equal filters
   * share one query; each group's filter is composed with the row overlay
   * exactly as the gate composes it.
   */
  private async _resolveActionScopeGroups(
    names: readonly string[],
    ctx: TDbActionScopeContext,
    overlay: FilterExpr | undefined | Promise<FilterExpr | undefined>,
  ): Promise<TActionScopeGroup[]> {
    const [rowOverlay, scopes] = await Promise.all([
      overlay,
      Promise.all(names.map(async (name) => this._actionScope(name, ctx))),
    ]);
    // Keyed structurally; a filter `filterKey` can't key groups by identity
    const groups = new Map<unknown, TActionScopeGroup>();
    for (let i = 0; i < names.length; i++) {
      const scope = scopes[i];
      if (!scope) continue;
      const key = filterKey(scope) ?? scope;
      let group = groups.get(key);
      if (!group) {
        group = { filter: withOverlay(scope, rowOverlay), actions: [] };
        groups.set(key, group);
      }
      group.actions.push(names[i]);
    }
    return [...groups.values()];
  }

  /**
   * Per action of `names`, a per-row mask (parallel to `rows`) of rows
   * outside its {@link actionRowScope} — one id-only read per distinct
   * filter. The hook sees the rows' identities (`purpose`); a row lacking
   * its identity is in no scope. No candidate → no hook call, every row
   * masked for every action (fail closed). `undefined` when the hook is not
   * overridden or `rows` is empty.
   */
  private async _scopeMasks(
    rows: readonly (Record<string, unknown> | undefined)[],
    names: readonly string[],
    purpose: TDbActionScopePurpose,
    overlay: FilterExpr | undefined | Promise<FilterExpr | undefined>,
  ): Promise<Map<string, readonly boolean[]> | undefined> {
    if (!this._hasActionRowScope || rows.length === 0 || names.length === 0) return undefined;
    const { ids, index } = candidateIds(rows, this._model.preferredId);
    const masks = new Map<string, readonly boolean[]>();
    if (ids.length === 0) {
      const all = rows.map(() => true);
      for (const name of names) masks.set(name, all);
      return masks;
    }
    const source = this.readable as unknown as TRowsByIdSource;
    const groups = await this._resolveActionScopeGroups(
      names,
      createScopeContext(purpose, ids, source),
      overlay,
    );
    const found = await Promise.all(
      groups.map((group) => findRowsByIds(source, ids, group.filter, [])),
    );
    for (let g = 0; g < groups.length; g++) {
      const mask = index.map((i) => i < 0 || found[g][i] === undefined);
      for (const name of groups[g].actions) masks.set(name, mask);
    }
    return masks;
  }

  /**
   * The row filter {@link actionRowScope} returns for `action` and the
   * candidates of `ctx` — `undefined` when empty or when the hook is not
   * overridden (no call). THE per-action scope rule: the action gate,
   * `$actions` and `/meta/actions` all read it here.
   */
  private async _actionScope(
    action: string,
    ctx: TDbActionScopeContext,
  ): Promise<FilterExpr | undefined> {
    if (!this._hasActionRowScope) return undefined;
    return nonEmptyFilter(await this.actionRowScope(action, ctx));
  }

  /**
   * The fields `envelope`'s gate loads ({@link actionRowFields} under this
   * request's field visibility) — memoized unless visibility is request-scoped.
   */
  private _gateFields(envelope: TDbActionEnvelope): ReadonlySet<string> {
    const required = requiredFieldsOf(envelope.raw);
    if (this.fieldVisibility.scoped) return this[ACTION_FIELDS](required);
    let fields = this._gateFieldsMemo.get(envelope);
    if (!fields) {
      fields = this[ACTION_FIELDS](required);
      this._gateFieldsMemo.set(envelope, fields);
    }
    return fields;
  }

  /**
   * @internal The columns an action's rows are loaded with (reached by the
   * `@DbAction` interceptor too): its `requiredFields` under this request's
   * field visibility, narrowed by `own` ({@link actionFieldVisible}).
   */
  [ACTION_FIELDS](requiredFields: readonly string[], own?: (path: string) => boolean): Set<string> {
    const { scoped, isVisible } = this.fieldVisibility;
    if (!scoped && !own) return actionRowFields(this._model, requiredFields);
    return actionRowFields(
      this._model,
      requiredFields,
      own ? (path) => isVisible(path) && own(path) : isVisible,
      (path) => this._rowShape.columnsBelow(path),
    );
  }

  /** {@link actionFieldVisible} of each envelope; `undefined` when not overridden (no call). */
  private async _actionFields(
    envelopes: readonly TDbActionEnvelope[],
  ): Promise<TActionFields | undefined> {
    if (!this._hasActionFields) return undefined;
    const visible = await Promise.all(
      envelopes.map(async (e) => this.actionFieldVisible(e.info.name)),
    );
    return new Map(envelopes.map((e, i) => [e, visible[i]]));
  }

  /** The fields `envelope` is judged on where it is listed: what its gate loads, narrowed by {@link actionFieldVisible}. */
  private _listedFields(
    envelope: TDbActionEnvelope,
    visible: TActionFields | undefined,
  ): ReadonlySet<string> {
    const own = visible?.get(envelope);
    return own
      ? this[ACTION_FIELDS](requiredFieldsOf(envelope.raw), own)
      : this._gateFields(envelope);
  }

  /**
   * Whether `id` names `row` by a key `visible` shows — as calling the action
   * with it would resolve. Asked of the database only when a hidden unique key
   * is one the request itself could name the row by.
   */
  private async _namedBy(
    id: unknown,
    row: Record<string, unknown>,
    visible: (path: string) => boolean,
  ): Promise<boolean> {
    const { isVisible } = this.fieldVisibility;
    const own = this._model.resolveIdFilter(id, {
      isFieldVisible: (path) => isVisible(path) && visible(path),
    });
    if (!own) return false;
    const key = filterKey(own);
    const request = this._model.resolveIdFilter(id, this._idOpts);
    if (key !== undefined && request && key === filterKey(request)) return true;
    const { ids } = candidateIds([row], this._model.preferredId);
    const source = this.readable as unknown as TRowsByIdSource;
    return (await findRowsByIds(source, ids, own, []))[0] !== undefined;
  }

  /**
   * @internal The action gate's row overlay (reached by the `@DbAction`
   * interceptor through {@link ACTION_OVERLAY}): {@link rowOverlay}. The
   * action's {@link actionRowScope} is applied separately to the
   * loaded candidates ({@link ACTION_SCOPE}). The owner of the request's rows
   * ({@link rowOwner}) counts as one, although every read has it already: the
   * gate then checks the ids of a request before the handler gets them.
   */
  async [ACTION_OVERLAY](): Promise<FilterExpr | undefined> {
    const overlay = await this.rowOverlay();
    const { owner } = this.readable;
    const fields = owner && this._model.ownership?.fields;
    if (!fields) return overlay;
    const own = Object.fromEntries(
      fields.map(({ name, path }) => [path, owner[name]]),
    ) as FilterExpr;
    return overlay ? ({ $and: [own, overlay] } as FilterExpr) : own;
  }

  /**
   * @internal {@link resolveRowIds} for an action's validated ids: the
   * output validated, duplicate identities collapsed, and the
   * ids as the client sent them kept for the error bodies and summaries.
   */
  async [ROW_RESOLVE_IDS](
    ids: readonly Record<string, unknown>[],
    ctx: TDbRowIdsContext,
  ): Promise<TAppliedIds> {
    const resolved = (await this._runResolveRowIds(ids, ctx)) as Record<string, unknown>[];
    return applyResolvedIds(ids, resolved);
  }

  /** @internal {@link actionRowScope} for the gate's loaded candidates. */
  [ACTION_SCOPE](action: string, ctx: TDbActionScopeContext): Promise<FilterExpr | undefined> {
    return this._actionScope(action, ctx);
  }

  /** @internal `true` when {@link actionRowScope} is overridden. */
  get [ACTION_SCOPED](): boolean {
    return this._hasActionRowScope;
  }

  /**
   * @internal Resolves a query target (phase 1): the `query`
   * body validated (shape, `$search` / `$index` only, the read's capability
   * and index gate), then ONE read of `select` ordered by identity —
   * `filter (+ $search) ∧ overlay ∧ queryTargetScope ∧ ¬exclude`, at most
   * `cap + 1` rows. More than the cap → 400 `TARGET_TOO_LARGE`; a count
   * other than `expectCount` → 409 `TARGET_CHANGED`. `load` re-reads rows
   * of the snapshot that still match the same target (phase 2) — except for
   * the first batch, which directly follows the snapshot.
   */
  async [RESOLVE_TARGET](req: TTargetRequest): Promise<TResolvedTarget> {
    const { action } = req;
    const body = parseQueryTargetBody(action, req.query);
    const { rows, filter, findMany, exclude, visibleOf, cap } = await this._resolveMatching({
      label: action,
      body,
      cap: req.cap,
      maxExclude: req.maxExclude,
      overlay: req.overlay,
      scopeByAction: true,
      select: [...new Set(req.select)],
      sortBy: req.select,
      excludeShapes: req.excludeShapes,
      visibleOf: req.visibleOf,
    });
    // A `$limit` of its own: a search pipeline defaults to 1000 rows, which
    // would turn every later row of a large batch "stale".
    const byIds = (
      read: (q: unknown) => Promise<Record<string, unknown>[]>,
      ids: readonly Record<string, unknown>[],
      scope: FilterExpr | undefined,
      select: Iterable<string>,
    ) =>
      findRowsByIds(
        {
          findMany: (q) =>
            read({
              ...q,
              controls: { ...(q.controls as object), $limit: Math.max(ids.length, cap + 1) },
            }),
        },
        ids,
        scope,
        select,
      );
    const snapshotFields = new Set(req.select);
    let first = true;
    return {
      matched: rows.length,
      rows,
      dryRun: body.dryRun === true,
      exclude,
      visibleOf,
      load: (ids, select) => {
        if (!first) return byIds(findMany, ids, filter, select);
        // The first batch directly follows the snapshot in this request —
        // its rows matched moments ago, so it is not re-checked: served from
        // the snapshot, or (needing more fields) read by identity alone.
        // Later batches run after the handler worked on earlier ones.
        first = false;
        const fields = [...select];
        if (!fields.every((f) => snapshotFields.has(f))) {
          const plain = (q: unknown) =>
            this.readable.findMany(q as DbReadQuery<any, any>) as Promise<
              Record<string, unknown>[]
            >;
          return byIds(plain, ids, undefined, fields);
        }
        // The kept paths per id shape (the fields plus the id's own keys), split once.
        const pathsByShape = new Map<string, TSplitPaths>();
        const pathsOf = (id: Record<string, unknown>): TSplitPaths => {
          const keys = Object.keys(id);
          const shape = keys.join("\x1f");
          let paths = pathsByShape.get(shape);
          if (!paths) pathsByShape.set(shape, (paths = splitPaths(new Set([...fields, ...keys]))));
          return paths;
        };
        return Promise.resolve(
          alignRowsToIds(rows, ids).map((row, i) =>
            row ? projectRow(row, pathsOf(ids[i]!)) : undefined,
          ),
        );
      },
    };
  }

  /**
   * The shared resolver behind query targets and {@link resolveQuery}: the
   * query body validated, checked and run as a READ of this controller, then
   * ONE read of `select` ordered by `sort` — `filter (+ $search) ∧ overlay ∧
   * scope ∧ ¬exclude`, at most `cap + 1` rows. More than `cap` → 400
   * `TARGET_TOO_LARGE`; a count other than `expectCount` → 409
   * `TARGET_CHANGED`.
   *
   * Everything that depends on the read's visibility — the `$search`
   * fallback, the native-search memo, the un-appliable-term refusal and the
   * delegated identity — is computed INSIDE the read child, where the
   * permission layer's per-request state is the read's.
   */
  private async _resolveMatching(spec: {
    label: string;
    body: TDbActionQueryTarget;
    cap: number;
    maxExclude: number;
    overlay: "action" | "read";
    /** Ask `queryTargetScope(label)` (query targets); `resolveQuery` does not. */
    scopeByAction?: boolean;
    /** Trusted server-side restriction, ANDed in. */
    scope?: FilterExpr;
    select: readonly string[];
    /** Fields the rows are ordered by. */
    sortBy: readonly string[];
    /** Paths the `select` gate judges (`resolveQuery`'s `opts.select`). */
    selectGate?: readonly string[];
    /** Identity fields of a `selectGate` read: never sealed. */
    identity?: readonly string[];
    /** Paths `sortBy` must be sortable on (an identity-less readable orders by `select`). */
    sortGate?: readonly string[];
    excludeShapes?: readonly (readonly string[])[];
    routeParams?: Record<string, string | string[]>;
    /** Identity fields to answer the visible subset of (a delegated target). */
    visibleOf?: readonly string[];
  }): Promise<{
    rows: Record<string, unknown>[];
    filter: FilterExpr | undefined;
    findMany: (q: unknown) => Promise<Record<string, unknown>[]>;
    exclude: Record<string, unknown>[];
    visibleOf: string[] | undefined;
    /** The effective cap: `spec.cap` lowered by `body.maxRows`. */
    cap: number;
    /** The sealed `spec.select` the rows were read with. */
    select: readonly string[];
  }> {
    const { label, body } = spec;
    const cap = Math.min(spec.cap, body.maxRows ?? Infinity);
    const parsed = this.parseUrlOr400(body.q.startsWith("?") ? body.q.slice(1) : body.q);
    const controls: Record<string, unknown> = {};
    for (const [k, v] of Object.entries((parsed.controls ?? {}) as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (k !== "$search" && k !== "$index") {
        throw targetInvalid(
          label,
          `A query target takes a filter, $search and $index only — "${k}" is not accepted`,
        );
      }
      if (k === "$search" && typeof v !== "string" && typeof v !== "number") {
        throw targetInvalid(label, "$search must be a search term");
      }
      controls[k] = k === "$search" ? `${v as string | number}` : v;
    }
    if (controls.$index !== undefined && typeof controls.$index !== "string") {
      throw targetInvalid(label, "$index must be an index name");
    }
    const exclude = body.exclude ?? [];
    const shapes = spec.excludeShapes ?? [];
    // The query (filter, controls, exclusions) as THIS request may run it:
    // `validateControls` (per-control authorization), the capability / index
    // gate and the identifications under `hasField`.
    const sealedSet = (): Set<string> =>
      new Set([
        ...this.fieldVisibility.sealedFor(this._model),
        ...this._leavesOf(this._model).filter((leaf) => !this.fieldVisibility.isVisible(leaf)),
      ]);
    const check = (): void => {
      const sealed = spec.selectGate?.length ? sealedSet() : undefined;
      const refusal = this.validateControls(controls, "query");
      if (refusal) throw controlsError(controls, refusal);
      const gateError = this.checkCapabilities({ filter: parsed.filter, controls });
      if (gateError) throw gateError;
      if (exclude.length > 0) {
        const source =
          shapes.length === 0
            ? this.idSource
            : {
                identifications: [
                  ...this.idSource.identifications,
                  ...shapes.map((fields) => ({ fields, source: "target" })),
                ],
                fieldDescriptors: this._model.fieldDescriptors,
              };
        try {
          validateMultiId(exclude, source, spec.maxExclude);
        } catch (error) {
          // A 400 even where no validation interceptor renders it (`resolveQuery`).
          throw validatorErrorToHttp(error) ?? error;
        }
      }
      for (const path of spec.selectGate ?? []) {
        // A host field (filled by `computeHost`, not a column) and a
        // navigation path (no column here) cannot be read.
        const { kind } = classifyQueryPath(this.capabilities, path);
        if (kind === "host" || kind === "nav") throw unknownFieldError(path);
        // Visibility first: a hidden write-only field is just unknown.
        const verdict = this.capabilities.check(path, "select", this.fieldVisibility.isVisible);
        if (verdict) throw verdictError(verdict);
        if (this._writeOnlySet.has(path)) {
          throw badRequest(path, `Field "${path}" is @db.writeOnly`, "FIELD_WRITE_ONLY", {
            params: { field: path, op: "select" },
          });
        }
        // An object parent stands for its columns: it needs one a caller may read.
        if (this._unsealedOf(path, sealed!, this._model).length === 0) {
          throw unknownFieldError(path);
        }
      }
      // Ordering fields the server picked (no identity): sortable like `$sort`.
      for (const path of spec.sortGate ?? []) {
        const verdict = this.capabilities.check(path, "sort", this.fieldVisibility.isVisible);
        if (verdict) throw targetInvalid(label, verdict.message);
      }
    };

    // The query is checked, and its read hooks run, as a READ of this
    // controller (see `queryTargetScope`) — after `prepareRequest({ endpoint:
    // "query", controls, filter })` with the target's own filter, so a
    // permission layer resolves the policy of its relational predicates as
    // on `/query`: the client predicates' `transformRelationFilter`,
    // `queryTargetScope` and, for a view resolving a delegated target, its
    // read overlay `transformFilter` — which the default `queryTargetScope`
    // (`transformFilter({})`) would only conjoin a second time.
    const ownScope =
      spec.scopeByAction === true &&
      (spec.overlay === "action" ||
        this.queryTargetScope !== AsDbReadableController.prototype.queryTargetScope);
    const [read, overlay] = await Promise.all([
      this._asRead(
        controls,
        parsed.filter as FilterExpr | undefined,
        async () => {
          check();
          const [clientFilter, readScope, strategy] = await Promise.all([
            this._relationOverlay(parsed),
            ownScope ? this.queryTargetScope(label) : undefined,
            this._resolveReadStrategy(controls),
          ]);
          const base =
            spec.overlay === "action"
              ? clientFilter
              : await this.transformFilter(clientFilter ?? ({} as FilterExpr));
          // The `$search` part, by THIS read's visibility. A term nothing can
          // apply would match every row — an act-on-rows surface refuses it.
          const searched = this.applySearchFallback(base, controls);
          const term = controls.$search as string | undefined;
          if (term && strategy.kind !== "search" && searched === base) {
            throw targetInvalid(label, "$search is not available here");
          }
          const visibleOf = spec.visibleOf?.filter((f) => this.fieldVisibility.isVisible(f));
          // `resolveQuery`'s select, sealed like `/query`'s `$select`: an object
          // parent expands to its readable leaves (identity fields stay).
          let select: readonly string[] = spec.select;
          if (spec.selectGate) {
            const sealed = sealedSet();
            for (const id of spec.identity ?? []) sealed.delete(id);
            select = this._sealSelect([...spec.select], sealed, this._model) as string[];
          }
          return { searched, readScope, strategy, visibleOf, select };
        },
        spec.routeParams,
      ),
      spec.overlay === "action" ? this.rowOverlay() : undefined,
    ]);
    const { strategy } = read;
    const filter = andFilters(
      read.searched,
      overlay,
      read.readScope,
      spec.scope,
      excludeFilter(exclude, this._model.primaryKeys),
    );
    const findMany = (q: unknown): Promise<Record<string, unknown>[]> =>
      (strategy.kind === "search"
        ? this.readable.search(strategy.term, q as DbReadQuery<any, any>, strategy.index)
        : this.readable.findMany(q as DbReadQuery<any, any>)) as Promise<Record<string, unknown>[]>;

    const rows = await findMany({
      filter,
      controls: {
        $select: [...read.select],
        $sort: Object.fromEntries(spec.sortBy.map((f) => [f, 1])),
        $limit: cap + 1,
      },
    });
    if (rows.length > cap) {
      throw new ActionTargetError(
        "TARGET_TOO_LARGE",
        label,
        `The query matches more than ${cap} rows`,
        { cap },
      );
    }
    if (body.expectCount !== undefined && body.expectCount !== rows.length) {
      throw new ActionTargetError(
        "TARGET_CHANGED",
        label,
        `The query now matches ${rows.length} rows (expected ${body.expectCount})`,
        { matched: rows.length },
      );
    }
    return { rows, filter, findMany, exclude, visibleOf: read.visibleOf, cap, select: read.select };
  }

  /**
   * Rows of THIS controller matching `q`, resolved as a READ of it for the
   * current event's caller — from your own command, e.g. to
   * act on "every issue matching this search". `q` is a `GET /query` string
   * (`$search` / `$index` and a filter only) or a query-target envelope
   * `{ q, exclude?, expectCount?, maxRows? }` (no `dryRun`).
   *
   * The read runs under this controller's full read policy
   * ({@link prepareRequest} with `endpoint: "query"`, {@link hasField},
   * {@link validateControls}, the capability / index gate and the
   * {@link transformFilter} overlay) with the current event's identity.
   * Route interceptors and guards of the `query` route do not run; read
   * authorization belongs in {@link prepareRequest}. {@link queryTargetScope}
   * is not called. Hooks see no route params of the caller (only a call from
   * the routed event's own controller instance keeps its params); pass route-derived
   * restrictions as `opts.scope`. Joins the caller's open transaction.
   *
   * Rows are ordered by identity (`preferredId`, else the primary key) and
   * carry the identity fields plus `opts.select` (gated like `/query`
   * `$select`; `transformProjection` is not applied — hide fields with
   * {@link hasField}; host fields and navigation paths are refused). An
   * identity-less readable is ordered by `select` (each path sortable, else
   * `TARGET_INVALID`). More than `opts.cap` (default 1000) rows → 400
   * `TARGET_TOO_LARGE`; a count other than `expectCount` → 409
   * `TARGET_CHANGED`; a `$search` that can't be applied → 400
   * `TARGET_INVALID`. Must be awaited inside a running event handler.
   */
  async resolveQuery<K extends string = never>(
    q: TDbResolveQueryInput,
    opts: TDbResolveQueryOpts<K> = {},
  ): Promise<Array<Pick<DataType, K & keyof DataType> & Record<string, unknown>>> {
    let caller: ReturnType<typeof current>;
    try {
      caller = current();
    } catch {
      throw new Error("[moost-db] resolveQuery must be awaited inside an event handler");
    }
    const cap = opts.cap ?? DEFAULT_MAX_ACTION_IDS;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new Error("[moost-db] resolveQuery: `cap` must be a positive integer");
    }
    const select = opts.select ?? [];
    if (!Array.isArray(select) || select.some((p) => typeof p !== "string")) {
      throw new Error("[moost-db] resolveQuery: `select` must be an array of field paths");
    }
    const ids = this._model.preferredId?.length ? this._model.preferredId : this._model.primaryKeys;
    const order = ids.length > 0 ? ids : select;
    if (order.length === 0) {
      throw new Error(
        "[moost-db] resolveQuery: this readable has no identity — pass `select` (rows are ordered by it)",
      );
    }
    const label = readCurrentActionMeta(caller)?.name ?? "";
    const body = parseQueryTargetBody(label, typeof q === "string" ? { q } : q);
    if (body.dryRun !== undefined) {
      throw targetInvalid(label, "resolveQuery takes no `dryRun` — read `query.dryRun` yourself");
    }
    // Both the current controller and the one the params' own event was
    // routed to must be this instance: a forked child (e.g. a
    // `@DbActionsFrom` source hook) reads the view route's params through.
    const sameRoute =
      (controllerOf(caller) as unknown) === this && routedController(caller) === this;
    const fields = [...new Set([...ids, ...select])];
    const { rows, select: sealedSelect } = await this._resolveMatching({
      label,
      body,
      cap,
      maxExclude: DEFAULT_MAX_ACTION_IDS,
      overlay: "read",
      scope: opts.scope,
      select: fields,
      sortBy: order,
      selectGate: select,
      identity: ids,
      sortGate: ids.length > 0 ? undefined : order,
      routeParams: sameRoute ? undefined : {},
    });
    const paths = splitPaths(sealedSelect);
    return rows.map((row) => projectRow(row, paths)) as never;
  }

  /**
   * Runs `fn` as a READ of this controller: in a child of
   * the current event whose controller context is this controller's `query`
   * handler, after `prepareRequest({ endpoint: "query", controls, filter })` — the
   * request-scoped state a permission layer builds there (read grant, field
   * visibility) is the read's and stays in the child. `routeParams`
   * replaces the route params the child's hooks read.
   */
  private _asRead<R>(
    controls: Record<string, unknown>,
    filter: FilterExpr | undefined,
    fn: () => R | Promise<R>,
    routeParams?: Record<string, string | string[]>,
  ): Promise<R> {
    return runAsController(this, "query", async () => {
      // An own slot of the child: shadows the caller's route params for the hooks.
      if (routeParams) current().set(routeParamsKey, routeParams);
      await this[BIND_ROWS]();
      if (typeof this.prepareRequest === "function") {
        await this.prepareRequest(readRequestContext("query", controls, filter));
      }
      return fn();
    });
  }

  /**
   * `@db.column.searchable` fields, minus anything the adapter can't filter
   * (JSON storage, encrypted, a `filterOps(fd)` list without the operators
   * the field's arm uses — `$regex`, or `$gte` / `$lte` for a `'prefix'`
   * field), `@db.writeOnly` fields and navigation descendants — physical
   * capability only (manual-mode policy does not apply to `$search`). A
   * `'prefix'` field carries its value bounds.
   */
  private _collectSearchFallbackFields(): TSearchFallbackField[] {
    const out: TSearchFallbackField[] = [];
    for (const fd of this._model.fieldDescriptors) {
      if (fd.ignored) continue;
      if (!fd.type?.metadata?.has?.("db.column.searchable")) continue;
      // A float / decimal / timestamp is not searchable (the runtime metadata build refuses it).
      if (typeof searchMemberKind(fd.type) === "object") continue;
      if (!this.capabilities.isPhysicallyFilterable(fd.path)) continue;
      // (the field's flat entry: a `T | null` column's `fd.type` is `T`'s type without `T`'s
      // own bounds — a sized integer's)
      const prefix = searchPrefixBounds(this._model.flatMap?.get(fd.path) ?? fd.type);
      // A list without the arm's operators would refuse every `$search`.
      const ops = prefix ? ["$gte", "$lte"] : ["$regex"];
      if (unlistedFilterOp(this._model.filterOps?.(fd), ops) !== undefined) continue;
      out.push({ path: fd.path, prefix });
    }
    return out;
  }

  /**
   * `select` without the `sealed` paths (see {@link _sealControls}), each as
   * the column that stores it ({@link _storedSeals}); an exclusion of them is
   * forced when there is no projection. When every requested path was sealed
   * only the row's identity is read ({@link _idsOnly}). An inclusion naming a
   * PARENT of a sealed path (`secret` over a write-only `secret.hash`) is
   * replaced by the parent's unsealed columns, so a sealed descendant never
   * rides along with it.
   */
  private _sealSelect(
    select: UniqueryControls["$select"] | undefined,
    writeOnly: ReadonlySet<string>,
    readable: AtscriptDbReadable<any>,
    prefix = "",
  ): UniqueryControls["$select"] | undefined {
    // Refused here as well: a projection hook may return one. Its first flag would
    // make an inclusion of it, and stripping the sealed ones leaves only exclusions.
    if (isMixedMap(select)) throw mixedSelect();
    if (writeOnly.size === 0) return select;
    const exclusion = (): UniqueryControls["$select"] => {
      // One object per sealed set the controller keeps (the bound readable's,
      // a `$with` target's): a read without `$select` repeats it every request.
      const shared =
        writeOnly === this._writeOnlySet || writeOnly === this._targetWriteOnly.get(readable);
      let out = shared ? this._exclusionBySealed.get(writeOnly) : undefined;
      if (out === undefined) {
        const built: Record<string, 0> = {};
        for (const f of this._storedSeals(readable, writeOnly)) built[f] = 0;
        out = built as UniqueryControls["$select"];
        if (shared) {
          freezeShared(out as object);
          this._exclusionBySealed.set(writeOnly, out);
          this._forcedExclusions.add(out as object);
        }
      }
      return out;
    };
    if (select === undefined) return exclusion();
    const expand = (path: string): readonly string[] => this._unsealedOf(path, writeOnly, readable);
    if (Array.isArray(select)) {
      const kept: unknown[] = [];
      for (const item of select as unknown[]) {
        if (typeof item === "string") kept.push(...expand(item));
        else if (!writeOnly.has((item as { $field?: string }).$field ?? "")) kept.push(item);
      }
      return kept.length > 0
        ? (kept as UniqueryControls["$select"])
        : this._idsOnly(readable, prefix, writeOnly);
    }
    const entries = Object.entries(select as Record<string, 0 | 1>);
    if (entries.length > 0 && (entries[0][1] === 1 || (entries[0][1] as unknown) === true)) {
      const out: Record<string, 0 | 1> = {};
      for (const [k, v] of entries) for (const path of expand(k)) out[path] = v;
      if (Object.keys(out).length > 0) return out as UniqueryControls["$select"];
      return this._idsOnly(readable, prefix, writeOnly);
    }
    const out: Record<string, 0 | 1> = { ...(select as Record<string, 0 | 1>) };
    for (const f of this._storedSeals(readable, writeOnly)) out[f] = 0;
    return out as UniqueryControls["$select"];
  }

  /**
   * An inclusion `select` of a `$with` entry with the `joinKeys` it does not
   * name flagged `0` when the caller may not see them: the core reads them for
   * the join, and would leave them on the rows.
   */
  private _withoutHiddenJoinKeys(
    select: UniqueryControls["$select"] | undefined,
    joinKeys: readonly string[],
    isVisible: (key: string) => boolean,
  ): UniqueryControls["$select"] | undefined {
    const shape = selectShape(select);
    const names =
      shape.kind === "list"
        ? (shape.items as string[])
        : shape.kind === "map"
          ? shape.included
          : [];
    if (names.length === 0) return select;
    const named = new Set(names);
    const hidden = joinKeys.filter(
      (key) => selfOrAncestor(key, named) === undefined && !isVisible(key),
    );
    if (hidden.length === 0) return select;
    return Object.fromEntries([
      ...names.map((name) => [name, 1] as const),
      ...hidden.map((key) => [key, 0] as const),
    ]) as UniqueryControls["$select"];
  }

  /**
   * The `$select` of an inclusion that lost every path to the seal: the
   * readable's identity fields (of a `$with` target, at `prefix`: the visible,
   * unsealed ones), or a 400 without any. Never more than was
   * asked for: an empty inclusion reads every column, and an exclusion of the
   * sealed ones the columns a `transformProjection` overlay had left out.
   */
  private _idsOnly(
    readable: AtscriptDbReadable<any>,
    prefix: string,
    sealed: ReadonlySet<string>,
  ): UniqueryControls["$select"] {
    const ids = prefix
      ? readable.primaryKeys.filter(
          (id) => selfOrAncestor(id, sealed) === undefined && this._visibleAt(readable, prefix, id),
        )
      : [...this._preferredIdSet];
    if (ids.length === 0) throw invalidQuery("$select", "it names no readable field");
    return ids as UniqueryControls["$select"];
  }

  /** What an inclusion of `path` reads: itself, or — it holds a sealed path — its unsealed columns; nothing when sealed. */
  private _unsealedOf(
    path: string,
    sealed: ReadonlySet<string>,
    readable: AtscriptDbReadable<any>,
  ): readonly string[] {
    if (selfOrAncestor(path, sealed) !== undefined) return [];
    const stored = this._storedSeals(readable, sealed);
    if (stored.has(path)) return [];
    const prefix = `${path}.`;
    for (const seal of stored) {
      if (!seal.startsWith(prefix)) continue;
      return this._columnsBelow(readable, path).filter(
        (column) => selfOrAncestor(column, stored) === undefined,
      );
    }
    return [path];
  }

  /**
   * The `sealed` paths of `readable` as a read leaves them out: an array — and
   * on a relational adapter a JSON column — is one value, so a sealed field
   * inside it seals the whole of it.
   */
  private _storedSeals(
    readable: AtscriptDbReadable<any>,
    sealed: ReadonlySet<string>,
  ): ReadonlySet<string> {
    let stored = this._sealedColumns.get(sealed);
    if (!stored) {
      const columns = this._columnsOf(readable);
      stored = new Set([...sealed].map((path) => selfOrAncestor(path, columns) ?? path));
      this._sealedColumns.set(sealed, stored);
    }
    return stored;
  }

  /** The columns (see {@link _columnsOf}) strictly below `path`. */
  private _columnsBelow(readable: AtscriptDbReadable<any>, path: string): string[] {
    const prefix = `${path}.`;
    return [...this._columnsOf(readable)].filter((column) => column.startsWith(prefix));
  }

  /**
   * The own fields of `readable` a read takes one by one, once per readable:
   * its columns, or on a document adapter the leaves outside arrays (an array
   * counts as one, an encrypted object too).
   */
  private _columnsOf(readable: AtscriptDbReadable<any>): ReadonlySet<string> {
    let columns = this._targetColumns.get(readable);
    if (!columns) {
      const nav = FieldCapabilityIndex.navPathsOf(readable);
      const whole = new Set<string>();
      const parents = new Set<string>();
      const paths: string[] = [];
      for (const { path, ignored, designType, encrypted } of readable.fieldDescriptors) {
        if (ignored || selfOrAncestor(path, nav) !== undefined) continue;
        if (selfOrAncestor(path, whole) !== undefined) continue;
        if (designType === "array" || encrypted) whole.add(path);
        paths.push(path);
        for (let at = path.indexOf("."); at >= 0; at = path.indexOf(".", at + 1)) {
          parents.add(path.slice(0, at));
        }
      }
      columns = new Set(paths.filter((path) => !parents.has(path)));
      this._targetColumns.set(readable, columns);
    }
    return columns;
  }

  /** The own leaves (see {@link _leavesOf}) strictly below `path` — empty for a leaf. */
  private _leavesBelow(readable: AtscriptDbReadable<any>, path: string): string[] {
    const prefix = `${path}.`;
    return this._leavesOf(readable).filter((leaf) => leaf.startsWith(prefix));
  }

  /** {@link TRowShape.bareParent} of the bound readable. */
  private _bareParent(path: string): "absent" | "null" | "empty" | undefined {
    const { readable } = this;
    if (readable.dbAdapter.supportsNestedObjects()) return "absent";
    // A column of its own (JSON) is returned as stored; a flattened object
    // whose columns are all NULL is not told from a NULL one.
    const stored = readable.fieldDescriptors.some(
      (fd) => fd.path === path || path.startsWith(`${fd.path}.`),
    );
    if (stored) return undefined;
    return readable.flatMap?.get(path)?.optional ? "null" : "empty";
  }

  /** Own leaf field paths (no navigation, no ignored field) of `readable`, once per readable. */
  private _leavesOf(readable: AtscriptDbReadable<any>): readonly string[] {
    let leaves = this._targetLeaves.get(readable);
    if (!leaves) {
      const paths = [...(readable.flatMap?.keys() ?? [])].filter((path) => path !== "");
      const parents = new Set<string>();
      for (const path of paths) {
        for (let at = path.indexOf("."); at >= 0; at = path.indexOf(".", at + 1)) {
          parents.add(path.slice(0, at));
        }
      }
      const nav: ReadonlySet<string> = readable.navFields ?? new Set();
      const ignored = new Set<string>();
      for (const fd of readable.fieldDescriptors) if (fd.ignored) ignored.add(fd.path);
      leaves = paths.filter(
        (path) =>
          !parents.has(path) && !nav.has(path) && selfOrAncestor(path, ignored) === undefined,
      );
      this._targetLeaves.set(readable, leaves);
    }
    return leaves;
  }

  /**
   * Merges the `$search` fallback into the filter: one arm per
   * `@db.column.searchable` field OR'd, `$and`-combined with the existing
   * filter. Applies only when native search does not serve
   * the request (no native search, or its default index
   * reads a field {@link hasField} hides) and the request isn't a vector
   * search (`$vector` consumes the term). Lenient on list endpoints: a term
   * no field can apply (none declared or visible) is ignored. Resolvers
   * (query targets, `resolveQuery`) refuse it — a subclass override that
   * applies the term must return a new filter object.
   *
   * - A string field matches when the term is a case-insensitive literal
   *   substring of its text (`$regex`, escaped).
   * - An INTEGER field (`number.int` and its sizes, `@expect.int`,
   *   `@db.default.increment`) matches when the term is a substring of the
   *   number's decimal text — `2946` finds `29461277`.
   * - A `'prefix'` integer field (`@db.column.searchable 'prefix'`) matches
   *   when its decimal text starts with the digits-only term: its ranges
   *   (`searchTermIntegerRanges`, cut to the field's bounds) as
   *   `{ f: { $gte, $lte } }` arms. A term that gives it no range adds no arm;
   *   when no field adds one, the fragment is `{ $or: [] }` — it matches
   *   nothing, never every row.
   *
   * To search numeric IDs declare `@db.column.searchable` (fallback) or
   * `@db.index.fulltext` (native) on the integer field — override this hook
   * only for search rules the annotations cannot express.
   */
  protected applySearchFallback(
    filter: FilterExpr | undefined,
    controls: Record<string, unknown>,
  ): FilterExpr | undefined {
    const term = controls.$search as string | undefined;
    if (!term || controls.$vector !== undefined) return filter;
    if (this._nativeSearch(controls)) return filter;
    // Only fields visible to this request — a hidden field would turn the
    // term into a substring oracle over its values.
    const fields = this._searchFallbackFields.filter((f) => this.fieldVisibility.isVisible(f.path));
    if (fields.length === 0) return filter;
    // An integer field matches when the term is a substring of its decimal
    // text (`$regex` on an integer column).
    const rx = `/${term.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`)}/i`;
    const arms: FilterExpr[] = [];
    for (const { path, prefix } of fields) {
      if (!prefix) {
        arms.push({ [path]: { $regex: rx } } as FilterExpr);
        continue;
      }
      for (const { min, max } of searchTermIntegerRanges(term, prefix)) {
        arms.push({ [path]: { $gte: min, $lte: max } } as FilterExpr);
      }
    }
    // No arm (a non-digit term over `'prefix'` fields only): `$or: []` matches nothing.
    const fragment = { $or: arms } as FilterExpr;
    const base = nonEmptyFilter(filter);
    return base ? ({ $and: [base, fragment] } as FilterExpr) : fragment;
  }

  /**
   * The controls a grouped query hands to the adapter. `$search` has two
   * implementations and exactly one layer may consume it:
   *
   * - **native text search** — the adapter applies the term before grouping, so
   *   `$search` / `$index` ride through untouched.
   * - **no native search** — the term is this layer's to deal with, so the
   *   controls are dropped before dispatch; leaving them would make the core
   *   reject a query it has no way to run.
   *
   * Note the second case is deliberately broader than `applySearchFallback`:
   * that method only rewrites the term when `@db.column.searchable` fields
   * exist, whereas this drops the controls whenever the source is not natively
   * searchable. On a table with neither, the term is ignored — which is exactly
   * what the LEAF path already does for the same table (`_resolveReadStrategy`
   * falls through to `plain`). Rejecting here instead would make a grouped
   * query 400 where the leaf list happily returns rows: a new divergence, in
   * the same shape as the one this whole path exists to remove.
   */
  private _aggregateControls(input: Record<string, unknown>): Record<string, unknown> {
    let controls = input;
    if (input.$actions !== undefined) {
      // grouped rows carry no row actions (see `validateControls`)
      const { $actions: _actions, ...rest } = input;
      controls = rest;
    }
    if (controls.$search === undefined || this._nativeSearch(controls)) {
      return controls;
    }
    const rest = { ...controls };
    delete rest.$search;
    delete rest.$index;
    return rest;
  }

  /**
   * `$count` of a native text / vector search: the adapter's own count, so it
   * agrees with `/query` and `/pages`. A text search counts every match (the
   * single returned row is discarded); a vector search counts the nearest
   * neighbours up to `$limit` (default 1000), as `/query` returns them.
   */
  private async _countSearched(
    strategy:
      | { kind: "vector"; vector: number[]; vectorField: string }
      | { kind: "search"; term: string; index?: string },
    filter: FilterExpr | undefined,
    controls: Record<string, unknown>,
    sealedControls: TSealedControls,
  ): Promise<number> {
    if (strategy.kind === "vector" && controls.$limit === 0) return 0;
    // A count query carries no `$count` of its own (that would turn the read into an aggregate).
    const { $count: _count, ...sealed } = sealedControls;
    if (strategy.kind === "search") {
      const q = {
        filter,
        controls: this._searchReadControls(controls, sealed, sealed.$select, {
          $skip: undefined,
          $limit: 1,
        }),
      } as DbReadQuery<any, any>;
      const { count } = await this.readable.searchWithCount(strategy.term, q, strategy.index);
      return count;
    }
    const q = {
      filter,
      controls: this._searchReadControls(controls, sealed, sealed.$select, {
        $skip: undefined,
        $limit: (controls.$limit as number | undefined) ?? 1000,
      }),
    } as DbReadQuery<any, any>;
    const { count } = await (strategy.vectorField
      ? this.readable.vectorSearchWithCount(strategy.vectorField, strategy.vector, q)
      : this.readable.vectorSearchWithCount(strategy.vector, q));
    return count;
  }

  /**
   * The controls a native search / vector read is run with: the request's
   * sealed controls (so every search control — `$fuzzy`, … — reaches the
   * adapter) plus the select, the threshold and the caller's paging. ONE
   * builder for `/query`, `/pages` and the native `$count`, so they can't
   * disagree about what a search matches.
   */
  private _searchReadControls(
    controls: Record<string, unknown>,
    sealed: TSealedControls,
    select: unknown,
    paging: { $skip?: number; $limit: number },
  ): Record<string, unknown> {
    // `0` is a threshold of its own (no cap), not "use the schema threshold".
    const raw = controls.$threshold;
    const threshold = raw === undefined || raw === "" ? undefined : Number(raw);
    return { ...sealed, $select: select, ...paging, $threshold: threshold };
  }

  private async _resolveReadStrategy(
    controls: Record<string, unknown>,
  ): Promise<
    | { kind: "vector"; vector: number[]; vectorField: string }
    | { kind: "search"; term: string; index?: string }
    | { kind: "plain" }
  > {
    const searchTerm = controls.$search as string | undefined;
    const indexName = controls.$index as string | undefined;
    const vectorField = controls.$vector as string | undefined;
    if (vectorField !== undefined && searchTerm) {
      const vector = await this.computeEmbedding(searchTerm, vectorField || undefined);
      return { kind: "vector", vector, vectorField };
    }
    if (searchTerm && this._nativeSearch(controls)) {
      return { kind: "search", term: searchTerm, index: indexName };
    }
    return { kind: "plain" };
  }

  /**
   * Fills the bound view's `@db.compute.host` fields — the
   * view fields the `.as` model declares and the host serving it computes.
   * REQUIRED when the bound view declares any: a controller without it fails
   * to construct, naming the fields. Runs once per response on `/query`,
   * `/pages`, `/geo`, `/one` and the insert read-back, after `$actions`
   * augmentation and before {@link decorateRows}, with the final top-level
   * rows — only when the response serves a host field. Mutate the rows in
   * place; may be async.
   *
   * `ctx.fields` is the served set: the host fields the client asked for (all
   * of them without a `$select`; an exclusion `$select`: all but the
   * excluded ones) while the field and every input are visible
   * ({@link hasField}) and kept by {@link transformProjection}. Fill only
   * those; any other host field is removed from the rows afterwards. Each
   * field's inputs are read for the hook and stripped again unless the client
   * selected them. A host field is never filtered, sorted, grouped or
   * aggregated (400 `FIELD_HOST_COMPUTED`). Not called for `$count`,
   * `$groupBy` aggregates, nested `$with` rows or a `/one` 404.
   *
   * ```ts
   * protected async computeHost(rows: Partial<TicketRow>[], ctx: TDbComputeHostContext<TicketRow>) {
   *   if (!ctx.fields.has("unread")) return
   *   const unread = await countUnread(rows.map((r) => r.id!)) // `id` is the declared input
   *   for (const row of rows) row.unread = unread.get(row.id!) ?? 0
   * }
   * ```
   */
  protected computeHost?(
    rows: Partial<THostRowOf<DataType>>[],
    ctx: TDbComputeHostContext<THostRowOf<DataType>>,
  ): void | Promise<void>;

  /**
   * Post-read row decoration hook for ad-hoc `$`-prefixed keys. Not
   * implemented by default — defining it in a subclass switches it on. Runs
   * once per response on `/query`, `/pages`, `/geo` and `/one` (`/one/:id`
   * and the composite form), after `$actions` augmentation and
   * {@link computeHost}, with the final top-level rows. Mutate the rows in
   * place; the return value is ignored. May be async.
   *
   * Not called for `$count`, `$groupBy` aggregates, nested `$with` rows
   * (reach them through the parent row), a `/one` 404, or value-help
   * controllers.
   *
   * Name the keys with a `$` prefix, so they can never collide with a field;
   * they are always kept and a client cannot select them. A value a client
   * should select is a `@db.compute.host` field of a view, filled by
   * {@link computeHost}. Do not overwrite or reuse the built-in row keys
   * `$actions`, `$disabledReasons`, `$distance` and `$score`. Columns the
   * hook needs but the client did not select must be added in
   * {@link transformProjection} — they are then part of the response.
   *
   * ```ts
   * protected async decorateRows(rows: Record<string, unknown>[], ctx: TDbDecorateContext) {
   *   const unread = await countUnread(rows.map((r) => r.id))
   *   for (const row of rows) row.$unread = unread.get(row.id) ?? 0
   * }
   * ```
   */
  protected decorateRows?(
    rows: Record<string, unknown>[],
    ctx: TDbDecorateContext,
  ): void | Promise<void>;

  /**
   * Finishes a read's top-level rows in place: `$actions` augmentation (when
   * the request asked for it — `prep`; minus actions whose
   * {@link actionRowScope} a row misses), then {@link computeHost} (when the
   * read serves a host field) and {@link decorateRows} (when a subclass
   * implements it), then the host strip. `undefined`, with no promise or
   * microtask, when every step is synchronous.
   */
  private _finishRows(
    rows: Record<string, unknown>[],
    prep: TAugmentationPrep | null,
    ctx: TDbDecorateContext,
    projected: TProjectedRead,
  ): void | Promise<void> {
    const overlay = prep?.scopeOverlay;
    if (!prep || (!overlay && prep.delegations.length === 0)) {
      return this._augmentAndDecorate(rows, prep, ctx, projected);
    }
    return (async () => {
      const names = prep.envelopes.map((e) => e.info.name);
      const [masks, delegated] = await Promise.all([
        overlay ? this._scopeMasks(rows, names, "rows", overlay) : undefined,
        Promise.all(prep.delegations.map((d) => this._delegatedRowVerdicts(rows, d))),
      ]);
      await this._augmentAndDecorate(rows, prep, ctx, projected, masks, delegated);
    })();
  }

  /**
   * `$actions` augmentation (when `prep`) — own actions, then the delegated
   * ones (`delegated`: per delegation, per row) — then {@link computeHost},
   * {@link decorateRows} and the host strip (see {@link _finishRows}).
   */
  private _augmentAndDecorate(
    rows: Record<string, unknown>[],
    prep: TAugmentationPrep | null,
    ctx: TDbDecorateContext,
    { host, emptied }: TProjectedRead,
    outOfScope?: ReadonlyMap<string, readonly boolean[]>,
    delegated?: ReadonlyArray<ReadonlyArray<TDbAvailableActions | undefined>>,
  ): void | Promise<void> {
    if (prep) {
      augmentRowsWithActions({
        envelopes: prep.envelopes,
        rows,
        resolvedProjection: prep.resolvedProjection,
        gateFields: (e) => prep.fieldsOf.get(e)!,
        outOfScope,
        shape: this._rowShape,
      });
      if (prep.delegations.length > 0) mergeDelegatedActions(rows, delegated ?? []);
    }
    if (emptied) stripRows(rows, emptied);
    let pending =
      host && host.served.size > 0
        ? this.computeHost!(rows as never, { ...ctx, fields: host.served } as never)
        : undefined;
    if (this._decorates) pending = afterPending(pending, () => this.decorateRows!(rows, ctx));
    if (host && (host.dropKeys.length > 0 || host.dropPaths.length > 0)) {
      pending = afterPending(pending, () => stripRows(rows, host));
    }
    return pending;
  }

  // ── @DbActionsFrom ─────────────────────────────────────

  /** The class's `@DbActionsFrom` delegations, validated on first use (per app). */
  private async _delegations(): Promise<readonly TDelegation[]> {
    if (!this._hasDelegations) return [];
    return discoverDelegations({
      ctor: this.constructor as Function,
      readable: this._model,
      app: await this.currentApp(),
      logger: this.logger,
      instantiate: (ctor) => useControllerContext().instantiate(ctor as never),
    });
  }

  /**
   * The delegations this request may use: every id path visible
   * ({@link hasField}) and kept by {@link transformProjection} — a
   * delegation whose ids the request can't read is dropped.
   */
  private async _activeDelegations(): Promise<readonly TDelegation[]> {
    if (!this._hasDelegations) return [];
    const all = await this._delegations();
    const visible = all.filter((d) => d.paths.every((p) => this.fieldVisibility.isVisible(p)));
    if (visible.length === 0 || !this._hasProjectionHook) return visible;
    const paths = [...new Set(visible.flatMap((d) => d.paths))];
    const kept = this._resolveProjectionForAugmenter(await this.transformProjection(paths));
    if (kept === null) return visible;
    const keptSet = new Set(kept);
    return visible.filter((d) => d.paths.every((p) => keptSet.has(p)));
  }

  /**
   * Runs `fn` on the delegation's source controller (this event's instance)
   * evaluated as itself ({@link runAsController}); a 401 / 403 from its
   * `prepareRequest` (the caller holds no grant there) yields `refused`.
   */
  private async _onSource<R>(
    d: TDelegation,
    fn: (source: TDelegateSource) => Promise<R>,
    refused: R,
  ): Promise<R> {
    const source = (await useControllerContext().instantiate(d.source as never)) as TDelegateSource;
    try {
      return await runAsController(source, "availableActionsById", async () => {
        await (source as TRowBinder)[BIND_ROWS]?.(true);
        return fn(source);
      });
    } catch (error) {
      if (!isAuthRefusal(error)) throw error;
      this.logger.debug?.(`delegated actions of ${d.source.name} refused for this caller`);
      return refused;
    }
  }

  /** Per row, the source's verdict for the row it maps to (`undefined`: no source id). */
  private async _delegatedRowVerdicts(
    rows: readonly Record<string, unknown>[],
    d: TDelegation,
  ): Promise<Array<TDbAvailableActions | undefined>> {
    const { ids, index } = mapToSourceIds(rows, d.idMap);
    if (ids.length === 0) return rows.map(() => undefined);
    const verdicts = await this._onSource(
      d,
      (source) => source[ACTION_VERDICTS](ids, d.names),
      [] as Array<TDbAvailableActions | undefined>,
    );
    return index.map((i) => (i < 0 ? undefined : verdicts[i]));
  }

  /** The `/meta.actions` entries of the delegations the caller may run (per its source). */
  private async _delegatedInfos(): Promise<TDbActionInfo[]> {
    const delegations = await this._activeDelegations();
    const lists = await Promise.all(
      delegations.map(async (d) => {
        const allowed = new Set(
          await this._onSource(d, (source) => source[ALLOWED_ACTIONS](d.names), []),
        );
        return d.infos.filter((info) => allowed.has(info.name));
      }),
    );
    return lists.flat();
  }

  /**
   * The cached `/meta` envelope through {@link applyMetaOverlay}, plus the
   * `@DbActionsFrom` actions the caller may run as their
   * source decides (`allowedActions` of the source, evaluated as itself), the
   * search surface narrowed to the indexes the request may use (the index
   * gate's rule) and, under an overridden {@link hasField}, the host fields
   * the request cannot be served dropped from `fields` and `type`.
   * Delegated entries never pass this controller's own
   * `applyMetaOverlay`.
   */
  protected override resolveMeta(): TMetaResponse | Promise<TMetaResponse> {
    const own = super.resolveMeta();
    if (!this._hasDelegations && !this._sealsActive && !this.rowOwner) return own;
    return (async () => {
      const [overlaid, delegated] = await Promise.all([
        Promise.resolve(own).then((meta) => this._withOwnerFilled(meta)),
        this._hasDelegations ? this._delegatedInfos() : [],
      ]);
      const visible = this._applyIndexVisibility(this._pruneHiddenHostFields(overlaid));
      if (delegated.length === 0) return visible;
      // The delegated infos are discovered once per app: their identities key the variant.
      return metaVariant(
        this._metaVariants,
        visible,
        `d:${delegated.map((info) => identityId(info)).join(",")}`,
        () => ({ ...visible, actions: [...visible.actions, ...delegated] }),
      );
    })();
  }

  /**
   * `meta` with the owner fields marked read-only, for a request that works
   * on the rows of one owner: the server fills them in, a form need not ask.
   */
  private _withOwnerFilled(meta: TMetaResponse): TMetaResponse {
    const paths = this._model.ownership?.fields?.map(({ path }) => path);
    if (!paths || !this.readable.owner) return meta;
    return metaVariant(this._metaVariants, meta, "owner", () => {
      const fields = { ...meta.fields };
      for (const path of paths) {
        if (fields[path]) fields[path] = { ...fields[path], readOnly: true };
      }
      return { ...meta, fields };
    });
  }

  /**
   * `meta` without the host fields the request cannot be served (the field
   * or an input hidden by {@link hasField}): out of `fields`, and out of
   * `type` — the `db.compute.host` input list it serves would name a hidden
   * field. After `applyMetaOverlay`; memoized per visibility.
   */
  private _pruneHiddenHostFields(meta: TMetaResponse): TMetaResponse {
    if (this._hostFields.size === 0 || !this._hasFieldOverridden) return meta;
    const keys = [...this._hostFields.keys()];
    const visible = keys.map((key) => this.fieldVisibility.isVisible(key));
    if (!visible.includes(false)) return meta;
    return metaVariant(this._metaVariants, meta, `h:${bits(visible)}`, () => {
      const hidden = keys.filter((_, i) => !visible[i]);
      const fields = { ...meta.fields };
      const def = meta.type.type as { props?: Record<string, unknown> };
      const props = { ...def.props };
      for (const key of hidden) {
        delete fields[key];
        delete props[key];
      }
      return { ...meta, fields, type: { ...meta.type, type: { ...def, props } as never } };
    });
  }

  /**
   * The delegated part of `GET /meta/actions…` for the source ids `sourceIdOf`
   * derives from the request (`undefined`: not derivable by key renaming —
   * the delegation is left out).
   */
  private async _delegatedAvailable(
    own: TDbAvailableActions,
    sourceIdOf: (d: TDelegation) => Record<string, unknown> | undefined,
  ): Promise<TDbAvailableActions> {
    const delegations = await this._activeDelegations();
    const parts = await Promise.all(
      delegations.map(async (d) => {
        const id = sourceIdOf(d);
        if (id === undefined) return undefined;
        return this._onSource(d, (source) => source[AVAILABLE_ACTIONS](id, d.names), undefined);
      }),
    );
    let out = own;
    for (const part of parts) {
      if (!part || part.actions.length + Object.keys(part.disabledReasons ?? {}).length === 0) {
        continue;
      }
      const reasons = { ...out.disabledReasons, ...part.disabledReasons };
      out = { actions: [...out.actions, ...part.actions] };
      if (Object.keys(reasons).length > 0) out.disabledReasons = reasons;
    }
    return out;
  }

  /**
   * @internal Source side of a delegation: the `$actions` verdicts of `names`
   * for `ids` (aligned; `undefined` = not found under the row overlay), as
   * this controller's own `$actions` / `GET /meta/actions` compute them —
   * its `prepareRequest("availableActions")`, `allowedActions`, row overlay,
   * `actionRowScope` (`purpose: "rows"`) and `disabled`.
   */
  async [ACTION_VERDICTS](
    ids: Record<string, unknown>[],
    names: readonly string[],
  ): Promise<Array<TDbAvailableActions | undefined>> {
    await this.parseRequest("availableActions");
    const [envelopes, overlay] = await Promise.all([
      this._envelopesNamed(names),
      this.rowOverlay(),
    ]);
    if (envelopes.length === 0) return ids.map(() => ({ actions: [] }));
    const visible = await this._actionFields(envelopes);
    const fieldsOf = envelopes.map((e) => this._listedFields(e, visible));
    const select = new Set<string>(this._model.preferredId);
    for (const fields of fieldsOf) for (const f of fields) select.add(f);
    const source = this.readable as unknown as TRowsByIdSource;
    const rows = await findRowsByIds(source, ids, overlay, select);
    const masks = await this._scopeMasks(
      rows,
      envelopes.map((e) => e.info.name),
      "rows",
      overlay,
    );
    return this._verdicts(envelopes, rows, masks, fieldsOf);
  }

  /** @internal Source side of a delegation: `GET /meta/actions` for one id, `names` only. */
  async [AVAILABLE_ACTIONS](
    id: Record<string, unknown>,
    names: readonly string[],
  ): Promise<TDbAvailableActions> {
    await this.parseRequest("availableActions");
    // The source decides: its own `resolveRowIds` (`"available"`) maps the id.
    return (await this._availableResolved(id, names)).own;
  }

  /** @internal Source side of a delegation: the `names` the caller may run (`allowedActions`). */
  async [ALLOWED_ACTIONS](names: readonly string[]): Promise<readonly string[]> {
    await this.parseRequest("availableActions");
    const envelopes = await this._envelopesNamed(names);
    return envelopes.map((e) => e.info.name);
  }

  /** {@link _resolveAugmentEnvelopes} restricted to `names`. */
  private async _envelopesNamed(names: readonly string[]): Promise<TDbActionEnvelope[]> {
    const wanted = new Set(names);
    const all = await this._resolveAugmentEnvelopes();
    return (all ?? []).filter((e) => wanted.has(e.info.name));
  }

  /**
   * Shared `query` / `pages` / `geo` pipeline: prepare actions augmentation + read
   * strategy in parallel, pre-widen $select for `requiredFields`, run
   * `exec`, and augment `result.data` with `$actions` when the request set
   * `$actions=true`, then run {@link decorateRows}. Caller dispatches the
   * strategy to its read-method family (count vs no-count).
   */
  private async _runReadWithActions<R extends { data: unknown[] }>(
    endpoint: Exclude<TDbDecorateEndpoint, "one">,
    queryObj: DbReadQuery<any, any>,
    controls: Record<string, unknown>,
    projected: TProjectedRead,
    exec: (
      q: DbReadQuery<any, any>,
      strategy: Awaited<ReturnType<AsDbReadableController["_resolveReadStrategy"]>>,
    ) => Promise<R>,
  ): Promise<R> {
    const [prep, strategy] = await Promise.all([
      this._prepareAugmentation(controls, projected),
      this._resolveReadStrategy(controls),
    ]);

    const initialQuery = prep?.widenedSelect
      ? ({
          ...queryObj,
          controls: { ...queryObj.controls, $select: prep.widenedSelect },
        } as DbReadQuery<any, any>)
      : queryObj;

    const result = await exec(initialQuery, strategy);
    const pending = this._finishRows(
      result.data as Record<string, unknown>[],
      prep,
      {
        endpoint,
        projection: projected.select,
        controls,
      },
      projected,
    );
    if (pending) await pending;
    return result;
  }

  /**
   * Maps the ids an id-addressed endpoint received to the rows' current ids
   * — the seam for stale or alias ids, e.g. a natural key that
   * was renamed. Called once per request, after {@link prepareRequest} and
   * after the request's own validation, before anything reads the row, by:
   *
   * | `ctx.purpose` | endpoint | `ids` |
   * | --- | --- | --- |
   * | `"one"` | `GET /one/:id`, `GET /one?…` | one id: the path string, or the `?`-form identification object |
   * | `"available"` | `GET /meta/actions/:id`, `?…` (and a view asking its source) | one id, as above |
   * | `"remove"` | `DELETE /:id`, `DELETE /?…` (`AsDbController`) | one id, as above |
   * | `"action"` | an action route | the body's validated ids (one for a `'row'` action) |
   *
   * Contract:
   *
   * - Return one id per input id, index-aligned (anything else is a 500). An
   *   id that already names a row must come back UNCHANGED — the current
   *   holder of a key wins over an alias; so must an id you cannot resolve
   *   (never throw for an unknown alias: a custom error is an oracle — the
   *   endpoint then answers its normal miss).
   * - The output is validated (a server bug is a 500, never a client 400): a
   *   scalar is resolved like a path scalar (primary key first, then the
   *   visible unique keys, inside the row overlay); an object must be one of
   *   the visible identifications ({@link idSource}); an `"action"` id must
   *   be such an object.
   * - The resolved id is never trusted for access: the endpoint still reads
   *   or deletes it under {@link rowOverlay} and the visible identifications.
   *   `ctx.overlay` is that overlay — resolve INSIDE it when an alias could
   *   name several rows, so a row the caller can't reach never shadows one
   *   they can. Don't log or return the canonical id in errors.
   * - Handlers (`@DbActionID()`, `useDbActionId()`), {@link rowOverlay} reads,
   *   {@link actionRowScope} and `onRemove` / `guardRemove` receive the
   *   resolved ids; error bodies and `summary()` echo the ids the client sent.
   * - Write bodies (`POST` / `PUT` / `PATCH`) are not resolved — use
   *   `onWrite`. Not called by value-help controllers, `$actions` on a read
   *   or a query target. Not overriding it costs nothing.
   *
   * It is NOT overridden by {@link resolveRowFilter}, which does not take part
   * in `/one` for real tables and views.
   *
   * ```ts
   * protected async resolveRowIds(ids: readonly TDbRowIdInput[], ctx: TDbRowIdsContext) {
   *   return Promise.all(ids.map(async (id) => {
   *     const key = typeof id === "object" ? id.code : id
   *     if (typeof key !== "string") return id
   *     // the current holder of the key wins; consult the alias table on a miss
   *     // resolve INSIDE the overlay: a row the caller cannot reach never wins
   *     const inScope = (code: string) =>
   *       this.readable.count({ filter: ctx.overlay ? { $and: [{ code }, ctx.overlay] } : { code } })
   *     if (await inScope(key)) return id
   *     const alias = await aliases.findOne({ filter: { oldCode: key } })
   *     if (!alias || !(await inScope(alias.newCode))) return id
   *     return typeof id === "object" ? { code: alias.newCode } : alias.newCode
   *   }))
   * }
   * ```
   */
  protected resolveRowIds(
    ids: readonly TDbRowIdInput[],
    _ctx: TDbRowIdsContext,
  ): readonly TDbRowIdInput[] | Promise<readonly TDbRowIdInput[]> {
    return ids;
  }

  /** {@link resolveRowIds} with its output validated (a server bug is a 500). */
  private async _runResolveRowIds(
    ids: readonly TDbRowIdInput[],
    ctx: TDbRowIdsContext,
  ): Promise<readonly TDbRowIdInput[]> {
    const out = await this.resolveRowIds(ids, ctx);
    if (!Array.isArray(out) || out.length !== ids.length) {
      throw new HttpError(500, "resolveRowIds must return one id per request id");
    }
    const source = this.idSource;
    for (const id of out as readonly unknown[]) {
      const scalar = typeof id === "string" || typeof id === "number" || typeof id === "boolean";
      if (scalar && ctx.purpose !== "action") continue;
      try {
        validateSingleId(id, source, { strictTypes: ctx.purpose === "action" });
      } catch (error) {
        if (error instanceof ValidatorError) {
          throw new HttpError(500, "resolveRowIds returned an invalid id");
        }
        throw error;
      }
    }
    return out;
  }

  /**
   * @internal The one id of an id-addressed endpoint through
   * {@link resolveRowIds} (identity, at no cost, when it is not overridden)
   * and the row overlay it was resolved inside — computed once, for the
   * endpoint's read or delete under that overlay (`rowOverlay`: the one the
   * caller shares).
   */
  protected async _resolveWithOverlay(
    id: TDbRowIdInput,
    purpose: Exclude<TDbRowIdPurpose, "action">,
    rowOverlay = () => this.rowOverlay(),
  ): Promise<{ id: TDbRowIdInput; overlay: FilterExpr | undefined }> {
    const overlay = await rowOverlay();
    if (!this[ROW_RESOLVES]) return { id, overlay };
    const [resolved] = await this._runResolveRowIds([id], { purpose, overlay });
    return { id: resolved, overlay };
  }

  /**
   * The filter addressing exactly the ONE row `id` means — the readable's
   * PK-first `resolveRowFilter` under this request's
   * identifications (`_idOpts`). `scope` (the row overlay) restricts which
   * rows count while the id is pinned, so a row outside it never shadows one
   * inside it. Readables without it (partial mocks) fall back to
   * `resolveIdFilter`. Not an alias seam: `/one` reads through `findOneByRow`
   * on every real table or view — map stale ids in {@link resolveRowIds}.
   */
  protected resolveRowFilter(id: unknown, scope?: FilterExpr): Promise<FilterExpr | null> {
    const readable = this.readable;
    if (typeof (readable as Partial<typeof readable>).resolveRowFilter === "function") {
      return readable.resolveRowFilter(id, scope ? { ...this._idOpts, scope } : this._idOpts);
    }
    return Promise.resolve(readable.resolveIdFilter(id, this._idOpts));
  }

  /**
   * The answer to a versioned write that matched no row (on every readable
   * controller; `AsDbController`'s `PUT` / `PATCH` answer
   * their stale `$cas` writes with it). Call it after a write of your own
   * (an action, a custom route, a store behind an adapter) was refused as
   * stale — `matchedCount === 0` under a version precondition — and throw
   * what it returns: it reads the targeted row again and answers
   * {@link notFoundError} (the coded 404) when the row is gone, else
   * {@link versionMismatchError} (409 `VERSION_MISMATCH`) with the row's
   * current `versionColumn` value as `currentVersion` (a string on a
   * `@db.column.version.token` table).
   *
   * The row is the one the write targeted: a table's `recordFilter` — the
   * write's own resolution, primary key first — so a payload carrying the
   * full primary key addresses that row only, never a different row that
   * merely shares a unique value with the payload; a payload without
   * identifying fields answers the 404. A `@db.view.writable` view re-reads
   * its table. A readable without `recordFilter` (a view, a
   * partial mock) resolves the row through {@link resolveRowFilter}.
   *
   * The re-read applies no row overlay: call it only for a row the caller
   * was allowed to write (after your own scope check, or behind the action
   * gate) — for any other row it reveals whether the row exists and its
   * current version.
   */
  protected async _disambiguateMismatch(data: unknown, versionColumn: string): Promise<HttpError> {
    const readable = rowSourceOf(this.readable);
    const table = readable as unknown as Partial<AtscriptDbTable<any>>;
    let filter: FilterExpr | null;
    if (typeof table.recordFilter === "function") {
      try {
        filter = table.recordFilter(data as Record<string, unknown>, this._idOpts);
      } catch (error) {
        if (!(error instanceof DbError) || error.code === "SPACE_CLOSED") throw error;
        filter = null; // no identifying fields → nothing to report but a 404
      }
    } else {
      filter = await this.resolveRowFilter(data);
    }
    const query = { filter, controls: {} } as DbReadQuery<any, any>;
    const row = filter ? ((await readable.findOne(query)) as Record<string, unknown> | null) : null;
    return row === null ? notFoundError() : versionMismatchError(row[versionColumn] as TDbVersion);
  }

  /**
   * The ONE row `id` addresses, read with `controls`. A hidden unique key is
   * not an identification: the id resolves as if that index
   * did not exist. It resolves primary key first, counting
   * only rows inside the overlay — an out-of-scope row never shadows an
   * in-scope one, so the answer is the same as if it did not exist — in one
   * step (`findOneByRow`). Readables without it (partial mocks) pin the row
   * with {@link resolveRowFilter}, then read it.
   */
  private async _findRow(
    id: unknown,
    overlay: FilterExpr | undefined,
    controls: Record<string, unknown>,
  ): Promise<DataType | null> {
    const readable = this.readable;
    if (typeof (readable as Partial<typeof readable>).findOneByRow === "function") {
      return (await readable.findOneByRow(id, {
        ...this._idOpts,
        scope: overlay,
        controls: controls as never,
      })) as DataType | null;
    }
    const idFilter = await this.resolveRowFilter(id, overlay);
    if (!idFilter) return null;
    return (await readable.findOne({
      filter: withOverlay(idFilter, overlay),
      controls,
    } as DbReadQuery<any, any>)) as DataType | null;
  }

  /**
   * The row overlay id-addressed endpoints (`/one`, `DELETE`) apply:
   * `transformOne({})` when non-empty, and only when a subclass overrides
   * {@link transformOne} / {@link transformFilter} — `undefined` otherwise,
   * at no cost.
   */
  protected async rowOverlay(): Promise<FilterExpr | undefined> {
    if (!this._hasRowOverlay) return undefined;
    return nonEmptyFilter(await this.transformOne({} as FilterExpr));
  }

  /**
   * Pick the first identification (PK or unique index) whose fields are all
   * present in the query. A unique index over a field {@link hasField} hides
   * is not a candidate — `?hidden=x` answers exactly like
   * `?nope=x`, so it cannot probe whether a row with that value exists.
   */
  protected extractIdShape(query: Record<string, string>): Record<string, unknown> | HttpError {
    for (const id of this.idSource.identifications) {
      const idObj: Record<string, unknown> = {};
      let allPresent = true;
      for (const field of id.fields) {
        if (query[field] === undefined) {
          allPresent = false;
          break;
        }
        idObj[field] = query[field];
      }
      if (allPresent) return idObj;
    }

    return invalidQuery("", "Query params do not match any primary key or unique index");
  }

  /** Lets the client keep the rows of this answer when every table that `$with` names allows it too. */
  private async _offerRows(controls: Record<string, unknown>): Promise<void> {
    if (withOffline(controls.$with, this._model)) await this._offerOffline(this._offline);
  }

  // ── REST Endpoints (read-only) ──────────────────────────────────────────

  /**
   * **GET /query** — returns an array of records or a count.
   */
  @Get("query")
  async query(@Url() url: string): Promise<DataType[] | number | HttpError> {
    const { parsed, controls } = await this.parseRequest("query", url);

    // An aggregate `$select` without `$groupBy` is the ungrouped aggregate:
    // one row over the filtered set. It is given `$groupBy: []`
    // — the core's ungrouped form — so every hook and rule keyed on `$groupBy`
    // (`validateControls` overrides, the DTO bypass, the gates below) treats
    // it as the aggregate query it is.
    const computed = computedMode(parsed);
    if (computed && controls.$groupBy === undefined) {
      controls.$groupBy = [];
    }
    const aggregate = computed || !!(controls.$groupBy as string[] | undefined)?.length;
    // Two-level aggregates: the adapter's capability and this endpoint's switch
    // (a permission layer may turn them off), before anything reads `$from`.
    if (controls.$from !== undefined && !this._nestedAggregatesOn()) {
      return nestedNotSupported();
    }
    if (aggregate && (controls.$with as unknown[])?.length) {
      return invalidQuery("$with", "Cannot combine $with and $groupBy in the same query");
    }
    // `$vector` consumes `$search` as an embedding and no adapter can group by
    // similarity. Rejecting beats the silent alternative, where the term falls
    // through to `$search` and is matched as ordinary text instead.
    if (aggregate && controls.$vector !== undefined) {
      return invalidQuery("$vector", "Cannot combine $vector and $groupBy in the same query");
    }

    // Aggregate and regular paths share validation: subclass `validateControls`
    // overrides (per-control auth) and `checkCapabilities` (field-level gate) must
    // apply to both. The base `validateControls` bypasses the DTO check when
    // `$groupBy` is present (aggregate `$select` shape doesn't fit the DTO).
    const error = this.validateParsed(parsed, "query");
    if (error) {
      return error;
    }

    let gateRefs: TQueryPathRefs | undefined;
    let aggregateRefs: TQueryPathRefs | undefined;
    if (aggregate && this._sealsActive) {
      // The walk `checkCapabilities` makes (shared with it below) — unless its
      // mode is not aggregate (a `$groupBy` of no field name).
      gateRefs = collectQueryPaths(parsed, computedMode(parsed));
      aggregateRefs = gateRefs.aggregateMode ? gateRefs : collectQueryPaths(parsed, true);
      const sealedError = this._checkAggregateSealed(aggregateRefs);
      if (sealedError) return sealedError;
    }

    const gateError = gateRefs
      ? this._checkCapabilitiesWith(parsed, gateRefs)
      : this.checkCapabilities(parsed);
    if (gateError) {
      return gateError;
    }
    if (aggregateRefs) {
      const holdsError = this._checkAggregateHolds(aggregateRefs);
      if (holdsError) return holdsError;
    }
    // Both levels of a two-level aggregate, AFTER the inner level passed the
    // capability gate: a numeric answer describes visible fields only.
    if (controls.$from !== undefined) {
      const nestedError = this._checkNested(controls);
      if (nestedError) return nestedError;
    }
    if (this._offline) await this._offerRows(controls);
    const clientFilter = await this._relationOverlay(parsed);

    // ── Aggregate path ──────────────────────────────────────────────
    if (aggregate) {
      const filter = this.applySearchFallback(await this.transformFilter(clientFilter), controls);
      return this.readable.aggregate({
        filter,
        controls: this._aggregateControls(controls) as any,
        insights: parsed.insights,
      }) as Promise<any>;
    }

    // ── Regular query path ──────────────────────────────────────────

    const snippetError = await this._checkSnippet(controls);
    if (snippetError) return snippetError;

    const [transformedFilter, { sealed, finish }] = await Promise.all([
      this.transformFilter(clientFilter),
      this._projectRead(controls),
    ]);
    const filter = this.applySearchFallback(transformedFilter, controls);

    if (controls.$count) {
      // `$count` counts the population the read returns: a native `$search` /
      // `$vector` term narrows it, and `count()` (which ignores both) would not.
      const strategy = await this._resolveReadStrategy(controls);
      if (strategy.kind === "plain") {
        return this.readable.count({
          filter,
          controls: { ...controls, $select: sealed.$select },
        } as DbReadQuery<any, any>);
      }
      return this._countSearched(strategy, filter, controls, sealed);
    }

    const projected = finish();
    if (controls.$limit === 0) return [];

    const queryObj = {
      filter,
      controls: this._searchReadControls(controls, sealed, projected.select, {
        $limit: (controls.$limit as number | undefined) ?? 1000,
      }),
    } as DbReadQuery<any, any>;

    const wrapped = await this._runReadWithActions(
      "query",
      queryObj,
      controls,
      projected,
      async (q, strategy): Promise<{ data: DataType[] }> => {
        switch (strategy.kind) {
          case "vector":
            return {
              data: (await (strategy.vectorField
                ? this.readable.vectorSearch(strategy.vectorField, strategy.vector, q)
                : this.readable.vectorSearch(strategy.vector, q))) as DataType[],
            };
          case "search":
            return {
              data: (await this.readable.search(strategy.term, q, strategy.index)) as DataType[],
            };
          case "plain":
            return { data: (await this.readable.findMany(q)) as DataType[] };
        }
      },
    );
    return wrapped.data;
  }

  /**
   * The `/pages` read without a `$sort`: ordered by the
   * primary key, ascending, so consecutive pages neither overlap nor skip
   * rows. A request with `$sort` keeps it (the core appends the primary key
   * as the tie-breaker); a source without a primary key (a view without
   * `@meta.id`) stays unordered. Only the plain read: text / vector search
   * keep their relevance order.
   */
  private _pagesOrder(q: DbReadQuery<any, any>): DbReadQuery<any, any> {
    const controls = q.controls as Record<string, unknown> | undefined;
    const sort = controls?.$sort as Record<string, unknown> | undefined;
    const pk = this._model.primaryKeys;
    if ((sort && Object.keys(sort).length > 0) || pk.length === 0) {
      return q;
    }
    return { ...q, controls: { ...controls, $sort: Object.fromEntries(pk.map((f) => [f, 1])) } };
  }

  /**
   * **GET /pages** — returns paginated records with metadata. Without a
   * `$sort` the rows come in primary-key order.
   */
  @Get("pages")
  async pages(@Url() url: string): Promise<
    | {
        data: DataType[];
        page: number;
        itemsPerPage: number;
        pages: number;
        count: number;
      }
    | HttpError
  > {
    const { parsed, controls } = await this.parseRequest("pages", url);

    const error = this.validateParsed(parsed, "pages");
    if (error) {
      return error;
    }

    const gateError = this.checkCapabilities(parsed);
    if (gateError) {
      return gateError;
    }
    const snippetError = await this._checkSnippet(controls);
    if (snippetError) return snippetError;
    if (this._offline) await this._offerRows(controls);
    const clientFilter = await this._relationOverlay(parsed);
    const page = Math.max(Number(controls.$page || 1), 1);
    const size = Math.max(Number(controls.$size || 10), 1);
    const skip = (page - 1) * size;

    const [transformedFilter, { sealed, finish }] = await Promise.all([
      this.transformFilter(clientFilter),
      this._projectRead(controls),
    ]);
    const filter = this.applySearchFallback(transformedFilter, controls);
    const projected = finish();

    const query = {
      filter,
      controls: this._searchReadControls(controls, sealed, projected.select, {
        $skip: skip,
        $limit: size,
      }),
    };

    const result = await this._runReadWithActions(
      "pages",
      query as DbReadQuery<any, any>,
      controls,
      projected,
      async (q, strategy): Promise<{ data: DataType[]; count: number }> => {
        switch (strategy.kind) {
          case "vector":
            return (
              strategy.vectorField
                ? this.readable.vectorSearchWithCount(strategy.vectorField, strategy.vector, q)
                : this.readable.vectorSearchWithCount(strategy.vector, q)
            ) as Promise<{ data: DataType[]; count: number }>;
          case "search":
            return this.readable.searchWithCount(strategy.term, q, strategy.index) as Promise<{
              data: DataType[];
              count: number;
            }>;
          case "plain":
            return this.readable.findManyWithCount(this._pagesOrder(q)) as Promise<{
              data: DataType[];
              count: number;
            }>;
        }
      },
    );

    return {
      data: result.data,
      page,
      itemsPerPage: size,
      pages: Math.ceil(result.count / size),
      count: result.count,
    };
  }

  /**
   * **GET /geo** — distance-ranked geospatial search (mirrors the search /
   * vector read endpoints; geo-index spec §7).
   *
   * URL controls: `$center=lng,lat` (required), `$maxDistance` / `$minDistance`
   * (meters), `$index` (geo index name), plus the standard filter / `$select` /
   * `$with` / pagination syntax. Each row carries a computed `$distance`
   * (meters). With `$page` / `$size` the response is the `/pages` envelope;
   * otherwise a plain row array (`$skip` / `$limit` compose). The controls
   * pass {@link validateParsed} (type `"geo"`) like `/query`'s,
   * and the geo index must read only fields {@link hasField} shows.
   */
  @Get("geo")
  async geo(
    @Url() url: string,
  ): Promise<
    | DataType[]
    | { data: DataType[]; page: number; itemsPerPage: number; pages: number; count: number }
    | HttpError
  > {
    const { parsed, controls } = await this.parseRequest("geo", url);

    const point = this._parseGeoCenter(controls.$center);
    if (point instanceof HttpError) {
      return point;
    }
    for (const key of ["$maxDistance", "$minDistance"] as const) {
      if (controls[key] !== undefined) {
        const num = Number(controls[key]);
        if (!Number.isFinite(num) || num < 0) {
          return invalidQuery(key, `${key} must be a non-negative number of meters`);
        }
        controls[key] = num;
      }
    }
    const indexName = typeof controls.$index === "string" ? controls.$index : undefined;

    // Same pipeline as `/query`: the controls DTO / `validateControls` and the
    // `$with` relation check.
    const error = this.validateParsed(parsed, "geo");
    if (error) {
      return error;
    }
    const gateError = this.checkCapabilities(parsed);
    if (gateError) {
      return gateError;
    }
    if (this._offline) await this._offerRows(controls);
    const clientFilter = await this._relationOverlay(parsed);

    const [filter, { sealed, finish }] = await Promise.all([
      this.transformFilter(clientFilter),
      this._projectRead(controls),
    ]);
    const projected = finish();

    const paginated = controls.$page !== undefined || controls.$size !== undefined;
    const page = Math.max(Number(controls.$page || 1), 1);
    const size = Math.max(Number(controls.$size || 10), 1);
    if (!paginated && controls.$limit === 0) return [];

    const queryObj = {
      filter,
      controls: {
        ...sealed,
        $center: undefined,
        $index: undefined,
        $select: projected.select,
        ...(paginated
          ? { $skip: (page - 1) * size, $limit: size }
          : { $limit: (controls.$limit as number | undefined) ?? 1000 }),
      },
    } as DbReadQuery<any, any>;

    if (paginated) {
      const result = await this._runReadWithActions(
        "geo",
        queryObj,
        controls,
        projected,
        async (q): Promise<{ data: DataType[]; count: number }> =>
          (indexName
            ? this.readable.geoSearchWithCount(indexName, point, q)
            : this.readable.geoSearchWithCount(point, q)) as Promise<{
            data: DataType[];
            count: number;
          }>,
      );
      return {
        data: result.data,
        page,
        itemsPerPage: size,
        pages: Math.ceil(result.count / size),
        count: result.count,
      };
    }

    const wrapped = await this._runReadWithActions(
      "geo",
      queryObj,
      controls,
      projected,
      async (q): Promise<{ data: DataType[] }> => ({
        data: (await (indexName
          ? this.readable.geoSearch(indexName, point, q)
          : this.readable.geoSearch(point, q))) as DataType[],
      }),
    );
    return wrapped.data;
  }

  /** Parses the `$center` control: `"lng,lat"` string (or tuple) → `[number, number]`. */
  private _parseGeoCenter(raw: unknown): [number, number] | HttpError {
    let lng: number | undefined;
    let lat: number | undefined;
    if (typeof raw === "string") {
      const parts = raw.split(",");
      if (parts.length === 2) {
        lng = Number(parts[0]);
        lat = Number(parts[1]);
      }
    } else if (Array.isArray(raw) && raw.length === 2) {
      lng = Number(raw[0]);
      lat = Number(raw[1]);
    }
    if (lng === undefined || lat === undefined || !Number.isFinite(lng) || !Number.isFinite(lat)) {
      return invalidQuery("$center", "$center is required: $center=lng,lat (GeoJSON order)");
    }
    return [lng, lat];
  }

  /** **POST /query** with `{ q }` — as `GET /query?<q>`, for a query too long for an address. */
  @Post("query")
  @DbEndpoint("query")
  @RunsHandler("query")
  queryByPost(): Promise<Response | string> {
    return answerAsGet();
  }

  /** **POST /pages** with `{ q }` — as `GET /pages?<q>`, for a query too long for an address. */
  @Post("pages")
  @DbEndpoint("pages")
  @RunsHandler("pages")
  pagesByPost(): Promise<Response | string> {
    return answerAsGet();
  }

  /** **POST /geo** with `{ q }` — as `GET /geo?<q>`, for a query too long for an address. */
  @Post("geo")
  @DbEndpoint("geo")
  @RunsHandler("geo")
  geoByPost(): Promise<Response | string> {
    return answerAsGet();
  }

  /**
   * **GET /one/:id** — retrieves a single record by ID or unique property.
   * The id-filter is AND-combined with {@link transformOne} so row-level
   * read overlays gate `/one` symmetrically with `/query` / `/pages`.
   */
  @Get("one/:id")
  async getOne(@Param("id") id: string, @Url() url: string): Promise<DataType | HttpError> {
    const { parsed, controls, hasNonControl } = await this.parseRequest("one", url);
    if (hasNonControl) {
      return invalidQuery("", 'Filtering is not allowed for "one" endpoint');
    }
    if (this._offline) await this._offerRows(controls);
    return this._readOne(id, parsed, controls);
  }

  /**
   * **GET /one?field1=val1&field2=val2** — retrieves a single record by composite key
   * (composite primary key or compound unique index). Same `transformOne`
   * gating as {@link getOne}.
   */
  @Get("one")
  async getOneComposite(
    @OneIdQuery() query: Record<string, string>,
    @Url() url: string,
  ): Promise<DataType | HttpError> {
    const { parsed, controls } = await this.parseRequest("one", url);
    // After `prepareRequest`: the identifications consult `hasField`.
    const idObj = this.extractIdShape(query);
    if (idObj instanceof HttpError) {
      return idObj;
    }
    if (this._offline) await this._offerRows(controls);
    return this._readOne(idObj, parsed, controls);
  }

  /**
   * The row `GET /one/<id>` would answer the caller, for a write that asked
   * for its representation (`Prefer: return=representation`):
   * {@link prepareRequest} runs again with `endpoint: "one"`, then the `/one`
   * pipeline, with the id in the form `/one` receives it (text) — an object id
   * (a composite primary key) as `GET /one?k=v` takes it, through
   * {@link extractIdShape}. `undefined` when that read answers or throws an
   * error (no read grant, outside the read overlay, a failing hook) — the write
   * it follows is already committed, so the failure is logged, not answered.
   */
  protected async _readRepresentation(id: unknown): Promise<DataType | undefined> {
    try {
      const { parsed, controls } = await this.parseRequest("one", "");
      // A plain object (a composite key) as `/one?k=v` text values; anything
      // else — a class instance such as an `ObjectId` included — as `/one/:id` text.
      const idShape = isPlainObject(id) ? this.extractIdShape(textValues(id)) : String(id);
      if (idShape instanceof HttpError) return undefined;
      const row = await this._readOne(idShape, parsed, controls);
      return row instanceof HttpError ? undefined : row;
    } catch (error) {
      if (!(error instanceof HttpError)) {
        this.logger.warn(`Prefer: return=representation — the read-back failed: ${String(error)}`);
      }
      return undefined;
    }
  }

  /**
   * The shared `/one` pipeline: validation + capability gate (on the
   * composite form too), the sealed projection, the row read and its augmentation.
   */
  private async _readOne(
    id: string | Record<string, unknown>,
    parsed: Uniquery,
    controls: Record<string, unknown>,
  ): Promise<DataType | HttpError> {
    const error = this.validateParsed(parsed, "getOne") ?? this.checkCapabilities(parsed);
    if (error) {
      return error;
    }
    // `/one` takes no filter; its `$with` sub-filters may carry predicates.
    await this._relationOverlay(parsed);
    const { sealed, finish } = await this._projectRead(controls);
    const projected = finish();

    // One row overlay for the read and the action scopes: `transformOne` runs
    // once, when the read starts it (the scopes wait for the envelopes first)
    let rowOverlay: Promise<FilterExpr | undefined> | undefined;
    const sharedOverlay = () => (rowOverlay ??= this.rowOverlay());
    const [prep, { id: resolvedId, overlay }] = await Promise.all([
      this._prepareAugmentation(controls, projected, sharedOverlay),
      this._resolveWithOverlay(id, "one", sharedOverlay),
    ]);
    const readControls = { ...sealed, $select: prep?.widenedSelect ?? projected.select };

    const item = await this.returnOne(this._findRow(resolvedId, overlay, readControls));
    if (item instanceof HttpError) return item;
    // Finishing may replace the row with a rebuilt copy (a stripped column): answer rows[0].
    const rows = [item as unknown as Record<string, unknown>];
    const pending = this._finishRows(
      rows,
      prep,
      {
        endpoint: "one",
        projection: projected.select,
        controls,
      },
      projected,
    );
    if (pending) await pending;
    return rows[0] as unknown as DataType;
  }

  /**
   * **GET /meta/actions/:id** — the row-level actions the caller may run on
   * the row `id` addresses (the `/one/:id` id forms), as
   * `{ actions, disabledReasons? }` — no row data. Exactly
   * what calling each action would do: the action survives
   * {@link applyMetaOverlay}, the row resolves under its gate overlay
   * ({@link actionOverlay}) and its `disabled` rule passes on the fields the
   * gate loads. Needs no read grant; an unknown or out-of-scope id answers
   * `{ actions: [] }`. {@link prepareRequest} runs first with
   * `endpoint: "availableActions"`. The answer is per row and per caller:
   * `Cache-Control: private, no-store` (kept when the
   * response already has a `Cache-Control`), and its headers never depend on
   * the row (with a translator registered, `Vary: Accept-Language`).
   */
  @Get("meta/actions/:id")
  @DbEndpoint("availableActions")
  async availableActionsById(@Param("id") id: string): Promise<TDbAvailableActions> {
    await this.parseRequest("availableActions");
    availableActionsHeaders();
    const { own, id: resolved } = await this._availableResolved(id);
    if (!this._hasDelegations) return own;
    return this._delegatedAvailable(own, (d) => this._sourceIdOf(d, resolved));
  }

  /**
   * **GET /meta/actions?field1=val1&…** — {@link availableActionsById} by
   * composite key (composite primary key or compound unique index), the
   * `/one?…` rules.
   */
  @Get("meta/actions")
  @DbEndpoint("availableActions")
  async availableActions(
    @OneIdQuery() query: Record<string, string>,
  ): Promise<TDbAvailableActions | HttpError> {
    await this.parseRequest("availableActions");
    availableActionsHeaders();
    const idObj = this.extractIdShape(query);
    if (idObj instanceof HttpError) {
      // `@DbActionsFrom`: the query may still name a source id by renaming.
      const delegations = await this._activeDelegations();
      if (!delegations.some((d) => this._sourceIdOf(d, undefined, query) !== undefined)) {
        return idObj;
      }
      return this._delegatedAvailable({ actions: [] }, (d) =>
        this._sourceIdOf(d, undefined, query),
      );
    }
    const { own, id: resolved } = await this._availableResolved(idObj);
    if (!this._hasDelegations) return own;
    return this._delegatedAvailable(own, (d) =>
      this._sourceIdOf(d, resolved, query, this._identificationFields()),
    );
  }

  /** Every field of every identification (primary key and unique indexes) the view addresses a row by. */
  private _identificationFields(): string[] {
    return [...new Set(this.idSource.identifications.flatMap((i) => i.fields))];
  }

  /**
   * A delegation's source id: each source id field from the row's mapped path
   * of the RESOLVED `id`. A path of ANY of the view's identifications
   * (`consumed` — not just the one the request matched: `?id=1&code=T-OLD` names
   * `code` too) is NEVER taken from the raw `?` query: that value may be an
   * alias `resolveRowIds` rewrote, and the source would see (and answer for)
   * it. Paths outside the identification fall back to `fallback`'s (the raw
   * query's) value; `undefined` when a path has none.
   */
  private _sourceIdOf(
    d: TDelegation,
    id: Record<string, unknown> | undefined,
    fallback?: Record<string, unknown>,
    consumed: readonly string[] = [],
  ): Record<string, unknown> | undefined {
    const value = (path: string): unknown =>
      id?.[path] ?? (consumed.includes(path) ? undefined : fallback?.[path]);
    return d.paths.every((path) => value(path) !== undefined)
      ? Object.fromEntries(Object.entries(d.idMap).map(([field, path]) => [field, value(path)]))
      : undefined;
  }

  /**
   * {@link _availableActions} for a request id (`names`: only those actions):
   * through {@link resolveRowIds} (`"available"`) first, the row overlay
   * computed once for both — and the resolved id returned as an object (a
   * scalar is the single-field `preferredId` value) for the delegated part to
   * derive its source id from.
   */
  private async _availableResolved(
    id: TDbRowIdInput,
    names?: readonly string[],
  ): Promise<{ own: TDbAvailableActions; id: Record<string, unknown> | undefined }> {
    const { id: resolved, overlay } = await this._resolveWithOverlay(id, "available");
    const own = await this._availableActions(resolved, overlay, names);
    if (typeof resolved === "object") return { own, id: resolved };
    const preferred = this._model.preferredId;
    return { own, id: preferred.length === 1 ? { [preferred[0]]: resolved } : undefined };
  }

  /**
   * **POST /delegated-actions/:name** — a query target for a `@DbActionsFrom`
   * action whose source action declares `queryTarget`; the
   * action's `/meta` entry points here (`queryTarget.url`). Body
   * `{ query: { q, exclude?, expectCount?, maxRows?, dryRun? }, input? }`.
   *
   * The source must list the action for the caller (its `allowedActions`,
   * as `$actions` does) — else 403, dry runs included. This controller then
   * resolves the rows matching `q` under its own read scope (`transformFilter`
   * ∧ {@link queryTargetScope} ∧ ¬`exclude` — `exclude` entries use this
   * controller's identifications or the delegation's id paths, and the
   * source rows they map to are left out even when other view rows map to
   * them too), maps them to source ids (a row without one is skipped as
   * `"unmapped"`), then runs the SOURCE's action route on them in batches
   * inside this request (`MoostHttp.invoke`) — its guards, `prepareRequest`,
   * row overlay, `actionRowScope` and `disabled` re-check every batch, and
   * every body reader of the source sees the batch's `{ ids, input }`. Before
   * each batch the view rows are re-checked against the target: a source id
   * none of whose view rows still matches is skipped as `"stale"`; ids the
   * source's gate refuses are skipped with their reasons. A batch failing
   * once a source handler started (in it or an earlier batch) stops the run:
   * the answer is the partial summary with `aborted` and every id not run
   * listed in `failed`. A failure before any source handler started (a 403,
   * the source's `@InputForm` 400, …) is the request's error — nothing ran,
   * and every batch carries the same `input`. The
   * `message` (string) each batch's handler returned is passed on:
   * `messages` per batch, `message` the distinct ones joined by newlines. A
   * dry run answers `{ matched }`; otherwise the answer is the run's
   * {@link TDbActionTargetSummary}. An action of the delegation that takes no
   * query target answers 400 `TARGET_INVALID`. `prepareRequest` runs first
   * with `endpoint: "delegatedAction"`. Registered only on controllers
   * declaring `@DbActionsFrom`.
   */
  async runDelegatedOnQuery(): Promise<TDbActionTargetSummary | { matched: number }> {
    const name = useRouteParams<{ name: string }>().get("name");
    if (!this._hasDelegations) throw notFoundError();
    if (typeof this.prepareRequest === "function") {
      await this.prepareRequest({ endpoint: "delegatedAction", action: name });
    }
    const active = await this._activeDelegations();
    const delegation = active.find((d) => d.queryTargets.has(name));
    if (!delegation) {
      if (active.some((d) => d.names.includes(name))) {
        throw targetInvalid(name, `Action "${name}" does not accept a query target`);
      }
      throw notFoundError();
    }
    const limits = delegation.queryTargets.get(name)!;
    const raw = await useBody(current()).parseBody<unknown>();
    const env = (raw ?? {}) as { ids?: unknown; input?: unknown; query?: unknown };
    if (typeof env !== "object" || Array.isArray(env)) {
      throw targetInvalid(name, "Action body must be an object of shape { query, input? }");
    }
    if (env.ids !== undefined) {
      throw targetInvalid(
        name,
        "This route takes a `query` — post `ids` to the action's own route",
      );
    }
    if (env.query === undefined) throw targetInvalid(name, "`query` is required");

    // The source decides first whether the caller may run the action at all.
    const allowed = await this._onSource(
      delegation,
      (source) => source[ALLOWED_ACTIONS]([name]),
      [] as readonly string[],
    );
    if (!allowed.includes(name)) {
      throw errorEnvelope(
        403,
        `Action "${name}" is not allowed`,
        [
          {
            path: "",
            message: `Action "${name}" is not allowed`,
            code: "ACTION_FORBIDDEN",
            params: { action: name },
          },
        ],
        "ACTION_FORBIDDEN",
        { action: name },
      );
    }

    const viewIds = this._model.preferredId;
    const identity = viewIds.length > 0 ? viewIds : delegation.paths;
    const resolved = await this[RESOLVE_TARGET]({
      action: name,
      query: env.query,
      cap: limits.maxRows,
      maxExclude: limits.maxIds,
      overlay: "read",
      select: [...new Set([...identity, ...delegation.paths])],
      excludeShapes: [delegation.paths],
      visibleOf: identity,
    });
    if (resolved.dryRun) return { matched: resolved.matched };

    const summary: TDbActionTargetSummary = {
      matched: resolved.matched,
      processed: 0,
      skipped: [],
      failed: [],
    };
    const { ids, index } = mapToSourceIds(resolved.rows, delegation.idMap);
    const visibleIdentity = resolved.visibleOf ?? [];
    for (let i = 0; i < index.length; i++) {
      if (index[i] >= 0) continue;
      const row = resolved.rows[i];
      summary.skipped.push({
        id: Object.fromEntries(visibleIdentity.map((f) => [f, row[f]])),
        reason: "unmapped",
      });
    }
    const excluded = await this._excludedSourceKeys(resolved.exclude, delegation);
    const fields = Object.keys(delegation.idMap).toSorted();
    const queue = ids.filter((id) => !excluded.has(idKey(id, fields)!));

    const http = (await useControllerContext().instantiate(MoostHttp)) as MoostHttp;
    const batchSize = Math.max(1, Math.min(limits.batchSize, limits.maxIds));
    let ran = false;
    const messages: string[] = [];
    for (let start = 0; start < queue.length; start += batchSize) {
      const batch = await this._stillTargeted(
        resolved,
        delegation,
        queue.slice(start, start + batchSize),
        summary,
      );
      if (batch.length === 0) continue;
      const outcome = await runSourceActionBatch(http, limits.route, batch, env.input);
      if (outcome.message !== undefined) messages.push(outcome.message);
      summary.processed += outcome.processed;
      summary.skipped.push(...outcome.skipped);
      summary.failed.push(...outcome.failed);
      if (outcome.error === undefined && outcome.aborted === undefined) {
        ran ||= outcome.ran;
        continue;
      }
      if (outcome.error === undefined) {
        // The source answered its own partial summary (merged above).
        summary.aborted = outcome.aborted;
      } else {
        // No source handler started yet: the request fails as the source failed it.
        if (!ran && !outcome.ran) throw outcome.error;
        const failure = errorEntry(outcome.error);
        for (const id of outcome.pending ?? []) summary.failed.push({ id, ...failure });
        summary.aborted = { status: failure.status, message: failure.reason };
        // The request answers 201, so nothing else logs a source's own failure
        // (an `HttpError` is an answer the source chose or already logged).
        if (!(outcome.error instanceof HttpError)) {
          logServerFault(current(), outcome.error, failure.status);
        }
      }
      for (const id of queue.slice(start + batchSize)) {
        summary.failed.push({ id, reason: "not run" });
      }
      break;
    }
    if (messages.length > 0) {
      summary.messages = messages;
      summary.message = [...new Set(messages)].join("\n");
    }
    return summary;
  }

  /**
   * The id keys (`idMap` fields) of the source rows `exclude` leaves out of a
   * delegated target — an entry by the id paths names its source row
   * directly; one by a view identification names the source row of that view
   * row (read without overlay: excluding can only narrow the run).
   */
  private async _excludedSourceKeys(
    exclude: readonly Record<string, unknown>[],
    d: TDelegation,
  ): Promise<Set<string>> {
    const out = new Set<string>();
    if (exclude.length === 0) return out;
    const fields = Object.keys(d.idMap).toSorted();
    const paths = new Set(d.paths);
    const byView: Record<string, unknown>[] = [];
    const add = (rows: readonly Record<string, unknown>[]) => {
      for (const id of mapToSourceIds(rows, d.idMap).ids) out.add(idKey(id, fields)!);
    };
    const direct: Record<string, unknown>[] = [];
    for (const entry of exclude) {
      const keys = Object.keys(entry);
      if (keys.length === paths.size && keys.every((k) => paths.has(k))) direct.push(entry);
      else byView.push(entry);
    }
    add(direct);
    if (byView.length > 0) {
      const rows = await findRowsByIds(
        this.readable as unknown as TRowsByIdSource,
        byView,
        undefined,
        d.paths,
      );
      add(rows.filter((r): r is Record<string, unknown> => r !== undefined));
    }
    return out;
  }

  /**
   * The source ids of `batch` that some view row still maps to under the
   * target's query (phase-2 re-check); the others are recorded in
   * `summary.skipped` as `"stale"`.
   */
  private async _stillTargeted(
    resolved: TResolvedTarget,
    d: TDelegation,
    batch: Record<string, unknown>[],
    summary: TDbActionTargetSummary,
  ): Promise<Record<string, unknown>[]> {
    const keys = batch.map((id) =>
      Object.fromEntries(Object.entries(d.idMap).map(([field, path]) => [path, id[field]])),
    );
    const still = await resolved.load(keys, d.paths);
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < batch.length; i++) {
      if (still[i]) out.push(batch[i]);
      else summary.skipped.push({ id: batch[i], reason: "stale" });
    }
    return out;
  }

  /**
   * The row resolves ONCE, like `/one/:id` under {@link rowOverlay}; scoped
   * actions are then checked on it (`purpose: "available"`) exactly like
   * `$actions` rows.
   */
  private async _availableActions(
    id: unknown,
    overlay: FilterExpr | undefined,
    names?: readonly string[],
  ): Promise<TDbAvailableActions> {
    let envelopes = await (names ? this._envelopesNamed(names) : this._resolveAugmentEnvelopes());
    if (!envelopes?.length) return { actions: [] };
    const visible = await this._actionFields(envelopes);
    const idKeys = id !== null && typeof id === "object" ? Object.keys(id) : [];
    const judgedOn = (e: TDbActionEnvelope) => {
      const fields = this._listedFields(e, visible);
      const own = visible?.get(e);
      const keys = own ? idKeys.filter(own) : idKeys;
      return keys.every((k) => fields.has(k)) ? fields : new Set([...fields, ...keys]);
    };
    let fieldsOf = envelopes.map(judgedOn);
    const select = new Set<string>(this._model.preferredId);
    for (const fields of fieldsOf) for (const f of fields) select.add(f);
    const row = (await this._findRow(id, overlay, { $select: [...select] })) as Record<
      string,
      unknown
    > | null;
    if (!row) return { actions: [] };
    if (visible) {
      const named = await Promise.all(
        envelopes.map(async (e) => {
          const own = visible.get(e);
          return !own || (await this._namedBy(id, row, own));
        }),
      );
      envelopes = envelopes.filter((_, i) => named[i]);
      if (envelopes.length === 0) return { actions: [] };
      fieldsOf = fieldsOf.filter((_, i) => named[i]);
    }
    const masks = await this._scopeMasks(
      [row],
      envelopes.map((e) => e.info.name),
      "available",
      overlay,
    );
    // A row outside every action's scope answers exactly like a missing one.
    if (masks && envelopes.every((e) => masks.get(e.info.name)?.[0])) return { actions: [] };
    return this._verdicts(envelopes, [row], masks, fieldsOf)[0]!;
  }

  /**
   * Per row (`undefined` = not found → no verdict): the actions of
   * `envelopes` it lists — minus those `masks` put it outside of, and those
   * whose `disabled` rule refuses it on the fields its gate loads
   * (`fieldsOf`, parallel to `envelopes`) — with the refusal reasons.
   */
  private _verdicts(
    envelopes: readonly TDbActionEnvelope[],
    rows: readonly (Record<string, unknown> | undefined)[],
    masks: ReadonlyMap<string, readonly boolean[]> | undefined,
    fieldsOf: readonly ReadonlySet<string>[],
  ): Array<TDbAvailableActions | undefined> {
    // One predicate call per action (batch shape), over the present rows
    // inside its scope.
    const verdicts = envelopes.map((e, i) => {
      const disabled = getCandidate(e)?.disabledFn;
      if (!disabled) return undefined;
      const mask = masks?.get(e.info.name);
      return judgeRowsWhere(
        e.info.name,
        disabled,
        rows,
        (row, r) => !!row && !mask?.[r],
        (kept) => {
          const paths = splitPaths(fieldsOf[i]);
          return kept.map((row) => projectRow(row!, paths));
        },
      );
    });
    const reasonOf = useVerdictReason();
    return rows.map((row, r) => {
      if (!row) return undefined;
      const actions: string[] = [];
      let disabledReasons: Record<string, string> | undefined;
      for (let i = 0; i < envelopes.length; i++) {
        const name = envelopes[i].info.name;
        if (masks?.get(name)?.[r]) continue;
        const verdict = verdicts[i]?.[r];
        if (!verdict) {
          actions.push(name);
          continue;
        }
        const reason = reasonOf(verdict);
        if (reason !== undefined) (disabledReasons ??= {})[name] = reason;
      }
      return disabledReasons ? { actions, disabledReasons } : { actions };
    });
  }

  /**
   * **GET /meta** — returns table/view metadata for UI.
   *
   * Overrides the base's minimal envelope to add relations, searchable flags,
   * vector-searchable flags, field-descriptor-derived filter/sort hints, and
   * the configured primary keys.
   */
  protected override buildMetaResponse(): TMetaResponse {
    const relations: TMetaResponse["relations"] = [];
    for (const [name, rel] of this._model.relations) {
      relations.push({
        name,
        direction: rel.direction,
        isArray: rel.isArray,
        // Clients may filter by related rows (`nav=$some(…)`) — only when the
        // adapter renders relational predicates.
        ...(rel.filterable === true &&
          this._model.dbAdapter.supportsRelationFilters("read") && { filterable: true as const }),
      });
    }

    // Physical column names carrying a @db.index.geo index → `geo: true` flag.
    const geoIndexedPhysical = new Set<string>();
    if (this._model.indexes instanceof Map) {
      for (const index of this._model.indexes.values()) {
        if (index.type === "geo") {
          for (const f of index.fields) geoIndexedPhysical.add(f.name);
        }
      }
    }

    // `/meta.fields` is a projection of the capability index — the same
    // object the request gate reads — so `sortable: true` ⇔ `$sort` accepted
    // and `filterable: true` ⇔ filter accepted, per adapter, mode and field
    // kind. Nested-object parents and navigation paths are never listed.
    const capabilities = this.capabilities;
    const fields: TMetaResponse["fields"] = {};
    // A writable view's own fields — no part of its write model.
    const own = writableViewReadOnlyFields(this._model.type);
    for (const [path, cap, fd] of capabilities.entries()) {
      const entry: TFieldMeta = { sortable: cap.sortable, filterable: cap.filterable };
      if (cap.filterOps) {
        // The operators that pass: narrower predicates of a non-filterable
        // field (`$exists` on a relational adapter's JSON column), or the
        // adapter's `filterOps(fd)` list on any field.
        entry.filterOps = [...cap.filterOps];
      }
      if (cap.indexed) {
        // Advisory hint (prefer cheap sort keys) — never affects acceptance.
        entry.indexed = true;
      }
      if (fd.encrypted) {
        // At-rest protection marker: filterable/sortable are already vetoed
        // in the index; UIs use this to render a lock indicator.
        entry.encrypted = true;
      }
      if (geoIndexedPhysical.has(fd.physicalName)) {
        entry.geo = true;
      }
      if (this._writeOnlySet.has(path)) {
        // Settable in writes, never present in reads — UIs render a set-only
        // input; filter/sort are vetoed in the index regardless of annotations.
        entry.writeOnly = true;
      }
      if (cap.groupable && capabilities.aggregateFns.length > 0) {
        // `$groupBy` on this field passes the gate (distinct-values pickers).
        // An adapter without a function runs no aggregate at all.
        entry.groupable = true;
      }
      if (cap.bucketable) {
        // Exactly when the gate accepts a calendar bucket over this field.
        entry.bucketable = true;
      }
      if (cap.numeric) {
        // May be an operand of query-time arithmetic (`sum(price*qty)`, `expr(a/b)`).
        entry.numeric = true;
      }
      if (fd.derived) {
        // Computed from a @db.json leaf of the row; a write payload value is
        // dropped — UIs render it read-only.
        entry.derived = true;
      }
      if (fd.computed) {
        // A computed view column (@db.compute) — advisory; sort / filter
        // follow the column's normal capability.
        entry.computed = true;
      }
      if (fd.derived || fd.computed || own.has(path.split(".", 1)[0]!)) {
        // Not in the model's write model: a write drops the
        // key — UIs render it read-only and never send it.
        entry.readOnly = true;
      }
      fields[path] = entry;
    }
    if (this._offline === "all") {
      for (const path of this._searchedFields()) if (fields[path]) fields[path].searchable = true;
    }
    // A view's @db.compute.host fields: no column — selectable only
    for (const path of this._hostFields.keys()) {
      fields[path] = { sortable: false, filterable: false, hostComputed: true, readOnly: true };
    }

    const vectorSearchable = this._model.isVectorSearchable();
    return {
      // Native search OR the @db.column.searchable fallback — either way the
      // UI's search box works, so /meta reports it uniformly.
      searchable: this._model.isSearchable() || this._searchFallbackFields.length > 0,
      vectorSearchable,
      geoSearchable: this._isGeoSearchable(),
      // `fields` is server-side gating data (index gate, permission overlays) —
      // never on the wire, where it would name columns the caller cannot see.
      // Vector indexes only while the server can search them.
      searchIndexes: this._model
        .getSearchIndexes()
        .filter((index) => index.type !== "vector" || vectorSearchable)
        .map(({ fields: _fields, ...index }) => index),
      primaryKeys: [...this._model.primaryKeys],
      preferredId: [...this._model.preferredId],
      relations,
      fields,
      type: this.getSerializedType(),
      actions: this.buildActions(),
      crud: this.buildCrud(),
      ...(readsByPost(this.constructor) && { readsByPost: true }),
      // OCC pointer (§6.1 of VERSION_PROPOSAL.md). `undefined` for tables
      // without `@db.column.version` — clients use this to decide whether
      // to round-trip the version field and how to render it.
      versionColumn: this._model.versionColumn,
      // Calendar-bucket units (`bucket(field,unit,…)` in an aggregate `$select`); omitted when none.
      ...(capabilities.bucketUnits.length > 0 && { bucketUnits: [...capabilities.bucketUnits] }),
      // Aggregate functions the adapter renders.
      aggregateFns: [...capabilities.aggregateFns],
      // Arithmetic in an aggregate `$select`; operands are `fields[P].numeric`.
      aggregateExpressions: capabilities.aggregateExpressions,
      // Conditional aggregates (`$where`), countDistinct over a field list and
      // two-level aggregates (`$from`; the endpoint may turn them off).
      conditionalAggregates: this._readableSays("supportsConditionalAggregates"),
      distinctFieldLists: this._readableSays("supportsDistinctFieldLists"),
      nestedAggregates: this._nestedAggregatesOn(),
      // The `searchable` fallback is a filter, so only a native search is concerned.
      ...(this._model.isSearchable() &&
        this._model.supportsAggregateSearch?.() === false && { aggregateSearch: false as const }),
      // NULL placement in `$sort` / `$rowOrder` (`$nulls`, `:first` / `:last`); omitted when unsupported.
      ...(this._readableSays("supportsNullsPlacement") && { nullsPlacement: true }),
      ...(this._offline === "all" && { emptyValues: this._model.dbAdapter.emptyValues }),
    };
  }

  /** The fields a `$search` that names no index reads. */
  private _searchedFields(): readonly string[] {
    if (!this._model.isSearchable()) return this._searchFallbackFields.map((f) => f.path);
    return this.indexFieldPaths().find((e) => e.type === "text" && e.isDefault)?.fields ?? [];
  }

  protected override buildCrud(): TCrudPermissions {
    // `snippet` only while a text index returns excerpts (not on an engine
    // without a highlighter, nor on a table without native text search)
    const snippets = this.indexFieldPaths().some(
      (e) => e.type === "text" && this._snippets(e.name),
    );
    const drop = new Set<string>(snippets ? [] : ["snippet"]);
    // `from` only while `/query` takes two-level aggregates, and every
    // aggregate-only control only where the adapter has a function to run
    if (!this._nestedAggregatesOn()) drop.add("from");
    if (this.capabilities.aggregateFns.length === 0) {
      for (const control of AGGREGATE_ONLY_CONTROLS) drop.add(control);
    }
    return {
      ...super.buildCrud(),
      query: QUERY_CONTROLS.filter((c) => !drop.has(c)),
      pages: PAGES_CONTROLS.filter((c) => !drop.has(c)),
      one: [...ONE_CONTROLS],
      ...(this._isGeoSearchable() ? { geo: [...GEO_CONTROLS] } : {}),
    };
  }

  /** Whether a text search on the index `name` returns `$snippet` excerpts. */
  private _snippets(name: string): boolean {
    const readable = this._model as Partial<AtscriptDbReadable>;
    return (
      typeof readable.supportsSearchSnippets === "function" && readable.supportsSearchSnippets(name)
    );
  }

  /** Adapter supports geo search AND the table declares at least one geo index. */
  private _isGeoSearchable(): boolean {
    if (typeof this._model.isGeoSearchable !== "function" || !this._model.isGeoSearchable()) {
      return false;
    }
    if (!(this._model.indexes instanceof Map)) {
      return false;
    }
    for (const index of this._model.indexes.values()) {
      if (index.type === "geo") return true;
    }
    return false;
  }
}

/**
 * Appends each row's delegated verdicts (`delegated`: per delegation, per
 * row) to its `$actions` / `$disabledReasons`; every row gets `$actions`.
 */
function mergeDelegatedActions(
  rows: Record<string, unknown>[],
  delegated: ReadonlyArray<ReadonlyArray<TDbAvailableActions | undefined>>,
): void {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const actions = [...((row.$actions as string[] | undefined) ?? [])];
    let reasons = row.$disabledReasons as Record<string, string> | undefined;
    for (const verdicts of delegated) {
      const verdict = verdicts[i];
      if (!verdict) continue;
      actions.push(...verdict.actions);
      if (verdict.disabledReasons) reasons = Object.assign(reasons ?? {}, verdict.disabledReasons);
    }
    row.$actions = actions;
    if (reasons) row.$disabledReasons = reasons;
  }
}

/** Runs `next` once `pending` settles — at once, with no promise or microtask, when there is none. */
function afterPending(
  pending: void | Promise<void>,
  next: () => void | Promise<void>,
): void | Promise<void> {
  return pending === undefined ? next() : Promise.resolve(pending).then(next);
}

// Self-register so action discovery's static check
// (`isAsDbReadableControllerSubclass`) and the gate interceptor's runtime
// `instanceof` probe can find this class without forming an import cycle
// through the actions module.
registerAsDbReadableController(AsDbReadableController);

/** A key object's values as text — the form `/one?k=v` receives them in. */
function textValues(id: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(id).map(([k, v]) => [k, String(v)]));
}

/**
 * Only the query-shape verdict is a 400: anything else (a closed space's
 * SPACE_CLOSED from reading the field map, …) is rethrown to keep its own mapping.
 */
function shapeError(error: unknown): DbError {
  if (!(error instanceof DbError) || error.code !== "INVALID_QUERY") throw error;
  return error;
}

/**
 * Sets the `/meta/actions` headers (see {@link AsDbReadableController.availableActionsById})
 * before the row is read, so they never depend on it — including the locale
 * resolution a reason's translation does.
 */
function availableActionsHeaders(): void {
  useVerdictReason();
  const response = readHttpResponse();
  if (response) defaultCacheControl(response, "private, no-store");
}

import type {
  TAtscriptAnnotatedType,
  TMetadataMap,
  TValidatorOptions,
  Validator,
} from "@atscript/typescript/utils";
import {
  ALL_AGGREGATE_FNS,
  ALL_VIEW_CAPABILITIES,
  ALL_BUCKET_UNITS,
  BaseDbAdapter,
  DbError,
  constraintViolation,
  getPath,
  isPlainObject,
  uniqueKeyTuple,
  type DbQuery,
  type FilterExpr,
  type TDbInsertResult,
  type TDbInsertManyResult,
  type TDbInsertIgnoreSlot,
  type TDbUpdateResult,
  type TDbReplaceOptions,
  type TDbUpdateOptions,
  type TDbNativePatchItem,
  type TDbIsolationLevel,
  type TTransactionOptions,
  type TDbDeleteResult,
  type TSearchIndexInfo,
  type TDbRelation,
  type TDbForeignKey,
  type TTableResolver,
  type WithRelation,
  type TColumnDiff,
  type TDbObjectKind,
  type TPrimaryKeyChange,
  type TSyncIndexesOptions,
  type TIndexChange,
  type TSyncColumnResult,
  type TDbCollation,
  type TExistingTableOption,
  type TSyncChanges,
  type TTableOptionDiff,
  type TMetadataOverrides,
  type TableMetadata,
  type TDbFieldMeta,
  type TDbIndexField,
  type TFieldOps,
  computeInsights,
  holdsSeriesTime,
  defaultFulltextIndex,
  containsRelationFilter,
  forEachResolvedRelation,
  resolveDesignType,
  exactKindOf,
  jsonValueAncestor,
  type TExactKind,
  type AtscriptDbView,
  type TReadColumnsKind,
} from "@atscript/db";
import { writeOnlyPaths } from "@atscript/db/validator";
import type {
  AggregateOptions,
  AggregationCursor,
  AnyBulkWriteOperation,
  ClientSession,
  CollationOptions,
  Collection,
  CountDocumentsOptions,
  Db,
  Document,
  Filter,
  MongoClient,
} from "mongodb";
import { ObjectId } from "mongodb";
import type { AggregateFn, BucketUnit } from "@uniqu/core";
import type { TViewCapability } from "@atscript/db";
import { readProjection } from "./projection-dedupe";
import { withSafeNames } from "./mongo-agg-names";
import { exactLiteral, exactToStorage, isBsonNumber } from "./mongo-exact";
import { hasNullsPlacement, sortStages } from "./mongo-sort";
import { isArrayPath, joinPath } from "./path-utils";
import {
  bulkWriteErrors,
  duplicateKeyViolation,
  mapInvalidQuery,
  mapRuleViolation,
  mapTransientTransactionError,
  wrapInvalidQuery,
} from "./mongo-errors";
import { dynamicSearchEncryptedMessage } from "./search-messages";
import {
  CollectionPatcher,
  incExpr,
  mulExpr,
  type TCollectionPatcherContext,
} from "./collection-patcher";
import {
  buildMongoFilter,
  buildMongoQuery,
  collationOfAdapter,
  limitStage,
  mongoFilterStages,
  planStages,
  type TMongoFilterOptions,
} from "./mongo-filter";
import {
  DEFAULT_INDEX_NAME,
  boundedBatch,
  mongoCollationOf,
  mongoIndexKey,
  type TPlainIndex,
  type TSearchIndex,
  type TMongoIndex,
  type TMongoSearchIndexDefinition,
  type TSearchFieldMapping,
} from "./mongo-types";
import { ignoredCaseOf } from "./mongo-view-pipeline";
import { mongoViewRead, stagesReadAny } from "./mongo-view-read";
import type { TMongoRelationHost } from "./mongo-relations";
import { loadRelationsImpl } from "./mongo-relations";
import type { TMongoGeoHost, TMongoSearchHost } from "./mongo-search";
import {
  buildAggregateSearchStage,
  findVectorIndex,
  searchImpl,
  searchWithCountImpl,
  vectorSearchImpl,
  vectorSearchWithCountImpl,
  geoSearchImpl,
  geoSearchWithCountImpl,
  getSearchIndexesImpl,
  isVectorSearchableImpl,
} from "./mongo-search";
import type { TMongoSchemaSyncHost } from "./mongo-schema-sync";
import {
  tableExistsImpl,
  ensureTableImpl,
  syncIndexesImpl,
  syncColumnsImpl,
  dropColumnsImpl,
  dropIndexesForColumnsImpl,
  renameTableImpl,
  recreateTableImpl,
  dropTableImpl,
  dropViewByNameImpl,
  dropTableByNameImpl,
  getDesiredTableOptionsImpl,
  getExistingTableOptionsImpl,
  getObjectKindImpl,
  hasRowsImpl,
  pathCrossesArray,
  countKeyViolationsImpl,
  DESTRUCTIVE_OPTION_KEYS,
} from "./mongo-schema-sync";
import { validateMongoIdPlugin } from "./validate-plugins";
import { transactionSupport } from "./mongo-transaction-support";
import {
  applySeriesOptions,
  desiredSeriesOptions,
  ensureSeriesCollection,
  isSeriesDrifted,
  needsNewSeries,
  rowLosingSeriesOptions,
  seriesCreateOptions,
  seriesExists,
  seriesOptionsOf,
  seriesSyncRefusals,
  seriesTimeFormat,
  type TSeriesHost,
  type TSeriesOptions,
} from "./timeseries";

// Public mongo-types surface. `mongoIndexKey`/`INDEX_PREFIX` let raw-`mongodb`-driver
// consumers resolve the physical index name schema-sync provisions
// (`atscript__<type>__<cleanName>`) — the logical `.as` name makes `$search` return
// zero documents on Atlas. See adapters-mongo.md#managed-index-prefix--physical-index-names.
export { INDEX_PREFIX, mongoIndexKey } from "./mongo-types";
export type {
  TPlainIndex,
  TSearchIndex,
  TMongoIndex,
  TMongoSearchIndexDefinition,
} from "./mongo-types";

// ── ObjectId value mapping ───────────────────────────────────────────────────

/** Mirrors the `mongo.objectId` primitive's pattern — only definite hex ids convert. */
const OBJECT_ID_HEX = /^[a-fA-F0-9]{24}$/;

/** True for `mongo.objectId`-typed fields and arrays of them (tag-based, same as `prepareId`). */
function isObjectIdColumn(fieldType: TAtscriptAnnotatedType): boolean {
  const t = fieldType.type as {
    kind?: string;
    tags?: ReadonlySet<string>;
    of?: TAtscriptAnnotatedType;
  };
  if (t.kind === "array") {
    return !!t.of && isObjectIdColumn(t.of);
  }
  return t.tags?.has("objectId") === true && t.tags?.has("mongo");
}

function objectIdToStorage(value: unknown): unknown {
  if (typeof value === "string" && OBJECT_ID_HEX.test(value)) {
    return new ObjectId(value);
  }
  if (Array.isArray(value)) {
    return value.map(objectIdToStorage);
  }
  if (isPlainObject(value)) {
    // the operators of an array patch: `{ $insert: [...], $remove: [...] }`
    return Object.fromEntries(
      Object.entries(value).map(([op, items]) => [op, objectIdToStorage(items)]),
    );
  }
  // ObjectId instances (e.g. from prepareId) and non-hex strings pass through.
  return value;
}

function objectIdFromStorage(value: unknown): unknown {
  if (value instanceof ObjectId) {
    return value.toHexString();
  }
  if (Array.isArray(value)) {
    return value.map(objectIdFromStorage);
  }
  return value;
}

/**
 * Documents per `_id $in` write when a mutation filter holds relational
 * predicates (see {@link MongoAdapter.supportsRelationFilters}).
 */
const REL_WRITE_BATCH = 1000;

/** What a table's patches need of its metadata, keyed by document path. */
type TPatcherMaps = Pick<TCollectionPatcherContext, "flatMap" | "mergePaths" | "writeOnly">;

/** The aggregate builders (`../agg`), loaded on the first aggregate — kept once loaded. */
let aggModule: typeof import("../agg") | undefined;

// ── Adapter ──────────────────────────────────────────────────────────────────

/**
 * Options of a {@link MongoAdapter} (and of `createAdapter`).
 */
export interface TMongoAdapterOptions {
  /**
   * Opt-in: answer the count of an UNFILTERED read (`count()` and the total
   * of `findManyWithCount()` with an empty filter) from the collection's
   * metadata (`estimatedDocumentCount`) instead of counting every document.
   * `true` applies to every table, a list to the named tables (collection
   * names). Views, filtered counts and counts inside a transaction always
   * count exactly. The estimate can drift from the exact count after an
   * unclean shutdown, and on a sharded cluster it includes orphaned documents.
   * Default: exact counts.
   */
  estimatedCount?: boolean | readonly string[];
  /**
   * Read a managed view through its own pipeline on the entry collection,
   * without the `$lookup` + `$unwind` stages of the joins the read does not
   * need (default `true`) — see the views guide, "Performance". `false`
   * always reads the stored view.
   */
  viewJoinPruning?: boolean;
}

export class MongoAdapter extends BaseDbAdapter {
  private _collection?: Collection<any>;

  /** MongoDB-specific indexes (search, vector) — separate from table.indexes. */
  protected _mongoIndexes = new Map<string, TMongoIndex>();

  /** Vector search filter associations built during flattening (index key → filter fields). */
  protected _vectorFilters = new Map<string, Set<string>>();

  /** Default similarity thresholds per vector index (from @db.search.vector.threshold). */
  protected _vectorThresholds = new Map<string, number>();

  /** Cached search index lookup. */
  protected _searchIndexesMap?: Map<string, TMongoIndex>;

  /**
   * Search-field mappings recorded during `onFieldScanned`, applied in
   * `onAfterFlatten`. Deferred because resolving a nested field's container
   * shape (`document` vs `embeddedDocuments`) needs `this._table.flatMap`, which
   * is only safe to read once the metadata build is marked complete — i.e. in
   * `onAfterFlatten`, not mid-scan (the `flatMap` getter would re-enter `build`).
   */
  protected _pendingSearchFields: Array<{
    indexName: string | undefined;
    field: string;
    mappings: TSearchFieldMapping[];
  }> = [];

  /** Physical field names with @db.default.increment → optional start value. */
  protected _incrementFields = new Map<string, number | undefined>();

  /** Fields with a non-binary collation (nocase/unicode), by physical name and by logical path. */
  private _collateFields?: Map<string, { collate: TDbCollation; path: string }>;

  /** Capped collection options from @db.mongo.capped. */
  protected _cappedOptions?: { size: number; max?: number };

  /** The time series this collection is (`@db.mongo.timeseries`), by document field. */
  protected _series?: TSeriesOptions;
  /** Set once this process has found the series on the server, or created it. */
  private _seriesSeen = false;
  /** The first writes of this process share one creation ({@link _seriesReady}). */
  private _seriesCreation?: Promise<void>;

  /** Whether the schema explicitly defines _id (via @db.mongo.collection or manual _id field). */
  protected _hasExplicitId = false;

  /** Unique fields accumulated during onFieldScanned, returned via getMetadataOverrides. */
  private _pendingUniqueFields: string[] = [];
  /**
   * Paths holding a JSON value — an array, a `@db.json` field — recorded
   * during onFieldScanned: a leaf below one is part of that value, stored as
   * written, never formatted ({@link formatValue}).
   */
  private _jsonValuePaths = new Set<string>();
  /** {@link _patcherMaps}' memo. */
  private _patcherMapsMemo?: {
    src: Map<string, TAtscriptAnnotatedType>;
    maps: TPatcherMaps;
  };

  constructor(
    protected readonly db: Db,
    protected readonly client?: MongoClient,
    protected readonly options: TMongoAdapterOptions = {},
  ) {
    super();
    this.viewJoinPruning = options.viewJoinPruning !== false;
  }

  // ── Transaction support ──────────────────────────────────────────────────

  private get _client() {
    return this.client;
  }

  /** Every adapter over this client (or database handle) shares one session. */
  protected override _transactionOwner(): unknown {
    return this.client ?? this.db;
  }

  /**
   * Same store = same client (or database handle) AND the same database: a
   * `$lookup` only reads collections of the pipeline's own database, and one
   * client may serve several.
   */
  override sharesStoreWith(other: BaseDbAdapter): boolean {
    return (
      other instanceof MongoAdapter &&
      other._transactionOwner() === this._transactionOwner() &&
      other.db.databaseName === this.db.databaseName
    );
  }

  /**
   * Uses MongoDB's Convenient Transaction API (`session.withTransaction()`).
   * This handles txnNumber management and automatic retry for
   * `TransientTransactionError` / `UnknownTransactionCommitResult`.
   *
   * Transaction support is read from the server, not the connection mode: a
   * `directConnection=true` client to a replica-set primary runs real
   * transactions; a standalone `mongod` (or an adapter without a client)
   * runs `fn` without one, inside a pass-through scope (`inTransactionScope()`).
   *
   * `opts.isolation`: a MongoDB transaction reads one
   * snapshot, which satisfies `'read committed'` and `'repeatable read'`;
   * `'serializable'` throws `ISOLATION_NOT_SUPPORTED` (snapshot isolation
   * allows write skew), and so does any level where `fn` would run without
   * a transaction. A nested call under `join: 'atLeast'` joins with no level
   * check (the snapshot satisfies both levels); `join: 'same'` is checked as
   * on every adapter.
   */
  override async withTransaction<T>(fn: () => Promise<T>, opts?: TTransactionOptions): Promise<T> {
    const isolation = this._checkIsolation(opts);
    if (this._getTransactionState()) {
      if (opts?.join === "same") this._checkJoin(isolation, "same");
      return fn();
    }
    const passThrough = (reason: string): Promise<T> => {
      if (isolation) {
        throw this._isolationNotSupported(
          `Isolation '${isolation}' needs a MongoDB transaction — ${reason}`,
        );
      }
      return this._runInTransactionContext(undefined, fn);
    };
    if (!this._client) {
      return passThrough("the adapter was created without a MongoClient");
    }
    if (!(await transactionSupport(this._client))) {
      return passThrough(
        "the server is a standalone mongod (transactions need a replica set or mongos)",
      );
    }

    const session = this._client.startSession();
    try {
      let result!: T;
      await session.withTransaction(async () => {
        result = await this._runInTransactionContext(session, fn, isolation);
      });
      return result;
    } catch (error) {
      // The driver's retry window (120 s) ran out on a transient conflict
      throw mapTransientTransactionError(error);
    } finally {
      try {
        await session.endSession();
      } catch {
        /* preserve original error */
      }
    }
  }

  private static readonly _ISOLATION_LEVELS: ReadonlySet<TDbIsolationLevel> =
    new Set<TDbIsolationLevel>(["read committed", "repeatable read"]);

  /**
   * `'read committed'` and `'repeatable read'` — a transaction's snapshot
   * read satisfies both. No `'serializable'` (snapshot isolation allows
   * write skew). Locking reads are not supported (`supportsReadLocks()` is
   * false → `LOCK_NOT_SUPPORTED`): use `$cas` / `withOptimisticRetry`.
   */
  override isolationLevels(): ReadonlySet<TDbIsolationLevel> {
    return MongoAdapter._ISOLATION_LEVELS;
  }

  private static readonly _noSession: Record<string, never> = Object.freeze({}) as Record<
    string,
    never
  >;

  /** Returns `{ session }` opts if inside a transaction, empty object otherwise. */
  protected _getSessionOpts(): { session: ClientSession } | Record<string, never> {
    // Branded by owner: another adapter family's transaction is never handed out here.
    const session = this._getTransactionState() as ClientSession | undefined;
    return session ? { session } : MongoAdapter._noSession;
  }

  // ── Collection access ────────────────────────────────────────────────────

  get collection(): Collection<any> {
    if (!this._collection) {
      this._collection = this.db.collection(this.resolveTableName(false));
    }
    return this._collection;
  }

  aggregatePipeline(pipeline: Document[], options?: AggregateOptions): AggregationCursor {
    return this.collection.aggregate(pipeline, { ...options, ...this._getSessionOpts() });
  }

  override async aggregate(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    await this.beforeRead(query.filter);
    const { query: safe, restore } = withSafeNames(query);
    const rows = await this._aggregate(safe);
    restore?.(rows);
    return rows;
  }

  private async _aggregate(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    const {
      aggregateOptions,
      buildAggregatePipeline,
      buildCountPipeline,
      buildMatchedProbe,
      emptyGroupRow,
      emptyGroupStages,
    } = (aggModule ??= await import("../agg"));
    // The one group of an ungrouped aggregate over no rows, after `$having` / `$skip` / `$limit`.
    // It exists only when ZERO input rows matched: an empty result may also mean
    // the real group was filtered out by `$having` / `$skip` / `$limit`.
    const emptyGroup = async (forCount: boolean) => {
      const row = emptyGroupRow(query);
      if (!row) return undefined;
      if (!query.controls?.$having) {
        // An ungrouped `$group` over ANY input row emits its one group, which
        // only `$skip` can then drop — and `$skip` drops the empty group the
        // same way. So an empty result alone tells: no round trip.
        return !forCount && query.controls?.$skip ? undefined : row;
      }
      const stages = emptyGroupStages(query, row, forCount);
      const probe = buildMatchedProbe(query, searchStage, this._perFieldOpts);
      // (the probe of a two-level aggregate runs the inner `$group`: `aggregateOptions`)
      const run = (pipeline: Document[]) =>
        wrapInvalidQuery(() =>
          this.aggregatePipeline(pipeline, aggregateOptions(pipeline)).toArray(),
        );
      // `$having` is evaluated by the server on the empty group — alongside
      // the probe (one round trip), or after it inside a transaction.
      const [matched, applied] = this.isInTransaction()
        ? [await run(probe), undefined]
        : await Promise.all([run(probe), stages ? run(stages) : undefined]);
      if (matched.length > 0) return undefined;
      if (!stages) return row;
      return (applied ?? (await run(stages)))[0];
    };

    // Grouped-search contract: see `resolveAggregateSearch`. Resolved here
    // because it needs the adapter's index map, and shared by both builders so
    // rows and count can never describe different populations.
    const searchStage = buildAggregateSearchStage(this as any as TMongoSearchHost, query.controls);

    // A pruned view read (no search: a `$search` stage must come first)
    const run = (pipeline: Document[], label: string) => {
      const pruned = searchStage ? undefined : this._viewRead(query, "aggregate", pipeline);
      if (pruned) {
        return this._readPipeline(query, pipeline, label, pruned, aggregateOptions(pipeline));
      }
      this._log(label, pipeline);
      return wrapInvalidQuery(() =>
        this.aggregatePipeline(pipeline, aggregateOptions(pipeline)).toArray(),
      );
    };

    if (query.controls?.$count) {
      const pipeline = buildCountPipeline(query, searchStage, this._perFieldOpts);
      const result = await run(pipeline, "aggregate (count)");
      // An ungrouped aggregate over no rows is still one group (the row query's rule).
      return result.length > 0 ? result : [{ count: (await emptyGroup(true)) ? 1 : 0 }];
    }
    if (query.controls?.$limit === 0) return [];

    const pipeline = buildAggregatePipeline(query, searchStage, this._perFieldOpts);
    const rows = await run(pipeline, "aggregate");
    // An ungrouped aggregate over no rows is still one group (SQL's rule).
    const empty = rows.length === 0 ? await emptyGroup(false) : undefined;
    return empty ? [empty] : rows;
  }

  // ── ID handling ──────────────────────────────────────────────────────────

  get idType(): "string" | "number" | "objectId" {
    const idProp = (this._table.type as any).type.props.get("_id");
    const idTags = idProp?.type.tags;
    if ((idTags as Set<string>)?.has("objectId") && (idTags as Set<string>)?.has("mongo")) {
      return "objectId";
    }
    if (idProp?.type.kind === "") {
      return idProp.type.designType as "string" | "number";
    }
    return "objectId"; // fallback
  }

  override prepareId(id: unknown, _fieldType: unknown): unknown {
    // No value names no row (`new ObjectId(null)` would make a key of its own).
    if (id === null || id === undefined) return id;
    const fieldType = _fieldType as TAtscriptAnnotatedType;
    const tags = fieldType.type.tags;
    if ((tags as Set<string>)?.has("objectId") && (tags as Set<string>)?.has("mongo")) {
      if (typeof id === "string" && !OBJECT_ID_HEX.test(id)) {
        const message = `${JSON.stringify(id)} is no ObjectId`;
        throw new DbError("INVALID_QUERY", [{ path: "", message }]);
      }
      return id instanceof ObjectId ? id : new ObjectId(id as string);
    }
    // The field's column type decides (`T | null` is a `T`, number literals
    // `1 | 2 | 3` a number): a boolean key part compares as
    // the boolean the framework hands over, a number one as a number.
    const designType = resolveDesignType(fieldType);
    if (designType === "boolean") {
      return id;
    }
    if (designType === "number") {
      return Number(id);
    }
    return String(id as string);
  }

  /**
   * Convenience method that uses `idType` to transform an ID value.
   * For use in controllers that don't have access to the field type.
   */
  prepareIdFromIdType<D = string | number | ObjectId>(id: string | number | ObjectId): D {
    if (id === null || id === undefined) return id as D;
    switch (this.idType) {
      case "objectId": {
        return (id instanceof ObjectId ? id : new ObjectId(id as string)) as D;
      }
      case "number": {
        return Number(id) as D;
      }
      case "string": {
        return String(id) as D;
      }
      default: {
        throw new Error('Unknown "_id" type');
      }
    }
  }

  // ── Adapter capability overrides ─────────────────────────────────────────

  override supportsNestedObjects(): boolean {
    return true;
  }

  override supportsNativePatch(): boolean {
    return true;
  }

  /** Every unit, over MongoDB's bundled time zone database (see `agg.ts` `bucketExpression`). */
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

  /**
   * Conditional aggregates (`$where`): the condition as an aggregation
   * expression inside each accumulator (`$cond`), in SQL's three-valued logic
   * (`whereToExpr`).
   */
  override supportsConditionalAggregates(): boolean {
    return true;
  }

  /** `countDistinct` over a field list: `$addToSet` of the value arrays, then `$size`. */
  override supportsDistinctFieldLists(): boolean {
    return true;
  }

  /**
   * Two-level aggregates (`$from`): the inner level's grouped stages, then the
   * outer level's over their documents, in one pipeline (`allowDiskUse`).
   */
  override supportsNestedAggregates(): boolean {
    return true;
  }

  /**
   * `$nulls` placement: a placed `$sort` / `$rowOrder` key
   * gets a null-or-missing flag ordered before it (`mongo-sort.ts`) — reads
   * then run as a pipeline with a blocking sort instead of `find().sort()`.
   */
  override supportsNullsPlacement(): boolean {
    return true;
  }

  /** Computed view columns and first-row joins. */
  override viewCapabilities(): ReadonlySet<TViewCapability> {
    return ALL_VIEW_CAPABILITIES;
  }

  /**
   * See BaseDbAdapter.viewRenderRevision. 2: null-guarded field filters, nested document paths;
   * 3: decimal aggregate views only; 4, every view: decimals and longs stay
   * `Decimal128` / `Long` in the view, an unconditional `sum` over no value is null, a `number` column over
   * a decimal or long source is a double, predicate literals compared with one are `Decimal128`s;
   * 5: only a view that groups by, counts or compares a `'nocase'` field, without letter case. It names
   * these columns and fields: a field that gets or loses the annotation changes no other part of the snapshot.
   * BUMP whenever `buildViewPipeline` output changes for an unchanged view definition.
   */
  override viewRenderRevision(): string {
    const view = this._table.isView ? (this._table as unknown as AtscriptDbView) : undefined;
    const loose = view ? ignoredCaseOf(view) : [];
    return loose.length > 0 ? "5:" + loose.join(",") : "4";
  }

  override getValidatorPlugins(): ReturnType<BaseDbAdapter["getValidatorPlugins"]> {
    return [validateMongoIdPlugin];
  }

  /**
   * Mongo can filter on JSON-stored fields natively — arrays via implicit
   * `$in` and embedded documents via dot-paths — so JSON storage is not a
   * filterability blocker the way it is for SQL adapters.
   * `canSortField` keeps the conservative default (no sort on JSON storage):
   * sort-by-min/max-element on arrays is a footgun for generic UI sort headers.
   *
   * The `@db.encrypted` veto is core-supplied and absolute: ciphertext
   * envelopes cannot be filtered, no matter how permissive Mongo is.
   */
  override canFilterField(fd: TDbFieldMeta): boolean {
    return !fd.encrypted;
  }

  /**
   * Converts `db.geoPoint` tuples to/from GeoJSON Point storage:
   * write `[lng, lat]` → `{ type: 'Point', coordinates: [lng, lat] }`,
   * unwrap back to the tuple on read. Non-tuple values (e.g. `$geoWithin`
   * operator objects flowing through filter translation) pass through.
   *
   * Converts `mongo.objectId` values between wire hex strings and native
   * ObjectId storage. Filters, writes, and reads all flow through these
   * formatters, so id envelopes (`@DbActionID` row loading), FK filters
   * (`{ leadId: '<hex>' }`), and inserted documents match natively stored
   * ObjectIds — and reads return the hex strings the declared type promises.
   * Top-level fields only: a nested id has always been stored as its hex text.
   *
   * Stores a `decimal` as a `Decimal128` and a `long` as an Int64
   * (`mongo-exact.ts`), at any depth of plain nested objects — reads
   * need no decoding (the core turns either into its text).
   *
   * Stores the time of a `@db.mongo.timeseries` table as a date
   * (`timeseries.ts`), and reads it back as epoch milliseconds — through a
   * view column over it too.
   *
   * Never a leaf inside a JSON value (an array, a `@db.json` field) or an
   * encrypted one: that value is stored as written, so a filter on the leaf
   * compares what is stored.
   */
  override formatValue(field: TDbFieldMeta) {
    if (field.encrypted || jsonValueAncestor(field.path, this._jsonValuePaths) !== undefined) {
      return undefined;
    }
    const kind = exactKindOf(field.designType);
    if (kind) {
      return exactToStorage(kind, field.path);
    }
    if (holdsSeriesTime(field)) {
      return seriesTimeFormat(field.path);
    }
    if (field.isGeoPoint) {
      return {
        toStorage: (value: unknown) =>
          Array.isArray(value) &&
          value.length === 2 &&
          typeof value[0] === "number" &&
          typeof value[1] === "number"
            ? { type: "Point", coordinates: value }
            : value,
        fromStorage: (value: unknown) => {
          const v = value as { type?: string; coordinates?: unknown } | null;
          return v && typeof v === "object" && v.type === "Point" && Array.isArray(v.coordinates)
            ? v.coordinates
            : value;
        },
      };
    }
    if (!field.path.includes(".") && isObjectIdColumn(field.type)) {
      return { toStorage: objectIdToStorage, fromStorage: objectIdFromStorage };
    }
    return undefined;
  }

  /**
   * A `$having` comparand of an exact-kind alias: a
   * `Decimal128` for a decimal and a long alike — the server compares it with
   * the aggregate's `Decimal128` (a `sum` / `avg`) or the stored `Decimal128`
   * / `Long` (a `min` / `max` / `first` / `last`) by value.
   */
  override exactComparand(_kind: TExactKind, text: string): unknown {
    return exactLiteral(text, "$having");
  }

  // Uses default 'db.__topLevelArray' tag from base adapter

  override getAdapterTableName(_type: unknown): string | undefined {
    // @db.mongo.collection may inject _id but doesn't provide a name;
    // the table name comes from @db.table (handled by AtscriptDbTable).
    return undefined;
  }

  // ── Native relation loading ─────────────────────────────────────────────

  /**
   * The `$lookup` pipeline selects the rows again by their primary key; a
   * collection without one is read by the generic loader, which joins by the
   * relation's own fields.
   */
  override supportsNativeRelations(): boolean {
    return this._table.primaryKeys.length > 0;
  }

  /**
   * Relational predicates (`{ nav: { $some | $none: … } }`) render as
   * correlated `$lookup` stages, so a read whose filter holds one runs as an
   * aggregation pipeline (find / count / findManyWithCount / grouped
   * aggregate / search / geo); predicate-free reads keep their plain
   * `find` / `countDocuments` path.
   *
   * Writes (`updateMany` / `replaceMany` / `deleteMany` and the single-row
   * variants, whose scope may carry a predicate) first resolve the matching
   * `_id`s through that pipeline, then write by `_id` in batches of
   * {@link REL_WRITE_BATCH} — re-checking the predicate-free part of the
   * filter. Inside an active transaction both steps share its session and
   * are atomic; without one there is a window between resolving and writing
   * in which a related document can change, so a written document may no
   * longer satisfy the predicate (or a newly matching one is missed).
   *
   * Collation: such a pipeline runs without an operation-wide `collation`
   * (it would govern the join keys and every related field too); each
   * table's `'nocase'` fields are compared case-insensitively explicitly
   * ({@link TMongoFilterOptions.collation}) — on reads and on these writes.
   */
  override supportsRelationFilters(_mode: "read" | "write"): boolean {
    return true;
  }

  /**
   * The `@db.column.collate` of a field (physical or logical path), or
   * `undefined` for a byte-wise one — how predicate pipelines render this
   * table's `'nocase'` comparisons ({@link TMongoFilterOptions.collation}).
   */
  fieldCollation(field: string): TDbCollation | undefined {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- trigger lazy init (onAfterFlatten)
    this._table.flatMap;
    return this._collateFields?.get(field)?.collate;
  }

  /** The model's path of a field {@link fieldCollation} knows, for the errors that name it. */
  collatedPath(field: string): string {
    return this._collateFields?.get(field)?.path ?? field;
  }

  /**
   * Filter-rendering options of an operation that takes no operation-wide
   * collation: each collated field is compared on its own.
   */
  private get _perFieldOpts(): TMongoFilterOptions {
    return { collation: collationOfAdapter(this) };
  }

  /**
   * Whether a read of `query` compares collated fields one by one: beside a
   * relational predicate the collation would govern the join keys and the
   * related fields too, and the server refuses to override a view's.
   */
  private _comparesPerField(query: DbQuery): boolean {
    return this._table?.isView || containsRelationFilter(query.filter);
  }

  /**
   * Filter-rendering options of a read, the counterpart of {@link _readOpts}:
   * each field compares by its own collation, whatever the operation's is.
   */
  private _filterOpts(query: DbQuery): TMongoFilterOptions {
    if (this._comparesPerField(query)) return this._perFieldOpts;
    const operation = this._operationCollate(query);
    return operation ? { ...this._perFieldOpts, operation } : {};
  }

  /**
   * Operation options of a read, plain or beside a text, vector or geo search:
   * the collation its filter needs ({@link _getCollationOpts}) — none where the
   * filter compares per field ({@link _filterOpts}).
   */
  private _readOpts(query: DbQuery): Record<string, unknown> {
    return this._comparesPerField(query)
      ? this._getSessionOpts()
      : { ...this._getCollationOpts(query), ...this._getSessionOpts() };
  }

  // oxlint-disable-next-line max-params -- matches BaseDbAdapter.loadRelations() signature
  override async loadRelations(
    rows: Array<Record<string, unknown>>,
    withRelations: WithRelation[],
    relations: ReadonlyMap<string, TDbRelation>,
    foreignKeys: ReadonlyMap<string, TDbForeignKey>,
    tableResolver?: TTableResolver,
  ): Promise<void> {
    return loadRelationsImpl(
      this as any as TMongoRelationHost,
      rows,
      withRelations,
      relations,
      foreignKeys,
      tableResolver,
    );
  }

  /** Returns the context object used by CollectionPatcher. */
  getPatcherContext(): TCollectionPatcherContext {
    return {
      ...this._patcherMaps(),
      prepareId: (id: any) => this.prepareIdFromIdType(id),
      createValidator: (opts?: Partial<TValidatorOptions>) =>
        this._table.createValidator(opts) as Validator<any>,
    };
  }

  /**
   * The table's flat map keyed by document path: a patch reaches the patcher
   * with `@db.column` names already applied (`translatePatchKeys`), so a
   * renamed union / `@db.json` field is found — and replaced, not merged —
   * under its stored name. Derived fields are left out (they map to their
   * source's path). The merge-strategy and the write-only paths are keyed
   * the same way. Built once per flat map.
   */
  private _patcherMaps(): TPatcherMaps {
    const src = this._table.flatMap;
    let memo = this._patcherMapsMemo;
    if (memo?.src !== src) {
      const meta = this._table.getMetadata();
      const map = new Map<string, TAtscriptAnnotatedType>();
      for (const [path, type] of src) {
        if (!meta.derivedFields.has(path)) map.set(meta.documentPath(path), type);
      }
      const stored = (paths: ReadonlySet<string>) =>
        new Set([...paths].map((path) => meta.documentPath(path)));
      const maps = {
        flatMap: map,
        mergePaths: stored(meta.mergePaths),
        writeOnly: stored(writeOnlyPaths(this._table.type)),
      };
      memo = this._patcherMapsMemo = { src, maps };
    }
    return memo.maps;
  }

  // ── Native patch ─────────────────────────────────────────────────────────

  // oxlint-disable-next-line max-params
  override async nativePatch(
    filter: FilterExpr,
    patch: unknown,
    ops?: TFieldOps,
    expectedVersion?: number,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const write = await this._nativePatchWrite({ filter, patch, ops, expectedVersion, opts });
    if (!write) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    const { mongoFilter, updateFilter, updateOptions } = write;
    if (updateFilter.length === 0) {
      // Nothing to set (an empty operator list, `$update` on an array without
      // key props): the row is only looked up
      return this._countUnpatched(mongoFilter, { limit: 1 });
    }
    this._log("updateOne (patch)", mongoFilter, updateFilter);
    return this._wrapUpdate(() =>
      this.collection.updateOne(mongoFilter, updateFilter, {
        ...updateOptions,
        ...this._getSessionOpts(),
      }),
    );
  }

  /**
   * The row patches of a `bulkUpdate`: each item's {@link nativePatch}
   * filter and pipeline as an `updateOne` of one ORDERED `bulkWrite` — the
   * items apply in input order and the first error stops the rest, as one
   * `nativePatch` after another would. An item with nothing to set is only
   * counted, after the items before it were written.
   */
  override async nativePatchBatch(items: readonly TDbNativePatchItem[]): Promise<TDbUpdateResult> {
    const total: TDbUpdateResult = { matchedCount: 0, modifiedCount: 0 };
    const add = (result: TDbUpdateResult) => {
      total.matchedCount += result.matchedCount;
      total.modifiedCount += result.modifiedCount;
    };
    const pending: AnyBulkWriteOperation[] = [];
    const flush = async () => {
      if (pending.length === 0) return;
      const writes = pending.splice(0);
      this._log("bulkWrite (patch)", `${writes.length} updates`);
      add(
        await this._wrapUpdate(() =>
          this.collection.bulkWrite(writes, { ordered: true, ...this._getSessionOpts() }),
        ),
      );
    };
    for (const item of items) {
      const write = await this._nativePatchWrite(item);
      if (!write) continue;
      const { mongoFilter, updateFilter, updateOptions } = write;
      if (updateFilter.length === 0) {
        await flush();
        add(await this._countUnpatched(mongoFilter, { limit: 1 }));
        continue;
      }
      pending.push({ updateOne: { filter: mongoFilter, update: updateFilter, ...updateOptions } });
    }
    await flush();
    return total;
  }

  /**
   * The filter (with the CAS predicate) and update pipeline of one
   * {@link nativePatch}; `undefined` when the filter resolves to no document.
   */
  private async _nativePatchWrite({
    filter,
    patch,
    ops,
    expectedVersion,
    opts,
  }: TDbNativePatchItem) {
    const mongoFilter = await this._buildCasFilter(
      filter,
      expectedVersion as number | undefined,
      "nativePatch",
    );
    if (!mongoFilter) return undefined;
    return {
      mongoFilter,
      ...this._patchPipeline(patch, ops, this._versionColumnFor(opts, expectedVersion)),
    };
  }

  /**
   * `updateMany` with array operators: the pipeline
   * {@link nativePatch} builds, in one `updateMany` over every matching
   * document — per batch of matching `_id`s for a filter holding relational
   * predicates. Never CAS-checks; bumps the version unless `opts.keepVersion`.
   */
  override async nativePatchMany(
    filter: FilterExpr,
    patch: unknown,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const { updateFilter, updateOptions } = this._patchPipeline(
      patch,
      ops,
      this._versionColumnFor(opts),
    );
    return this._updateMatching(filter, (mongoFilter) => {
      if (updateFilter.length === 0) return this._countUnpatched(mongoFilter);
      this._log("updateMany (patch)", mongoFilter, updateFilter);
      return this._wrapUpdate(() =>
        this.collection.updateMany(mongoFilter, updateFilter, {
          ...updateOptions,
          ...this._getSessionOpts(),
        }),
      );
    });
  }

  /**
   * A patch with nothing to set: the driver rejects an empty pipeline, so the
   * matching documents are only counted.
   */
  private async _countUnpatched(
    mongoFilter: Filter<any>,
    opts?: CountDocumentsOptions,
  ): Promise<TDbUpdateResult> {
    this._log("countDocuments (empty patch)", mongoFilter);
    const matchedCount = await wrapInvalidQuery(() =>
      this.collection.countDocuments(mongoFilter, { ...opts, ...this._getSessionOpts() }),
    );
    return { matchedCount, modifiedCount: 0 };
  }

  /**
   * The update pipeline of a patch (`CollectionPatcher`), with the version
   * auto-bump injected into `ops.inc` so the patcher emits it as a
   * `version = version + 1` aggregation expression alongside any
   * user-supplied `$inc` / `$mul` ops.
   */
  private _patchPipeline(patch: unknown, ops: TFieldOps | undefined, versionColumn?: string) {
    const effectiveOps =
      versionColumn !== undefined ? { ...ops, inc: { ...ops?.inc, [versionColumn]: 1 } } : ops;
    return new CollectionPatcher(this.getPatcherContext(), patch, effectiveOps).prepareUpdate();
  }

  // ── Annotation scanning hooks ────────────────────────────────────────────

  override onBeforeFlatten(_type: unknown): void {
    const type = _type as TAtscriptAnnotatedType;
    const typeMeta = type.metadata;

    // @db.mongo.capped → store for collectionCreateOptions
    const capped = typeMeta.get("db.mongo.capped") as { size: number; max?: number } | undefined;
    if (capped) {
      this._cappedOptions = { size: capped.size, max: capped.max };
    }

    const dynamicText = typeMeta.get("db.mongo.search.dynamic");
    if (dynamicText) {
      this._setSearchIndex(
        "dynamic_text",
        "_",
        { mappings: { dynamic: true }, analyzer: dynamicText.analyzer },
        { fuzzy: normalizeSearchFuzzy(dynamicText.fuzzy) },
      );
    }
    for (const textSearch of typeMeta.get("db.mongo.search.static") || []) {
      this._setSearchIndex(
        "search_text",
        textSearch.indexName,
        { mappings: { fields: {} }, analyzer: textSearch.analyzer },
        {
          fuzzy: normalizeSearchFuzzy(textSearch.fuzzy),
          strategy: normalizeSearchStrategy(textSearch.strategy),
        },
      );
    }
  }

  override onFieldScanned(
    field: string,
    _type: unknown,
    metadata: TMetadataMap<AtscriptMetadata>,
  ): void {
    const type = _type as TAtscriptAnnotatedType;
    // Track _id presence (set by @db.mongo.collection or explicit _id field)
    if (field === "_id") {
      this._hasExplicitId = true;
      // (the compiler reports it under @db.mongo.collection; this covers any collection)
      const kind = exactKindOf(resolveDesignType(type));
      if (kind) {
        throw new Error(
          `[db.mongo] _id can't be a ${kind} in collection "${this._table.tableName}" — _id is a string, number or mongo.objectId; declare the ${kind} key as another @meta.id field`,
        );
      }
    }
    // A JSON value — core's `isJsonValueField`: an array (`T[] | null` too) or
    // a `@db.json` field — its leaves are stored as written (formatValue)
    const designType = resolveDesignType(type);
    if (designType === "array" || designType === "json" || metadata.has("db.json")) {
      this._jsonValuePaths.add(field);
    }
    // @meta.id on non-_id fields:
    // - Always add a unique index so findById can resolve by this field
    //   (registered in onAfterFlatten, on the stored path)
    // - Only remove from primaryKeys if the schema explicitly defines _id
    //   (via @db.mongo.collection). Otherwise keep it as PK for replace/update.
    // Top-level fields only, like the primary key: an embedded document's
    // `@meta.id` identifies that document, not this one.
    if (field !== "_id" && !field.includes(".") && metadata.has("meta.id")) {
      this._pendingUniqueFields.push(field);
    }
    // @db.index.fulltext is registered ONLY by core (`_addIndexField("fulltext", …)`),
    // which `syncIndexesImpl` converts to the single `atscript__fulltext__<name>`
    // text index. Re-scanning it here into `_mongoIndexes` as a separate
    // `atscript__text__<name>` index produced a SECOND text index — MongoDB allows
    // only one per collection, so sync threw IndexOptionsConflict (code 85).
    // Search dispatch derives the default text index from `table.indexes`, not
    // `_mongoIndexes`, so no adapter-level registration is needed.
    // @db.mongo.search.text — plain word matching (string mapping). Recorded
    // now, applied in onAfterFlatten (nested fields need a complete flatMap).
    for (const index of metadata.get("db.mongo.search.text") || []) {
      this._pendingSearchFields.push({
        indexName: index.indexName,
        field,
        mappings: [
          index.analyzer ? { type: "string", analyzer: index.analyzer } : { type: "string" },
        ],
      });
    }
    // @db.mongo.search.autocomplete — prefix/typeahead, double-mapped as string
    // so exact-word hits still rank.
    for (const ac of metadata.get("db.mongo.search.autocomplete") || []) {
      const autocomplete: TSearchFieldMapping = {
        type: "autocomplete",
        tokenization: (ac.tokenization as TSearchFieldMapping["tokenization"]) || "edgeGram",
        minGrams: ac.minGrams ?? 2,
        maxGrams: ac.maxGrams ?? 15,
        foldDiacritics: ac.foldDiacritics ?? true,
      };
      const companion: TSearchFieldMapping = ac.analyzer
        ? { type: "string", analyzer: ac.analyzer }
        : { type: "string" };
      this._pendingSearchFields.push({
        indexName: ac.indexName,
        field,
        mappings: [autocomplete, companion],
      });
    }
    // @db.search.vector (generic)
    const vectorIndex = metadata.get("db.search.vector");
    if (vectorIndex) {
      const indexName = vectorIndex.indexName || field;
      this._setSearchIndex(
        "vector",
        indexName,
        {
          fields: [
            {
              type: "vector",
              path: field,
              similarity: (vectorIndex.similarity || "cosine") as
                | "cosine"
                | "euclidean"
                | "dotProduct",
              numDimensions: vectorIndex.dimensions,
            },
          ],
        },
        { paths: [field] },
      );
      // @db.search.vector.threshold
      const threshold = metadata.get("db.search.vector.threshold");
      if (threshold !== undefined) {
        this._vectorThresholds.set(mongoIndexKey("vector", indexName), threshold);
      }
    }
    // @db.search.filter (generic) — each entry is a plain string (the index name)
    // A vector index may have several filter fields (and a field filter several indexes).
    for (const indexName of metadata.get("db.search.filter") || []) {
      const key = mongoIndexKey("vector", indexName);
      let fields = this._vectorFilters.get(key);
      if (!fields) {
        fields = new Set();
        this._vectorFilters.set(key, fields);
      }
      fields.add(field);
    }
  }

  override getMetadataOverrides(meta: TableMetadata): TMetadataOverrides {
    const uniqueFields = this._pendingUniqueFields;

    if (this._hasExplicitId) {
      // Schema defines _id explicitly (via @db.mongo.collection or manual field).
      // _id is the primary key; remove non-_id @meta.id fields from PKs (they become
      // one `__pk` unique index — a composite one is unique as a whole, no field alone).
      return {
        addPrimaryKeys: ["_id"],
        removePrimaryKeys: meta.originalMetaIdFields.filter((f) => f !== "_id"),
        addUniqueFields: uniqueFields.length === 1 ? uniqueFields : undefined,
        addUniqueKeys: uniqueFields.length > 1 ? [[...uniqueFields]] : undefined,
      };
    }

    // Schema does NOT define _id. The user's @meta.id field is the primary key
    // for replace/update operations. Inject a synthetic _id as unique field so
    // that findById can resolve ObjectId strings via _resolveIdFilter.
    //
    // For composite PKs, individual @meta.id fields are NOT individually unique —
    // only the combination is. Don't promote them to uniqueProps, otherwise
    // _extractRecordFilter resolves a partial composite PK via the single-field
    // unique fallback instead of rejecting it.
    const effectiveUnique = uniqueFields.filter(
      (f) => meta.primaryKeys.length <= 1 || !meta.primaryKeys.includes(f),
    );
    // No index serves the `_id` of a time series: it names no row there.
    if (!meta.timeSeries) effectiveUnique.push("_id");
    return {
      injectFields: [
        {
          path: "_id",
          type: {
            __is_atscript_annotated_type: true,
            type: { kind: "", designType: "string", tags: new Set(["objectId", "mongo"]) },
            metadata: new Map(),
          } as any,
        },
      ],
      addUniqueFields: effectiveUnique,
    };
  }

  override onAfterFlatten(): void {
    // The `__pk` unique index of each non-_id `@meta.id` field — on the
    // STORED key: a `@db.column` rename is the document's key, so an index on
    // the logical name would see `null` in every document.
    const meta = this._table.getMetadata();
    for (const field of this._pendingUniqueFields) {
      this._addMongoIndexField("unique", "__pk", meta.documentPath(field));
    }
    if (meta.timeSeries) {
      this._series = seriesOptionsOf(
        meta.timeSeries,
        this._table.type.metadata as unknown as ReadonlyMap<string, unknown>,
        (field) => meta.documentPath(field),
      );
    }

    // Apply deferred search-field mappings now that flatMap is complete and
    // safe to read (build is marked done before this hook runs). Nested fields
    // are resolved into `document` / `embeddedDocuments` container nodes here.
    for (const pending of this._pendingSearchFields) {
      this._addFieldToSearchIndex(
        "search_text",
        pending.indexName,
        pending.field,
        pending.mappings,
      );
    }
    this._pendingSearchFields = [];

    // A dynamic Atlas mapping indexes every string field — an encrypted
    // field's ciphertext too (compile-time mirror in the mongo plugin)
    const [encrypted] = meta.encryptedFields;
    if (
      encrypted !== undefined &&
      [...this._mongoIndexes.values()].some((i) => i.type === "dynamic_text")
    ) {
      throw new Error(dynamicSearchEncryptedMessage(encrypted));
    }

    // MongoDB allows ONE text index per collection: a second fulltext index
    // name with TEXT members cannot exist physically, yet `$text` would search
    // the first while the visibility gate checked the second's fields.
    // (Integer-only fulltext indexes have no physical artifact and stay valid.)
    const textBearing = [...this._table.indexes.values()].filter(
      (i) => i.type === "fulltext" && i.fields.some((f) => !f.integer),
    );
    if (textBearing.length > 1) {
      throw new Error(
        `MongoDB allows one text index per collection: "${this._table.tableName}" declares ` +
          `${textBearing.length} @db.index.fulltext names with text fields ` +
          `(${textBearing.map((i) => `"${i.name}"`).join(", ")}). Merge them into one name; ` +
          `integer-only fulltext indexes may be declared separately.`,
      );
    }

    // Integer fulltext members: every static Atlas text index maps them as
    // numbers so the `equals` / `range` clauses can reach them (and `paths` — the
    // visibility gate — lists them). `dynamic_text` indexes numbers already.
    for (const fulltext of this._table.indexes.values()) {
      if (fulltext.type !== "fulltext" || !fulltext.fields.some((f) => f.integer)) continue;
      const logical = this._indexLogicalPaths(fulltext);
      for (const index of this._mongoIndexes.values()) {
        if (index.type !== "search_text") continue;
        fulltext.fields.forEach((f, i) => {
          if (f.integer) {
            this._addFieldToSearchIndex("search_text", index.name, logical[i]!, [
              { type: "number" },
            ]);
          }
        });
      }
    }

    // Associate vector filter fields with their vector indexes, and name every
    // field of a definition by its STORED key (`paths` keeps the logical one)
    for (const index of this._mongoIndexes.values()) {
      if (index.type !== "vector") continue;
      for (const path of this._vectorFilters.get(index.key) ?? []) {
        index.definition.fields?.push({ type: "filter", path });
      }
      for (const field of index.definition.fields ?? []) {
        field.path = meta.documentPath(field.path);
      }
    }

    const stored = new Set(this._table.fieldDescriptors.map((fd) => fd.physicalName));
    const view = this._table.isView ? (this._table as unknown as AtscriptDbView) : undefined;
    for (const fd of this._table.fieldDescriptors) {
      // Non-binary collations for query-time collation injection — keyed by
      // the logical path too: request insights name logical fields.
      const collate = view ? view.fieldCollate(fd.path) : fd.collate;
      if (collate && collate !== "binary") {
        this._collateFields ??= new Map();
        this._collateFields.set(fd.physicalName, { collate, path: fd.path });
        // (a filter names stored fields: another field's name wins)
        if (!stored.has(fd.path)) this._collateFields.set(fd.path, { collate, path: fd.path });
      }
      // @db.default.increment → auto-increment on insert (optional start value)
      const def = fd.defaultValue;
      if (def?.kind === "fn" && def.fn === "increment") {
        this._incrementFields.set(fd.physicalName, def.start);
      }
    }
  }

  // ── Search index management ──────────────────────────────────────────────

  /** Returns MongoDB-specific search index map (internal). */
  getMongoSearchIndexes(): Map<string, TMongoIndex> {
    if (!this._searchIndexesMap) {
      // Trigger flattening to ensure indexes are built
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- trigger lazy init
      this._table.flatMap;

      this._searchIndexesMap = new Map();
      let defaultIndex: TMongoIndex | undefined;

      // Generic fulltext indexes from table.indexes. The default is the first
      // one with a TEXT member (else the first); every other one is addressable
      // by its name through `$index` (an integer-only index has no physical text
      // artifact and answers number terms only).
      const fulltexts = [...this._table.indexes.values()].filter((i) => i.type === "fulltext");
      const defaultFulltext = defaultFulltextIndex(fulltexts);
      for (const index of fulltexts) {
        // Integer members are matched by number (getIntegerSearchMembers),
        // never part of the text index.
        const converted: TMongoIndex = {
          key: index.key,
          name: index.name,
          type: "text",
          fields: Object.fromEntries(
            index.fields.filter((f) => !f.integer).map((f) => [f.name, "text" as const]),
          ),
          weights: Object.fromEntries(
            index.fields.filter((f) => f.weight && !f.integer).map((f) => [f.name, f.weight!]),
          ),
          ...(index.match ? { match: index.match } : {}),
        };
        if (index === defaultFulltext) defaultIndex = converted;
        // Every fulltext index — the default one too — is
        // addressable by its declared name; `DEFAULT` stays an alias.
        if (!this._searchIndexesMap.has(index.name)) {
          this._searchIndexesMap.set(index.name, converted);
        }
      }

      for (const index of this._mongoIndexes.values()) {
        switch (index.type) {
          case "text": {
            if (!defaultIndex) {
              defaultIndex = index;
            }
            break;
          }
          case "dynamic_text": {
            defaultIndex = index;
            break;
          }
          case "search_text": {
            if (!defaultIndex || defaultIndex.type === "text") {
              defaultIndex = index;
            }
            this._searchIndexesMap.set(index.name, index);
            break;
          }
          case "vector": {
            this._searchIndexesMap.set(index.name, index);
            break;
          }
          default:
        }
      }

      if (defaultIndex && !this._searchIndexesMap.has(DEFAULT_INDEX_NAME)) {
        this._searchIndexesMap.set(DEFAULT_INDEX_NAME, defaultIndex);
      }
    }
    return this._searchIndexesMap;
  }

  /**
   * The integer members matched by number next to a text search on `index`
   * (`name` is the stored path; `prefix` marks a decimal-prefix member). A
   * classic text index contributes the integer members of its own
   * `@db.index.fulltext` (per index, as on the SQL adapters); an Atlas index
   * the integer members it maps (every fulltext integer member is mapped, so
   * they are in its reported `paths`), each path once.
   */
  getIntegerSearchMembers(index: TMongoIndex): readonly TDbIndexField[] {
    // Trigger flattening so the index list is built.
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- trigger lazy init
    this._table.flatMap;
    if (index.type === "text") {
      const source = this._table.indexes.get(index.key);
      return source?.type === "fulltext" ? source.fields.filter((f) => f.integer) : [];
    }
    const members = new Map<string, TDbIndexField>();
    for (const fulltext of this._table.indexes.values()) {
      if (fulltext.type !== "fulltext") continue;
      for (const f of fulltext.fields) {
        if (f.integer && !members.has(f.name)) members.set(f.name, f);
      }
    }
    return [...members.values()];
  }

  /** Returns a specific MongoDB search index by name. */
  getMongoSearchIndex(name = DEFAULT_INDEX_NAME): TMongoIndex | undefined {
    return this.getMongoSearchIndexes().get(name);
  }

  /**
   * The `@db.search.vector.threshold` of the vector index a search naming
   * `indexName` (none: the default index) answers with.
   */
  getVectorThreshold(indexName?: string): number | undefined {
    const index = findVectorIndex(this, indexName);
    return index && this._vectorThresholds.get(index.key);
  }

  // ── Search overrides ────────────────────────────────────────────────────

  override getSearchIndexes(): TSearchIndexInfo[] {
    return getSearchIndexesImpl(this as any as TMongoSearchHost);
  }
  override isVectorSearchable(): boolean {
    return isVectorSearchableImpl(this as any as TMongoSearchHost);
  }
  /**
   * `$snippet` comes from Atlas Search highlighting: an Atlas Search index
   * (`@db.mongo.search.*`) answers it, a classic text index
   * (`@db.index.fulltext` → `$text`) has no highlighter.
   */
  override supportsSearchSnippets(indexName: string): boolean {
    const type = this.getMongoSearchIndex(indexName)?.type;
    return type === "search_text" || type === "dynamic_text";
  }
  override async search(text: string, query: DbQuery, indexName?: string) {
    await this.beforeRead(query.filter);
    return searchImpl(this as any as TMongoSearchHost, text, query, indexName);
  }
  override async searchWithCount(text: string, query: DbQuery, indexName?: string) {
    await this.beforeRead(query.filter);
    return searchWithCountImpl(this as any as TMongoSearchHost, text, query, indexName);
  }
  override async vectorSearch(vector: number[], query: DbQuery, indexName?: string) {
    await this.beforeRead(query.filter);
    return vectorSearchImpl(this as any as TMongoSearchHost, vector, query, indexName);
  }
  override async vectorSearchWithCount(vector: number[], query: DbQuery, indexName?: string) {
    await this.beforeRead(query.filter);
    return vectorSearchWithCountImpl(this as any as TMongoSearchHost, vector, query, indexName);
  }

  // ── Geo search ───────────────────────────────────────────────────────────

  override isGeoSearchable(): boolean {
    return true;
  }
  override async geoSearch(point: [number, number], query: DbQuery, indexName?: string) {
    await this.beforeRead(query.filter);
    return geoSearchImpl(this as any as TMongoGeoHost, point, query, indexName);
  }
  override async geoSearchWithCount(point: [number, number], query: DbQuery, indexName?: string) {
    await this.beforeRead(query.filter);
    return geoSearchWithCountImpl(this as any as TMongoGeoHost, point, query, indexName);
  }

  /**
   * A page and the total count. A predicate-free filter runs as a `find` plus
   * a `countDocuments` (each index-backed, no `$facet` holding every matching
   * document) — concurrently, or one after the other inside a transaction
   * (a session runs one operation at a time). Relational predicates need the
   * `$lookup` pipeline, so they keep the single `$facet` aggregation.
   */
  override async findManyWithCount(
    query: DbQuery,
  ): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
    if (!containsRelationFilter(query.filter)) {
      if (this.isInTransaction()) {
        const data = await this.findMany(query);
        return { data, count: await this.count(query) };
      }
      const [data, count] = await Promise.all([this.findMany(query), this.count(query)]);
      return { data, count };
    }
    await this.beforeRead(query.filter);
    const pipeline: Document[] = [
      ...mongoFilterStages(query.filter, this._filterOpts(query)),
      {
        $facet: {
          data: pageStages(query.controls, this._series !== undefined),
          meta: [{ $count: "count" }],
        },
      },
    ];

    const pruned = this._viewRead(query, "rows", pipeline);
    const result = await this._readPipeline(
      query,
      pipeline,
      "aggregate (findManyWithCount)",
      pruned,
      placedSortOptions(query.controls),
    );
    return {
      data: result[0]?.data || [],
      count: result[0]?.meta[0]?.count || 0,
    };
  }

  // ── Collection existence ─────────────────────────────────────────────────

  async collectionExists(): Promise<boolean> {
    const cols = await this.db.listCollections({ name: this._table.tableName }).toArray();
    return cols.length > 0;
  }

  async ensureCollectionExists(): Promise<void> {
    if (this._series) {
      await ensureSeriesCollection(this.seriesHost, this.collectionCreateOptions(), "sync");
      return;
    }
    const exists = await this.collectionExists();
    if (!exists) {
      this._log("createCollection", this._table.tableName);
      await this.db.createCollection(this._table.tableName, this.collectionCreateOptions());
    }
  }

  /** This table as the time series functions see it (`timeseries.ts`). */
  get seriesHost(): TSeriesHost {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- trigger lazy init (onAfterFlatten)
    this._table.flatMap;
    return {
      db: this.db,
      tableName: this._table.tableName,
      series: this._series,
      log: (...args) => this._log(...args),
    };
  }

  /**
   * Before a write to a time series, once per process: the collection exists
   * and is this series. MongoDB would otherwise make an ordinary collection of
   * the first insert.
   */
  private _seriesReady(): Promise<void> | undefined {
    if (!this._series || this._seriesSeen) return undefined;
    return (this._seriesCreation ??= ensureSeriesCollection(
      this.seriesHost,
      this.collectionCreateOptions(),
      "write",
    )
      .then(() => {
        this._seriesSeen = true;
      })
      .finally(() => {
        this._seriesCreation = undefined;
      }));
  }

  /**
   * @internal Before a read, once per process for each time series it touches (this
   * table, a view's sources, the tables its filter looks up): the collection
   * under the name is that series. A missing one is not remembered — it reads
   * as empty, and a write of another kind may still create it.
   */
  beforeRead(filter?: FilterExpr): Promise<unknown> | undefined {
    const unseen = new Set<MongoAdapter>();
    this._addUnseenSeries(unseen);
    if (containsRelationFilter(filter)) {
      forEachResolvedRelation(filter, ({ target, junction }) => {
        for (const adapter of [target.adapter, junction?.adapter]) {
          if (adapter instanceof MongoAdapter) adapter._addUnseenSeries(unseen);
        }
      });
    }
    if (unseen.size === 0) return undefined;
    return Promise.all(
      [...unseen].map(async (adapter) => {
        if (await seriesExists(adapter.seriesHost)) adapter._seriesSeen = true;
      }),
    );
  }

  private _addUnseenSeries(into: Set<MongoAdapter>): void {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- trigger lazy init (onAfterFlatten)
    this._table.flatMap;
    if (this._series) {
      if (!this._seriesSeen) into.add(this);
    } else if (this._table.isView) {
      for (const { dbAdapter } of (this._table as unknown as AtscriptDbView).sources()) {
        if (dbAdapter instanceof MongoAdapter) dbAdapter._addUnseenSeries(into);
      }
    }
  }

  /** `createCollection` options for this table (`@db.mongo.capped` size/max, `@db.mongo.timeseries`). */
  collectionCreateOptions(): Record<string, unknown> {
    const opts: Record<string, unknown> = {
      comment: "Created by Atscript Mongo Adapter",
    };
    if (this._cappedOptions) {
      opts.capped = true;
      opts.size = this._cappedOptions.size;
      if (this._cappedOptions.max !== null && this._cappedOptions.max !== undefined) {
        opts.max = this._cappedOptions.max;
      }
    }
    if (this._series) Object.assign(opts, seriesCreateOptions(this._series));
    return opts;
  }

  /**
   * Builds a Mongo filter for CAS-aware writes. Throws when `expectedVersion`
   * is supplied for a non-versioned table — fail loud at the adapter boundary
   * rather than silently dropping the CAS predicate.
   */
  private async _buildCasFilter(
    filter: FilterExpr,
    expectedVersion: number | undefined,
    op: string,
  ): Promise<Record<string, unknown> | undefined> {
    const versionColumn = this._table.versionColumnPhysical;
    if (expectedVersion !== undefined && versionColumn === undefined) {
      throw new Error(`${op}: expectedVersion requires versionColumn`);
    }
    const mongoFilter = await this._writeFilterOne(filter);
    if (!mongoFilter) {
      return undefined;
    }
    if (expectedVersion !== undefined && versionColumn !== undefined) {
      return { ...mongoFilter, [versionColumn]: expectedVersion };
    }
    return mongoFilter as Record<string, unknown>;
  }

  /**
   * The id-resolving pipeline of a write filter holding relational
   * predicates: the matching `_id`s (in the active transaction's session,
   * if any), each table's `'nocase'` fields compared like on reads
   * ({@link _perFieldOpts}). `pre` is the predicate-free part, which
   * every `_id`-based write re-checks — so a document that stopped matching
   * it in between is not written.
   */
  private async _predicateWritePlan(
    filter: FilterExpr,
  ): Promise<{ pipeline: Document[]; pre?: Filter<any> }> {
    await this.beforeRead(filter);
    const plan = buildMongoQuery(filter, this._perFieldOpts);
    return { pipeline: planStages(plan), pre: plan.pre };
  }

  /** A write filter's `_id` filter (re-checking `pre`). */
  private static _byIds(ids: unknown[], pre: Filter<any> | undefined): Filter<any> {
    const byId: Filter<any> = ids.length === 1 ? { _id: ids[0] } : { _id: { $in: ids } };
    return pre ? { $and: [byId, pre] } : byId;
  }

  /** Single-document write over a predicate filter: the first match's `_id` filter (`undefined`: none). */
  private async _predicateWriteFilterOne(filter: FilterExpr): Promise<Filter<any> | undefined> {
    const { pipeline, pre } = await this._predicateWritePlan(filter);
    pipeline.push({ $limit: 1 }, { $project: { _id: 1 } });
    this._log("aggregate (write id)", pipeline);
    const [doc] = await wrapInvalidQuery(() => this.aggregatePipeline(pipeline).toArray());
    return doc ? MongoAdapter._byIds([doc._id], pre) : undefined;
  }

  /**
   * Multi-document write over `filter`: a predicate-free filter is written
   * as is; one with predicates calls `write` with one `_id`-based filter per
   * batch of {@link REL_WRITE_BATCH} matching ids, streamed from the cursor
   * (never all ids in memory at once).
   *
   * The ids come sorted by `_id`, so writes made while the cursor is open
   * can never feed back into it (otherwise a document an update moves within
   * the index the cursor scans could be returned — and written — twice):
   * after the `$lookup`s that `$sort` consumes every match before the first
   * batch returns, and an `_id` order read from the `_id` index is stable
   * (`_id` never changes).
   */
  private async _forEachMatching(
    filter: FilterExpr,
    write: (mongoFilter: Filter<any>) => Promise<void>,
  ): Promise<void> {
    if (!containsRelationFilter(filter)) {
      return write(buildMongoFilter(filter));
    }
    const { pipeline, pre } = await this._predicateWritePlan(filter);
    pipeline.push({ $project: { _id: 1 } }, { $sort: { _id: 1 } });
    this._log("aggregate (write ids)", pipeline);
    // The blocking `$sort` may exceed the in-memory sort limit on large
    // matches; servers before 6.0 spill to disk only with `allowDiskUse`.
    const cursor = this.aggregatePipeline(pipeline, { allowDiskUse: true }).batchSize(
      REL_WRITE_BATCH,
    );
    try {
      const next = () => wrapInvalidQuery(() => cursor.next());
      let ids: unknown[] = [];
      for (let doc = await next(); doc; doc = await next()) {
        ids.push(doc._id);
        if (ids.length === REL_WRITE_BATCH) {
          await write(MongoAdapter._byIds(ids, pre));
          ids = [];
        }
      }
      if (ids.length > 0) {
        await write(MongoAdapter._byIds(ids, pre));
      }
    } finally {
      await cursor.close();
    }
  }

  /** Runs an update-shaped write over `filter` ({@link _forEachMatching}), counts summed. */
  private async _updateMatching(
    filter: FilterExpr,
    write: (mongoFilter: Filter<any>) => Promise<TDbUpdateResult>,
  ): Promise<TDbUpdateResult> {
    const total: TDbUpdateResult = { matchedCount: 0, modifiedCount: 0 };
    await this._forEachMatching(filter, async (mongoFilter) => {
      const result = await write(mongoFilter);
      total.matchedCount += result.matchedCount;
      total.modifiedCount += result.modifiedCount;
    });
    return total;
  }

  /** The filter of a single-document write — its predicates resolved to one `_id`. */
  private _writeFilterOne(filter: FilterExpr) {
    return containsRelationFilter(filter)
      ? this._predicateWriteFilterOne(filter)
      : buildMongoFilter(filter);
  }

  /**
   * Wraps an async operation to catch MongoDB duplicate key errors
   * (code 11000) and rethrow as structured `DbError` — every write path
   * (insert, replace, update, patch, their `*Many` variants) goes through it,
   * so a unique-index violation is a `CONFLICT` whichever statement hit it.
   */
  private async _wrapDuplicateKeyError<R>(fn: () => Promise<R>): Promise<R> {
    try {
      return await fn();
    } catch (error: unknown) {
      return this._mapConstraintError(error);
    }
  }

  /**
   * Rethrows a duplicate-key error as `CONFLICT` — whatever driver error class
   * carries it (see {@link duplicateKeyViolation}) — a refused filter as
   * `INVALID_QUERY` ({@link mapInvalidQuery}), the collection validator's
   * refusal as `RULE_VIOLATION` ({@link mapRuleViolation}), anything else as is.
   */
  private _mapConstraintError(error: unknown): never {
    const duplicate = duplicateKeyViolation(error);
    if (duplicate) {
      // (a collated index: `index: <name> collation: { … } dup key`)
      const name = duplicate.message.match(/index: (\S+)(?: collation: .*)? dup key/s)?.[1];
      // A bulk error (`insertMany` / `bulkWrite`) carries no `keyPattern`: the
      // adapter's own index of that name (the `__pk` index included) has the keys.
      const index = name ? this._mongoIndexes.get(name) : undefined;
      const keyPattern =
        duplicate.keyPattern ?? (index?.type === "unique" ? index.fields : undefined);
      // Every key of the violated index;
      // the table layer resolves them into logical paths.
      throw constraintViolation(
        "CONFLICT",
        { columns: keyPattern ? Object.keys(keyPattern) : undefined, name },
        duplicate.message,
      );
    }
    throw mapRuleViolation(error) ?? mapInvalidQuery(error);
  }

  /** An update-shaped write under {@link _wrapDuplicateKeyError}, reduced to `TDbUpdateResult`. */
  private async _wrapUpdate(
    fn: () => Promise<{ matchedCount: number; modifiedCount: number }>,
  ): Promise<TDbUpdateResult> {
    const { matchedCount, modifiedCount } = await this._wrapDuplicateKeyError(fn);
    return { matchedCount, modifiedCount };
  }

  // ── CRUD implementation ──────────────────────────────────────────────────

  async insertOne(data: Record<string, unknown>): Promise<TDbInsertResult> {
    await this._seriesReady();
    // §4.6 — Mongo has no DDL DEFAULT; the adapter fills in version=0 at insert
    // time when missing so OCC stays consistent with the SQL adapters.
    const versionColumn = this._table.versionColumnPhysical;
    if (versionColumn !== undefined && !(versionColumn in data)) {
      data[versionColumn] = 0;
    }
    if (this._incrementFields.size > 0) {
      const fields = this._fieldsNeedingIncrement(data);
      if (fields.length > 0) {
        const nextValues = await this._allocateIncrementValues(fields, 1);
        for (const physical of fields) {
          data[physical] = this._storageForm(physical, nextValues.get(physical) ?? 1);
        }
      }
    }
    this._log("insertOne", data);
    const result = await this._wrapDuplicateKeyError(() =>
      this.collection.insertOne(data, this._getSessionOpts()),
    );
    return { insertedId: objectIdFromStorage(this._resolveInsertedId(data, result.insertedId)) };
  }

  async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    // (the driver refuses an empty batch)
    if (data.length === 0) return { insertedCount: 0, insertedIds: [] };
    await this._seriesReady();
    await this._prepareInsertBatch(data);

    this._log("insertMany", `${data.length} docs`);
    const result = await this._wrapDuplicateKeyError(() =>
      this.collection.insertMany(data, this._getSessionOpts()),
    );
    return {
      insertedCount: result.insertedCount,
      insertedIds: data.map((item, i) =>
        objectIdFromStorage(this._resolveInsertedId(item, result.insertedIds[i])),
      ),
    };
  }

  override supportsInsertIgnore(): boolean {
    return true;
  }

  /**
   * Conflict-ignoring batch insert (the core already removed in-batch duplicates).
   *
   * Outside a transaction: `insertMany(…, { ordered: false })`; duplicate-key
   * write errors (11000) mark the skipped rows, every other write error
   * rethrows after the batch (rows already written stay — as for a plain
   * non-transactional `insertMany`).
   *
   * Inside a transaction a duplicate key would abort the transaction even with
   * `ordered: false`, so the stored keys are looked up first (inside the
   * session), the matches are skipped and the rest is inserted ordered. A
   * residual 11000 (e.g. a collation-equal value) throws `CONFLICT`.
   */
  override async insertManyIgnore(
    data: Array<Record<string, unknown>>,
  ): Promise<TDbInsertIgnoreSlot[]> {
    if (data.length === 0) return [];
    await this._prepareInsertBatch(data);
    this._log("insertManyIgnore", `${data.length} docs`);
    const idOf = (item: Record<string, unknown>) =>
      objectIdFromStorage(this._resolveInsertedId(item, item._id));

    if (this._getTransactionState()) {
      const skipped = await this._findStoredKeyConflicts(data);
      const survivors = data.filter((_, i) => !skipped.has(i));
      if (survivors.length > 0) {
        await this._wrapDuplicateKeyError(() =>
          this.collection.insertMany(survivors, { ordered: true, ...this._getSessionOpts() }),
        );
      }
      return data.map((item, i) => (skipped.has(i) ? null : { insertedId: idOf(item) }));
    }

    const skipped = new Set<number>();
    try {
      await this.collection.insertMany(data, { ordered: false, ...this._getSessionOpts() });
    } catch (error) {
      const writeErrors = bulkWriteErrors(error);
      // Only a bulk error made of duplicate-key write errors is a skip. No write error at all
      // (a write-concern failure, a lost acknowledgement) says nothing about which rows were
      // written: never report them inserted (a non-bulk duplicate key is still a `CONFLICT`).
      // `duplicateKeyViolation` rejects a write-concern failure and a mixed batch.
      if (writeErrors.length === 0 || !duplicateKeyViolation(error))
        this._mapConstraintError(error);
      for (const writeError of writeErrors) skipped.add(writeError.index);
    }
    return data.map((item, i) => (skipped.has(i) ? null : { insertedId: idOf(item) }));
  }

  /**
   * Indices of `data` rows whose primary (`_id`) or unique-index key tuple is
   * already stored (rows with a null / missing key component never collide).
   * One `$or` query per chunk covers every key set.
   */
  private async _findStoredKeyConflicts(
    data: Array<Record<string, unknown>>,
  ): Promise<Set<number>> {
    // `_id` (driver-assigned or explicit), the declared primary key (a unique
    // index on its own fields when it is not `_id`) and every unique index.
    const keySets: string[][] = [
      ["_id"],
      ...this._table.uniqueKeySets.filter((f) => !(f.length === 1 && f[0] === "_id")),
    ];
    // (decimal / long parts by value: a stored Decimal128 "1.5" is the key "1.500")
    const exact = this._table.getMetadata().exactFields;
    const rowTuples = data.map((row) =>
      keySets.map((fields) => uniqueKeyTuple(row, fields, exact)),
    );
    const projection = Object.fromEntries(keySets.flat().map((f) => [f, 1]));

    const stored = keySets.map(() => new Set<string>());
    const CHUNK = 1000;
    for (let offset = 0; offset < data.length; offset += CHUNK) {
      const clauses: Document[] = [];
      keySets.forEach((fields, k) => {
        const rows = data.slice(offset, offset + CHUNK).filter((_, i) => rowTuples[offset + i]![k]);
        if (rows.length === 0) return;
        if (fields.length === 1) {
          clauses.push({ [fields[0]!]: { $in: rows.map((row) => getPath(row, fields[0]!)) } });
        } else {
          for (const row of rows) {
            clauses.push(Object.fromEntries(fields.map((f) => [f, getPath(row, f)])));
          }
        }
      });
      if (clauses.length === 0) continue;
      const found = await this.collection
        .find({ $or: clauses }, { projection, ...this._getSessionOpts() })
        .toArray();
      for (const doc of found) {
        keySets.forEach((fields, k) => {
          const tuple = uniqueKeyTuple(doc as Record<string, unknown>, fields, exact);
          if (tuple !== undefined) stored[k]!.add(tuple);
        });
      }
    }
    const skipped = new Set<number>();
    rowTuples.forEach((tuples, i) => {
      if (tuples.some((t, k) => t !== undefined && stored[k]!.has(t))) skipped.add(i);
    });
    return skipped;
  }

  /** Version default + `@db.default.increment` allocation shared by every batch insert. */
  private async _prepareInsertBatch(data: Array<Record<string, unknown>>): Promise<void> {
    // §4.6 — version default per item (parity with SQL DDL DEFAULT 0).
    const versionColumn = this._table.versionColumnPhysical;
    if (versionColumn !== undefined) {
      for (const item of data) {
        if (!(versionColumn in item)) {
          item[versionColumn] = 0;
        }
      }
    }
    if (this._incrementFields.size > 0) {
      // Collect all increment fields that any item needs
      const allFields = new Set<string>();
      for (const item of data) {
        for (const f of this._fieldsNeedingIncrement(item)) {
          allFields.add(f);
        }
      }

      if (allFields.size > 0) {
        await this._assignBatchIncrements(data, allFields);
      }
    }
  }

  async findOne(query: DbQuery): Promise<Record<string, unknown> | null> {
    await this.beforeRead(query.filter);
    const pruned = this._prunedFind(query, "findOne", 1);
    if (pruned) {
      const [row] = await pruned;
      return row ?? null;
    }
    if (containsRelationFilter(query.filter) || hasNullsPlacement(query.controls)) {
      const [row] = await this._aggregateFind(query, "findOne", 1);
      return row ?? null;
    }
    const filter = buildMongoFilter(query.filter, this._filterOpts(query));
    const opts = this._buildFindOptions(query.controls);
    this._log("findOne", filter, opts);
    return wrapInvalidQuery(() =>
      this.collection.findOne(filter, {
        ...opts,
        ...this._readOpts(query),
      }),
    );
  }

  async findMany(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    // (`limit(0)` would mean "no limit")
    if (query.controls?.$limit === 0) return [];
    await this.beforeRead(query.filter);
    const pruned = this._prunedFind(query, "findMany");
    if (pruned) return pruned;
    if (containsRelationFilter(query.filter) || hasNullsPlacement(query.controls)) {
      return this._aggregateFind(query, "findMany");
    }
    const filter = buildMongoFilter(query.filter, this._filterOpts(query));
    const opts = this._buildFindOptions(query.controls);
    this._log("findMany", filter, opts);
    return wrapInvalidQuery(() =>
      // eslint-disable-next-line unicorn/no-array-method-this-argument -- MongoDB Collection.find, not Array.find
      this.collection.find(filter, { ...opts, ...this._readOpts(query) }).toArray(),
    );
  }

  async count(query: DbQuery): Promise<number> {
    await this.beforeRead(query.filter);
    // Predicates need `$lookup` — counted in a pipeline (`countDocuments` takes a
    // filter only); so is a pruned view read.
    const stages = () => [
      ...mongoFilterStages(query.filter, this._filterOpts(query)),
      { $count: "count" },
    ];
    const pruned = this._viewRead(query, "count", stages);
    if (pruned || containsRelationFilter(query.filter)) {
      const pipeline = pruned?.pipeline ?? stages();
      const result = await this._readPipeline(query, pipeline, "aggregate (count)", pruned);
      return (result[0]?.count as number | undefined) ?? 0;
    }
    const filter = buildMongoFilter(query.filter, this._filterOpts(query));
    if (this._estimatesCount() && Object.keys(filter).length === 0) {
      this._log("estimatedDocumentCount");
      return this.collection.estimatedDocumentCount();
    }
    this._log("countDocuments", filter);
    return wrapInvalidQuery(() =>
      this.collection.countDocuments(filter, {
        ...this._readOpts(query),
      }),
    );
  }

  // oxlint-disable-next-line max-params
  async updateOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    expectedVersion?: number,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    const mongoFilter = await this._buildCasFilter(filter, expectedVersion, "updateOne");
    if (!mongoFilter) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    // A keepVersion patch is never empty (exempt-only has >= 1 key), so no `{}` update doc.
    const updateDoc = this._updateDoc(data, ops, this._versionColumnFor(opts, expectedVersion));
    this._log("updateOne", mongoFilter, updateDoc);
    return this._wrapUpdate(() =>
      this.collection.updateOne(mongoFilter, updateDoc, this._getSessionOpts()),
    );
  }

  override supportsReplaceKeep(): boolean {
    return true;
  }

  async replaceOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    expectedVersion?: number,
    opts?: TDbReplaceOptions,
  ): Promise<TDbUpdateResult> {
    const mongoFilter = await this._buildCasFilter(filter, expectedVersion, "replaceOne");
    if (!mongoFilter) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    // A null `_id` is one left out: the document keeps its own.
    if (data._id === null) delete data._id;
    const versionColumn = this._table.versionColumnPhysical;
    const counters = this._table.onUpdateIncPhysical;
    const keep = [...this._table.insertOnlyPhysical, ...(opts?.keep ?? [])];
    this._log("replaceOne", mongoFilter, data);
    if (versionColumn !== undefined || counters.length > 0 || keep.length > 0) {
      // Mongo's plain replaceOne doesn't accept $inc, so use an aggregation
      // pipeline update via $replaceWith — the replacement document is rebuilt
      // with `version` set to `$<col> + 1` (and every `@db.onUpdate.inc`
      // counter likewise), evaluated atomically server-side. Insert-only
      // fields (`number.timestamp.created`) and `opts.keep` ones keep `$<col>`.
      // `$literal`: a stored value is data, never an expression (a string
      // starting with `$`, an object with `$`-keys).
      const replacement: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(data)) replacement[key] = { $literal: value };
      for (const col of counters) {
        replacement[col] = incExpr(col, 1);
      }
      for (const [col, below] of byTopLevel(keep)) {
        replacement[col] = below.length > 0 ? keptIn(data[col] as Document, col, below) : `$${col}`;
      }
      if (versionColumn !== undefined) {
        replacement[versionColumn] = { $add: [`$${versionColumn}`, 1] };
      }
      const pipeline = [{ $replaceWith: replacement }];
      return this._wrapUpdate(() =>
        this.collection.updateOne(mongoFilter, pipeline, this._getSessionOpts()),
      );
    }
    return this._wrapUpdate(() =>
      this.collection.replaceOne(mongoFilter, data, this._getSessionOpts()),
    );
  }

  private _nullableMemo?: ReadonlySet<string>;

  /**
   * The update of a plain write. The `$inc` / `$mul` update operators refuse a
   * stored `null`; it counts as `0` here as on every adapter, so an operator
   * on a field that may hold one makes the write a pipeline.
   */
  private _updateDoc(
    data: Record<string, unknown>,
    ops: TFieldOps | undefined,
    versionColumn: string | undefined,
  ): Document | Document[] {
    if (ops) {
      const nullable = (this._nullableMemo ??= new Set(
        this._table.fieldDescriptors.filter((fd) => fd.optional).map((fd) => fd.physicalName),
      ));
      const onNullable = (map: Record<string, number> | undefined) =>
        map !== undefined && Object.keys(map).some((field) => nullable.has(field));
      if (onNullable(ops.inc) || onNullable(ops.mul)) {
        return buildMongoUpdatePipeline(data, ops, versionColumn);
      }
    }
    return buildMongoUpdateDoc(data, ops, versionColumn);
  }

  async deleteOne(filter: FilterExpr): Promise<TDbDeleteResult> {
    const mongoFilter = await this._writeFilterOne(filter);
    if (!mongoFilter) {
      return { deletedCount: 0 };
    }
    this._log("deleteOne", mongoFilter);
    const result = await wrapInvalidQuery(() =>
      this.collection.deleteOne(mongoFilter, this._getSessionOpts()),
    );
    return { deletedCount: result.deletedCount };
  }

  async updateMany(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ops?: TFieldOps,
    opts?: TDbUpdateOptions,
  ): Promise<TDbUpdateResult> {
    // Locked decision row 2 — updateMany never CAS-checks. Still auto-bumps,
    // unless `opts.keepVersion` (a version-exempt patch).
    const versionColumn = this._versionColumnFor(opts);
    const updateDoc = this._updateDoc(data, ops, versionColumn);
    return this._updateMatching(filter, (mongoFilter) => {
      this._log("updateMany", mongoFilter, updateDoc);
      return this._wrapUpdate(() =>
        this.collection.updateMany(mongoFilter, updateDoc, this._getSessionOpts()),
      );
    });
  }

  async replaceMany(filter: FilterExpr, data: Record<string, unknown>): Promise<TDbUpdateResult> {
    // MongoDB has no native replaceMany; use updateMany with $set (+ auto-bump
    // version when this table is versioned — sibling of updateMany, no CAS).
    const updateDoc = this._updateDoc(
      data,
      this._onUpdateIncOps(),
      this._table.versionColumnPhysical,
    );
    return this._updateMatching(filter, (mongoFilter) => {
      this._log("replaceMany", mongoFilter, updateDoc);
      return this._wrapUpdate(() =>
        this.collection.updateMany(mongoFilter, updateDoc, this._getSessionOpts()),
      );
    });
  }

  async deleteMany(filter: FilterExpr): Promise<TDbDeleteResult> {
    await this._seriesReady();
    let deletedCount = 0;
    await this._forEachMatching(filter, async (mongoFilter) => {
      this._log("deleteMany", mongoFilter);
      const result = await wrapInvalidQuery(() =>
        this.collection.deleteMany(mongoFilter, this._getSessionOpts()),
      );
      deletedCount += result.deletedCount;
    });
    return { deletedCount };
  }

  // ── Schema / Index sync ──────────────────────────────────────────────────

  clearCollectionCache(): void {
    this._collection = undefined;
    this._seriesSeen = false;
  }

  async tableExists(): Promise<boolean> {
    return tableExistsImpl(this as any as TMongoSchemaSyncHost);
  }
  async ensureTable(): Promise<void> {
    // No inline constraints on MongoDB — `deferForeignKeysTo` does not apply
    return ensureTableImpl(this as any as TMongoSchemaSyncHost, this._table);
  }
  async hasRows(tableName?: string): Promise<boolean> {
    return hasRowsImpl(this as any as TMongoSchemaSyncHost, tableName);
  }
  async getObjectKind(name: string): Promise<TDbObjectKind | undefined> {
    return getObjectKindImpl(this as any as TMongoSchemaSyncHost, name);
  }
  async countKeyViolations(fields: readonly string[], tableName?: string): Promise<number> {
    return countKeyViolationsImpl(this as any as TMongoSchemaSyncHost, fields, tableName);
  }
  /**
   * No physical primary key on MongoDB (`_id` is fixed): a `@meta.id` move is
   * an index change that `syncIndexes` reconciles. Like on the other adapters,
   * schema sync refuses it on a populated collection whose documents do not
   * satisfy the new key. An old key field removed in the same sync loses its
   * `__pk` index first (`dropIndexesForColumns`).
   */
  async rebuildPrimaryKey(_change: TPrimaryKeyChange): Promise<void> {}
  protected override async _syncIndexes(
    dryRun: boolean,
    opts?: TSyncIndexesOptions,
  ): Promise<TIndexChange[]> {
    return syncIndexesImpl(this as any as TMongoSchemaSyncHost, opts, dryRun);
  }
  async syncColumns(diff: TColumnDiff): Promise<TSyncColumnResult> {
    return syncColumnsImpl(this as any as TMongoSchemaSyncHost, diff);
  }
  async dropColumns(columns: string[]): Promise<void> {
    return dropColumnsImpl(this as any as TMongoSchemaSyncHost, columns);
  }
  async dropIndexesForColumns(columns: string[]): Promise<void> {
    return dropIndexesForColumnsImpl(this as any as TMongoSchemaSyncHost, columns);
  }
  async renameTable(oldName: string): Promise<void> {
    return renameTableImpl(this as any as TMongoSchemaSyncHost, oldName);
  }
  async recreateTable(): Promise<void> {
    return recreateTableImpl(this as any as TMongoSchemaSyncHost);
  }
  async dropTable(): Promise<void> {
    return dropTableImpl(this as any as TMongoSchemaSyncHost);
  }
  override async dropViewByName(viewName: string): Promise<void> {
    return dropViewByNameImpl(this as any as TMongoSchemaSyncHost, viewName);
  }
  override async dropTableByName(tableName: string): Promise<void> {
    return dropTableByNameImpl(this as any as TMongoSchemaSyncHost, tableName);
  }
  override getDesiredTableOptions(): TExistingTableOption[] {
    return this._series
      ? desiredSeriesOptions(this._series)
      : getDesiredTableOptionsImpl(this._cappedOptions);
  }
  override async getExistingTableOptions(tableName?: string): Promise<TExistingTableOption[]> {
    return getExistingTableOptionsImpl(this as any as TMongoSchemaSyncHost, tableName);
  }
  override destructiveOptionKeys(changed: TTableOptionDiff["changed"]): ReadonlySet<string> {
    return this._series
      ? new Set(changed.filter(needsNewSeries).map((c) => c.key))
      : DESTRUCTIVE_OPTION_KEYS;
  }
  override async applyTableOptions(changes: TTableOptionDiff["changed"]): Promise<void> {
    if (this._series) await applySeriesOptions(this.seriesHost, changes);
  }
  override rowLosingOptions(changed: TTableOptionDiff["changed"]): ReadonlyMap<string, string> {
    return this._series ? rowLosingSeriesOptions(this._series, changed) : new Map();
  }
  override async isTableDrifted(safe: boolean): Promise<boolean> {
    return isSeriesDrifted(this.seriesHost, safe);
  }
  override async syncRefusals(changes: TSyncChanges): Promise<string[]> {
    const { columnDescriptors, flatMap } = this._table;
    const meta = this._table.getMetadata();
    const required = columnDescriptors.filter((c) => !meta.isNullable(c.path));
    return seriesSyncRefusals(this.seriesHost, changes, required, (path) =>
      pathCrossesArray(flatMap, path),
    );
  }

  /**
   * Whether an unfiltered count of this table may be answered from metadata
   * ({@link TMongoAdapterOptions.estimatedCount}): opted in, a collection (not
   * a view), and not inside a transaction (`estimatedDocumentCount` cannot
   * run in one).
   */
  private _estimatesCount(): boolean {
    const opt = this.options.estimatedCount;
    if (!opt || this._table.isView || this.isInTransaction()) {
      return false;
    }
    return opt === true || opt.includes(this._table.tableName);
  }

  // ── Auto-increment helpers ────────────────────────────────────────────────

  /** Returns the counters collection used for atomic auto-increment. */
  protected get _countersCollection(): Collection<{ _id: string; seq: number }> {
    return this.db.collection("__atscript_counters");
  }

  /** Returns physical field names of increment fields that are undefined in the data. */
  private _fieldsNeedingIncrement(data: Record<string, unknown>): string[] {
    const result: string[] = [];
    for (const physical of this._incrementFields.keys()) {
      if (data[physical] === undefined || data[physical] === null) {
        result.push(physical);
      }
    }
    return result;
  }

  /**
   * Atomically allocates `count` sequential values for each increment field
   * using a counter collection. Returns a map of field → first allocated value.
   */
  private async _allocateIncrementValues(
    physicalFields: string[],
    count: number,
  ): Promise<Map<string, number>> {
    const counters = this._countersCollection;
    const collectionName = this._table.tableName;
    const result = new Map<string, number>();

    for (const field of physicalFields) {
      const counterId = `${collectionName}.${field}`;
      const startValue = this._incrementFields.get(field);
      // The counter is advanced OUTSIDE any transaction (like a SQL
      // sequence): in the session, every concurrent transaction inserting
      // into the table would write-conflict on the counter document. A
      // rollback leaves a gap. Only the max read below joins the session, so
      // a fresh counter sees the transaction's own rows.
      const advance = () =>
        counters.findOneAndUpdate(
          { _id: counterId },
          { $inc: { seq: count } },
          { returnDocument: "after" },
        );
      let doc = await advance();
      if (!doc) {
        // No counter yet: it is created holding the last value taken — the
        // stored maximum, or the one before the start value — and only then
        // advanced, so concurrent first inserts get distinct values too.
        const last = Math.max((startValue ?? 1) - 1, await this._getCurrentFieldMax(field));
        await counters.updateOne({ _id: counterId }, { $max: { seq: last } }, { upsert: true });
        doc = await advance();
      }
      result.set(field, doc!.seq - count + 1);
    }

    return result;
  }

  /**
   * An allocated `@db.default.increment` value in its storage form — the
   * column's write formatter applied (a `long` field's is an Int64). The
   * insert's own values are formatted before they reach here.
   */
  private _storageForm(physical: string, value: number): unknown {
    const fmt = this._table.getMetadata().toStorageFormatters?.get(physical);
    return fmt ? fmt(value) : value;
  }

  /**
   * Reads current max value for a single field via $group aggregation. A
   * `long` field's maximum beyond 2^53 (a `Long` — smaller ones are read as
   * numbers) is refused: the counter allocates JS numbers.
   */
  private async _getCurrentFieldMax(field: string): Promise<number> {
    const alias = `max__${field.replace(/\./g, "__")}`;
    const agg = await this.collection
      .aggregate(
        [{ $group: { _id: null, [alias]: { $max: `$${field}` } } }],
        this._getSessionOpts(),
      )
      .toArray();
    if (agg.length > 0) {
      const val = agg[0][alias];
      if (typeof val === "number") {
        return val;
      }
      if (isBsonNumber(val)) {
        throw new DbError("NOT_SUPPORTED", [
          {
            path: field,
            message: `@db.default.increment on "${field}" cannot continue past 2^53 - 1 (the stored maximum is ${val.toString()})`,
          },
        ]);
      }
    }
    return 0;
  }

  /** Allocates increment values for a batch of items, assigning in order. */
  private async _assignBatchIncrements(
    data: Array<Record<string, unknown>>,
    allFields: Set<string>,
  ): Promise<void> {
    // Count how many items need auto-increment per field
    const fieldCounts = new Map<string, number>();
    for (const physical of allFields) {
      let count = 0;
      for (const item of data) {
        if (item[physical] === undefined || item[physical] === null) {
          count++;
        }
      }
      if (count > 0) {
        fieldCounts.set(physical, count);
      }
    }

    // Atomically allocate ranges for each field
    const fieldCounters = new Map<string, number>();
    for (const [physical, count] of fieldCounts) {
      const allocated = await this._allocateIncrementValues([physical], count);
      fieldCounters.set(physical, allocated.get(physical) ?? 1);
    }

    // Walk items in order: no value → next from allocated range; explicit → keep
    for (const item of data) {
      for (const physical of allFields) {
        if (item[physical] === undefined || item[physical] === null) {
          const next = fieldCounters.get(physical) ?? 1;
          item[physical] = this._storageForm(physical, next);
          fieldCounters.set(physical, next + 1);
        }
      }
    }
  }

  // ── Internal helpers ─────────────────────────────────────────────────────

  /**
   * The pruned read of this adapter's managed view for `query` followed by
   * `stages` (`mongoViewRead`): the view pipeline without the
   * joins the read does not need, on the entry collection — or `undefined`
   * to read the stored view: pruning off, not a view, nothing droppable, or
   * stages that may read a dropped column ({@link stagesReadAny}).
   */
  private _viewRead(
    query: DbQuery,
    kind: TReadColumnsKind,
    stages: Document[] | (() => Document[]),
  ): { collection: Collection<any>; pipeline: Document[] } | undefined {
    if (!this.viewJoinPruning || !this._table?.isView) return undefined;
    const read = mongoViewRead(this._table as unknown as AtscriptDbView, query, kind);
    if (!read) return undefined;
    const own = typeof stages === "function" ? stages() : stages;
    if (stagesReadAny(own, read.dropped)) return undefined;
    return { collection: this.db.collection(read.entry), pipeline: [...read.prefix, ...own] };
  }

  /**
   * Runs a read pipeline — through the pruned view read `pruned` when there
   * is one, on the bound collection otherwise. A view's own default
   * collation is the simple one, so the pruned read pins it: the entry
   * collection's default must not apply.
   */
  // oxlint-disable-next-line max-params
  private _readPipeline(
    query: DbQuery,
    stages: Document[],
    label: string,
    pruned: ReturnType<MongoAdapter["_viewRead"]>,
    options?: AggregateOptions,
  ): Promise<Document[]> {
    if (pruned) {
      this._log(`${label} (pruned view)`, pruned.pipeline);
      return wrapInvalidQuery(() =>
        pruned.collection
          .aggregate(pruned.pipeline, {
            ...options,
            collation: { locale: "simple" },
            ...this._getSessionOpts(),
          })
          .toArray(),
      );
    }
    this._log(label, stages);
    return wrapInvalidQuery(() =>
      this.collection.aggregate(stages, { ...options, ...this._readOpts(query) }).toArray(),
    );
  }

  /** A find over the pruned view read, or `undefined` when the stored view is read. */
  private _prunedFind(
    query: DbQuery,
    label: string,
    limit?: number,
  ): Promise<Array<Record<string, unknown>>> | undefined {
    const controls = limit ? { ...query.controls, $limit: limit } : query.controls;
    const pruned = this._viewRead(query, "rows", () => [
      ...mongoFilterStages(query.filter, this._filterOpts(query)),
      ...pageStages(controls, this._series !== undefined),
    ]);
    return (
      pruned &&
      this._readPipeline(query, pruned.pipeline, `aggregate (${label})`, pruned, {
        ...placedSortOptions(query.controls),
        ...boundedBatch(controls?.$limit),
      })
    );
  }

  /**
   * A find as an aggregation pipeline: its filter holds relational
   * predicates, or its `$sort` places NULL (`$nulls` — `find().sort()` cannot
   * express it; the placed sort is a blocking sort, so it may spill to disk).
   */
  private async _aggregateFind(
    query: DbQuery,
    label: string,
    limit?: number,
  ): Promise<Array<Record<string, unknown>>> {
    const controls = limit ? { ...query.controls, $limit: limit } : query.controls;
    const pipeline = [
      ...mongoFilterStages(query.filter, this._filterOpts(query)),
      ...pageStages(controls, this._series !== undefined),
    ];
    this._log(`aggregate (${label})`, pipeline);
    const opts = {
      ...placedSortOptions(query.controls),
      ...boundedBatch(controls?.$limit),
      ...this._readOpts(query),
    };
    return wrapInvalidQuery(() => this.collection.aggregate(pipeline, opts).toArray());
  }

  private _buildFindOptions(controls?: DbQuery["controls"]) {
    const opts: Record<string, any> = {};
    const projection = readProjection(controls, this._series !== undefined);
    if (projection) opts.projection = projection;
    if (!controls) {
      return opts;
    }
    if (controls.$sort) {
      opts.sort = controls.$sort;
    }
    if (controls.$limit) {
      opts.limit = controls.$limit;
      Object.assign(opts, boundedBatch(controls.$limit));
    }
    if (controls.$skip) {
      opts.skip = controls.$skip;
    }
    return opts;
  }

  /**
   * The collation a predicate-free read runs with: the loosest one of the
   * fields its filter — and the request's insights — name, `undefined` when
   * all are byte-wise.
   */
  private _operationCollate(query: DbQuery): TDbCollation | undefined {
    const fields = this._collateFields;
    if (!fields) return undefined;
    const names = [...computeInsights(query.filter).keys(), ...(query.insights?.keys() ?? [])];
    let operation: TDbCollation | undefined;
    for (const field of names) {
      const collate = fields.get(field)?.collate;
      if (collate === "unicode") return collate;
      operation ??= collate;
    }
    return operation;
  }

  /** {@link _operationCollate} as an operation option: nocase → strength 2, unicode → strength 1. */
  private _getCollationOpts(query: DbQuery): { collation: CollationOptions } | undefined {
    const collation = mongoCollationOf([this._operationCollate(query)]);
    return collation ? { collation } : undefined;
  }

  protected _addMongoIndexField(
    type: TPlainIndex["type"],
    name: string,
    field: string,
    weight?: number,
  ) {
    const key = mongoIndexKey(type, name);
    let index = this._mongoIndexes.get(key) as TPlainIndex | undefined;
    const value = type === "text" ? "text" : 1;
    if (index) {
      index.fields[field] = value;
    } else {
      index = { key, name, type, fields: { [field]: value }, weights: {} };
      this._mongoIndexes.set(key, index);
    }
    if (weight) {
      index.weights[field] = weight;
    }
  }

  protected _setSearchIndex(
    type: TSearchIndex["type"],
    name: string | undefined,
    definition: TMongoSearchIndexDefinition,
    meta?: {
      fuzzy?: { maxEdits: number };
      strategy?: TSearchIndex["strategy"];
      paths?: string[];
    },
  ): TSearchIndex {
    const key = mongoIndexKey(type, name || DEFAULT_INDEX_NAME);
    const index: TSearchIndex = {
      key,
      name: name || DEFAULT_INDEX_NAME,
      type,
      definition,
      fuzzy: meta?.fuzzy,
      strategy: meta?.strategy,
      paths: meta?.paths ?? (type === "search_text" ? [] : undefined),
    };
    this._mongoIndexes.set(key, index);
    return index;
  }

  /**
   * Adds (and merges, by mapping `type`) one or more Atlas field-type mappings to
   * a `search_text` index. Multiple annotations on the same field — e.g.
   * `@db.mongo.search.text` (string) plus `@db.mongo.search.autocomplete`
   * (autocomplete + string) — accumulate into a single multi-type mapping
   * instead of overwriting one another.
   */
  protected _addFieldToSearchIndex(
    type: TSearchIndex["type"],
    _name: string | undefined,
    fieldName: string,
    mappings: TSearchFieldMapping[],
  ) {
    const name = _name || DEFAULT_INDEX_NAME;
    let index = this._mongoIndexes.get(mongoIndexKey(type, name)) as TSearchIndex | undefined;
    if (!index && type === "search_text") {
      index = this._setSearchIndex(type, name, { mappings: { fields: {} } });
    }
    if (!index) {
      return;
    }
    if (index.paths && !index.paths.includes(fieldName)) index.paths.push(fieldName);
    const rootFields = index.definition.mappings!.fields!;
    // MongoDB's DocumentFieldMapper renames ONLY the top-level document key
    // (`@db.column`); nested object keys are stored as-is. Mirror that so the
    // Atlas mapping/query key matches the stored field — resolve the first
    // segment via columnMap, keep deeper segments (and the leaf) logical.
    const segments = fieldName.split(".");
    const topKey = this._table.columnMap.get(segments[0]) ?? segments[0];
    // Top-level field — plain key.
    if (segments.length === 1) {
      rootFields[topKey] = mergeFieldMappings(rootFields[topKey], mappings);
      return;
    }
    // Nested field — Atlas rejects a dotted mapping key, so build a container
    // node per parent segment: an array-of-objects parent → `embeddedDocuments`,
    // a single-object parent → `document`. The leaf carries the actual mappings.
    let cursor = rootFields;
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      // The logical path drives array detection (flatMap is keyed logically);
      // only the first segment's mapping KEY is physically renamed.
      prefix = joinPath(prefix, segment);
      const nodeType = isArrayPath(this._table.flatMap, prefix) ? "embeddedDocuments" : "document";
      cursor = this._descendSearchNode(cursor, i === 0 ? topKey : segment, nodeType, fieldName);
    }
    const leaf = segments[segments.length - 1];
    cursor[leaf] = mergeFieldMappings(cursor[leaf], mappings);
  }

  /**
   * Returns (creating if needed) the nested `fields` map of the container node
   * at `segment`, reusing a same-typed sibling node so multiple searchable
   * fields under one parent (e.g. `identity.name` + `identity.tagline`) merge
   * instead of clobbering.
   */
  private _descendSearchNode(
    fields: Record<string, TSearchFieldMapping | TSearchFieldMapping[]>,
    segment: string,
    nodeType: "document" | "embeddedDocuments",
    fullPath: string,
  ): Record<string, TSearchFieldMapping | TSearchFieldMapping[]> {
    const existing = fields[segment];
    if (
      existing &&
      !Array.isArray(existing) &&
      (existing.type === "document" || existing.type === "embeddedDocuments")
    ) {
      if (existing.type !== nodeType) {
        // A path cannot be both an array and a single object — would only happen
        // on an inconsistent schema. Keep the first shape and warn.
        this._log(
          `search index: conflicting container type for "${fullPath}" ` +
            `(${existing.type} vs ${nodeType}); keeping ${existing.type}`,
        );
      }
      existing.fields ??= {};
      return existing.fields;
    }
    if (existing) {
      // A leaf mapping already sits where a container is needed — pathological
      // (same path annotated as both a value and a parent). Warn and override.
      this._log(`search index: field "${segment}" used as both value and parent in "${fullPath}"`);
    }
    const node: TSearchFieldMapping = { type: nodeType, fields: {} };
    fields[segment] = node;
    return node.fields!;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * `allowDiskUse` for a read whose `$sort` places NULL (`$nulls`): the null
 * flags make it a blocking sort no index serves, so it may need to spill.
 */
function placedSortOptions(controls: DbQuery["controls"]): AggregateOptions | undefined {
  return hasNullsPlacement(controls) ? { allowDiskUse: true } : undefined;
}

/**
 * `$sort` → `$skip` → `$limit` → `$project` stages of a read's controls (a
 * `$nulls` placement adds its flags before the `$sort` and drops them after
 * `$limit` — see {@link sortStages}).
 */
function pageStages(controls: DbQuery["controls"], series: boolean): Document[] {
  const projection = readProjection(controls, series);
  const project = projection ? [{ $project: projection }] : [];
  if (!controls) {
    return project;
  }
  const { stages, cleanup } = sortStages(controls);
  if (controls.$skip) {
    stages.push({ $skip: controls.$skip });
  }
  if (typeof controls.$limit === "number") {
    stages.push(limitStage(controls.$limit));
  }
  if (cleanup) stages.push(cleanup);
  return [...stages, ...project];
}

/**
 * Normalizes a declared `fuzzy` arg (`0-2`) into the query-time metadata Atlas
 * accepts. Atlas only honors an edit distance of `1` or `2`; `0`/undefined means
 * "no fuzzy", returned as `undefined` so no `fuzzy` clause is ever emitted.
 */
function normalizeSearchFuzzy(fuzzy?: number): { maxEdits: number } | undefined {
  return fuzzy === 1 || fuzzy === 2 ? { maxEdits: fuzzy } : undefined;
}

/** Narrows the declared `strategy` arg to a known value (undefined → query layer defaults to "compound"). */
function normalizeSearchStrategy(strategy?: string): TSearchIndex["strategy"] | undefined {
  return strategy === "compound" || strategy === "autocomplete" || strategy === "text"
    ? strategy
    : undefined;
}

/**
 * Merges incoming Atlas field-type mappings into a field's existing mapping,
 * keyed by `type` (a later mapping of the same type replaces the earlier one).
 * Collapses to a single object when one type remains, else an array (Atlas's
 * multi-type field form).
 */
function mergeFieldMappings(
  existing: TSearchFieldMapping | TSearchFieldMapping[] | undefined,
  incoming: TSearchFieldMapping[],
): TSearchFieldMapping | TSearchFieldMapping[] {
  const byType = new Map<string, TSearchFieldMapping>();
  const order: string[] = [];
  const add = (m: TSearchFieldMapping) => {
    if (!byType.has(m.type)) order.push(m.type);
    byType.set(m.type, m);
  };
  if (Array.isArray(existing)) existing.forEach(add);
  else if (existing) add(existing);
  incoming.forEach(add);
  const merged = order.map((t) => byType.get(t)!);
  return merged.length === 1 ? merged[0] : merged;
}

/**
 * Builds a MongoDB update document from a data object that may contain
 * field ops (`{ $inc: N }`, `{ $dec: N }`, `{ $mul: N }`).
 * Regular fields go into `$set`, ops go into `$inc` / `$mul`. When
 * `versionColumn` is supplied, an auto-bump (`$inc: { <col>: 1 }`) is merged
 * in so versioned tables increment monotonically on every successful update.
 */
function buildMongoUpdateDoc(
  data: Record<string, unknown>,
  ops?: TFieldOps,
  versionColumn?: string,
): Record<string, unknown> {
  const updateDoc: Record<string, unknown> = {};
  let hasData = false;
  for (const _ in data) {
    hasData = true;
    break;
  }
  if (hasData) updateDoc.$set = data;
  // Clone ops.inc so we can safely merge the auto-bump without mutating the caller's object.
  if (ops?.inc || versionColumn !== undefined) {
    const inc: Record<string, number> = { ...ops?.inc };
    if (versionColumn !== undefined) {
      // Step 2's patch decomposer already rejects $inc on the version column;
      // overwrite defensively so any future leak still produces +1 (never +N).
      inc[versionColumn] = 1;
    }
    updateDoc.$inc = inc;
  }
  if (ops?.mul) updateDoc.$mul = ops.mul;
  return updateDoc;
}

/** {@link buildMongoUpdateDoc} as a pipeline: a field op reads `null` as `0`. */
function buildMongoUpdatePipeline(
  data: Record<string, unknown>,
  ops: TFieldOps,
  versionColumn?: string,
): Document[] {
  const set: Record<string, unknown> = {};
  // `$literal`: a stored value is data, never an expression
  for (const field in data) set[field] = { $literal: data[field] };
  for (const field in ops.inc) set[field] = incExpr(field, ops.inc[field]!);
  for (const field in ops.mul) set[field] = mulExpr(field, ops.mul[field]!);
  if (versionColumn !== undefined) set[versionColumn] = incExpr(versionColumn, 1);
  return [{ $set: set }];
}

/** `paths` by their first segment, each with what follows it (none: the path is that segment). */
function byTopLevel(paths: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const path of paths) {
    const dot = path.indexOf(".");
    const top = dot === -1 ? path : path.slice(0, dot);
    const below = out.get(top) ?? [];
    if (dot !== -1) below.push(path.slice(dot + 1));
    out.set(top, below);
  }
  return out;
}

/**
 * The expression of the object a replace writes at `at`: `value` plus the
 * stored values of the paths `keep` below it.
 */
function keptIn(value: Document, at: string, keep: readonly string[]): Document {
  const kept: Document = {};
  for (const [key, below] of byTopLevel(keep)) {
    const path = `${at}.${key}`;
    kept[key] = below.length > 0 ? keptIn(value[key], path, below) : `$${path}`;
  }
  return { $mergeObjects: [{ $literal: value }, kept] };
}

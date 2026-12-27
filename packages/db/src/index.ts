export { AtscriptDbReadable, parseDefaultLiteral, resolveDesignType } from "./table/db-readable";
export { DEFAULT_DB_SPACE } from "./shared/consts";
export { DB_FULLTEXT_LANGUAGES, DB_FULLTEXT_MATCH_MODES } from "./shared/fulltext-options";
export { TableMetadata } from "./table/table-metadata";
export { FieldMappingStrategy, DocumentFieldMapper } from "./strategies/field-mapping";
export type { TReadControls } from "./strategies/field-mapping";
// Amounts of money (`@db.amount.*`): what a field says, and the digits of a currency
export { amountOf, currencyDigits } from "./shared/amount";
export type { TAmount } from "./shared/amount";
// Exact kinds (`decimal`, `long`): canonical long text, value identity and order,
// and the core's per-cell read / write steps (for adapters that decode engine objects);
// `toDecimalString`: a decimal as read from storage → its decimal string;
// `numericToNumber`: a `number` read as engine text / a bigint → a JS number
export {
  canonicalLong,
  compareExact,
  exactKey,
  exactKindOf,
  numericToNumber,
  readDecimal,
  readLong,
  toDecimalString,
  writeDecimal,
  writeLong,
} from "./shared/exact";
export type { TExactKind } from "./shared/exact";
export { aliasKinds, fieldKind } from "./query/aggregate-fns";
export { holdsSeriesTime } from "./shared/time-series";
export type { TDbTimeSeries } from "./shared/time-series";
export type { TAliasKind } from "./query/aggregate-fns";
export type { TNestedFormatter } from "./table/table-metadata";
export { RelationalFieldMapper } from "./strategies/relational-field-mapper";
export { IntegrityStrategy, NativeIntegrity } from "./strategies/integrity";
export { ApplicationIntegrity } from "./strategies/application-integrity";
export {
  DbError,
  CasExhaustedError,
  CasMismatchError,
  bucketTimeZoneUnavailable,
  isConflict,
  isRetryableDbError,
  aggregateFailure,
  aggregateExpressionsNotSupported,
  unknownWithRelation,
  constraintViolation,
  ruleViolation,
} from "./db-error";
export type { DbErrorCode, TDbErrorEntry, TDbErrorEntryCode, TDbConstraintHint } from "./db-error";
export { DbEncryption } from "./encryption";
export type { TDbEncryptionOptions } from "./encryption";
export { assertGeoPoint, guardFilter, guardQuery, guardAggregate } from "./query/query-guards";
export { isGeoPointType, isGeoIndexableType } from "./table/table-metadata";
export type { TPathPresence } from "./shared/union-shape";
export { withOptimisticRetry } from "./with-optimistic-retry";
export type { WithOptimisticRetryOptions } from "./with-optimistic-retry";
// ── Shared validator entry (used by both server and @atscript/db-client) ────
export {
  createDbValidatorPlugin,
  DB_VALIDATOR_MESSAGES,
  DB_ERROR_MESSAGES,
  buildDbValidator,
  dbValidatorOptions,
  normalizeWritePayload,
  buildValidationContext,
  isNavRelation,
  forceNavNonOptional,
  isDbFieldOp,
  getKeyProps,
  $inc,
  $dec,
  $mul,
  $cas,
  $replace,
  $insert,
  $upsert,
  $update,
  $remove,
  SERVER_STAMPED_ON_UPDATE_KEYS,
  isServerStampedOnUpdate,
  DEFAULTED_ON_INSERT_KEYS,
  isDefaultedOnInsert,
  WRITABLE_KEYS,
  writableIn,
} from "./validator";
export type {
  DbValidationContext,
  TDbValidatorErrorCode,
  TDbErrorMessageCode,
  ValidatorMode,
  ValidationContext,
  TDbFieldOp,
  TDbCas,
  TDbVersion,
  TArrayPatch,
  TDbPatch,
} from "./validator";

// ── Server-only ops (not in ./validator) ────────────────────────────────────
export { getDbFieldOp, separateFieldOps, separateCas, reconcileCas } from "./ops";
export type { TFieldOps } from "./ops";
export { isPlainObject, isEmptyObject, getPath, deletePath, stableJson } from "./shared/object";
export { uniqueKeyTuple } from "./shared/keys";
// ── Physical index names (engines without per-table index names) ─────────────
export { tableIndexName } from "./shared/index-name";
// ── Path ancestry, index-not-found messages ──────────────────────────────────
export { selfOrAncestor, siblingPath } from "./shared/object";
export {
  searchIndexNotFoundMessage,
  searchIndexNotFound,
  vectorIndexNotFoundMessage,
  vectorIndexNotFound,
  geoIndexNotFoundMessage,
} from "./shared/index-messages";

// ── Search terms, fulltext indexes ───────────────────────────────────────────
export {
  INTEGER_REGEX_OP,
  searchTermGroups,
  searchTermPhrase,
  searchTermFlat,
  searchTermInteger,
  searchTermIntegerRanges,
  splitFulltextFields,
  describeFulltext,
  defaultFulltextIndex,
} from "./shared/search-term";
// ── Fulltext index resolution, `$with` nesting, union shape ──────────────────
export { findSearchIndex, resolveFulltextIndex } from "./shared/search-term";
// ── Search snippets ($snippet): the markers adapters ask their engine for, the window rule ──
export {
  SNIPPET_CUT,
  SNIPPET_HIT_END,
  SNIPPET_HIT_START,
  clipSnippet,
  parseSnippet,
} from "./shared/snippet";
export { nestDottedWith } from "./shared/with-nesting";
export { soleUnionMember } from "./shared/union-shape";
// ── Stored object type, search member kind ───────────────────────────────────
export { isStoredByField, storedObjectType } from "./shared/union-shape";
export { searchMemberKind, searchPrefixBounds } from "./shared/search-fields";
export type { TSearchMemberKind } from "./shared/search-fields";

export type { DbResponse } from "./table/db-readable";
// The aggregate typing `aggregate()` checks a query and types its rows by (the db-client's too)
export type {
  AggregateCheck,
  AggregateControlsCheck,
  AggregateOwn,
  AggregateRows,
  // The controls `aggregate()` takes (uniqu's, and a grouped `$search` / `$index`)
  DbAggregateControls,
} from "./query/aggregate-types";
export { AtscriptDbTable } from "./table/db-table";
export type { MutationFilter } from "./table/db-table";
export { AtscriptDbView, isAtscriptDbView } from "./table/db-view";
// A managed view's entry type, a `@db.view.writable` view's own (read-only) fields
export { viewEntryType, writableViewReadOnlyFields } from "./shared/view-entry";
// The inputs of a `@db.compute.host` field from its metadata value
export { hostComputeInputs } from "./query/host-select";
export type { TViewColumnMapping, TViewJsonType } from "./table/db-view";
export type { TViewPick } from "./table/view-source";
// ── View read pruning ────────────────────────────────────────────────────────
export type { TViewReadPlan } from "./table/view-read-plan";
export { queryReadColumns } from "./query/read-columns";
export type { TReadColumnsKind } from "./query/read-columns";
export {
  BaseDbAdapter,
  ALL_BUCKET_UNITS,
  ALL_VIEW_CAPABILITIES,
  ALL_ISOLATION_LEVELS,
} from "./base-adapter";
export type { TViewCapability, TIndexDiffOptions, TForeignKeyDiffOptions } from "./base-adapter";
export { isColumnTypeChanged } from "./schema/column-diff";
export { fkColumns, fkKey } from "./schema/fk-diff";
export { ALL_AGGREGATE_FNS } from "./query/aggregate-fns";
export { DbSpace } from "./table/db-space";
// ── The owner of a row (`@db.table.ownedBy`) ─────────────────────────────────
export { DbOwnerSpace } from "./table/owner-space";
export { ownershipOf } from "./table/ownership";
export type { TOwnerField, TOwnership } from "./table/ownership";
export type {
  OwnedDbTable,
  OwnedDbView,
  OwnerKeyOf,
  OwnerOf,
  TDbOwner,
  TOwnedType,
} from "./owner-types";
export type { TAdapterFactory, TDbSpaceOptions } from "./table/db-space";
export { UniquSelect, aggregateColumns } from "./query/uniqu-select";
export type { TExprAggregate, TFirstLast, TRowOrderKey } from "./query/uniqu-select";
export { decomposePatch, assertNoVersionWrites } from "./patch/patch-decomposer";
export { isVersionExemptPatch } from "./patch/version-exempt";
export {
  translateQueryTree,
  isFieldRef,
  evaluateExpr,
  assertExprArity,
  assertExprTreeArity,
} from "./query/query-tree";
export { isViewType, tableNameOf } from "./rel/relation-helpers";
// ── Alias targets, entity types, view plan and query tree types ──────────────
export { aliasTargetOf } from "./shared/alias-target";
export { isDbEntityType } from "./table/db-entity";
export type {
  TViewPlan,
  TViewJoin,
  AtscriptQueryNode,
  AtscriptQueryFieldRef,
  AtscriptQueryComparison,
  AtscriptRef,
  AtscriptExprNode,
  AtscriptOrderItem,
} from "./query/query-tree";
// ── The `/meta` type (browser-safe, also `@atscript/db/meta`) ────────────────
export {
  metaSerializeOptions,
  serializeMetaType,
  applyTerminalRefs,
  resolveTerminalRef,
  resolveProp,
  planHostSelect,
} from "./meta";
export type {
  TTerminalRef,
  THostSelectSource,
  THostSelectPlan,
  THostComputeContext,
  THostComputeFn,
} from "./meta";
export type {
  DbQuery,
  DbControls,
  TResolvedWith,
  TResolvedSnippet,
  TDbSnippetPart,
  DbSnippetRow,
  FilterExpr,
  FieldOpsFor,
  NullsPlacement,
  UniqueryControls,
  Uniquery,
  TDbInsertResult,
  TDbInsertManyResult,
  TDbInsertIgnoreResult,
  TDbInsertManyIgnoreResult,
  TDbInsertIgnoreSlot,
  TDbInsertIgnoreOptions,
  TInsertOptions,
  TInsertOneOptions,
  TDbUpdateResult,
  TDbUpdateOptions,
  TDbReplaceOptions,
  TDbNativePatchItem,
  TDbWriteLimit,
  TDbDeleteManyOptions,
  TBulkWriteOptions,
  TDbDeleteResult,
  TDbIndex,
  TValidateRowsError,
  TDbIndexField,
  TDbIntegerRange,
  TDbDefaultValue,
  TIdDescriptor,
  TIdentification,
  TDbFieldMeta,
  TDerivedColumn,
  TDerivedChangeReason,
  TValueFormatterPair,
  TDbStorageType,
  TDbIndexType,
  TDbFulltextLanguage,
  TDbFulltextMatch,
  TDbCollation,
  TDbDefaultFn,
  TDbForeignKey,
  TDbReferentialAction,
  TDbRelation,
  TSearchIndexInfo,
  TDbEmptyValues,
  TDbOffline,
  TMetaResponse,
  TRelationInfo,
  TFieldMeta,
  TDbActionInfo,
  TDbAvailableActions,
  TDbActionTargetSummary,
  TDbActionLevel,
  TDbActionIntent,
  TDbActionProcessor,
  TCrudOp,
  TCrudPermissions,
  TExistingColumn,
  TExistingTableOption,
  TColumnDiff,
  TJsonCopyTarget,
  TTableOptionDiff,
  TSyncColumnResult,
  // Schema sync primitives
  TPrimaryKeyChange,
  TExistingForeignKey,
  TReferencingForeignKey,
  TDbObjectKind,
  TEnsureTableOptions,
  TSyncChanges,
  TSyncIndexesOptions,
  TIndexChange,
  TForeignKeyChange,
  TTableResolver,
  TWriteTableResolver,
  AtscriptDbWritable,
  TCascadeTarget,
  TCascadeResolver,
  TFkLookupResolver,
  TFkLookupTarget,
  TMetadataOverrides,
  WithRelation,
  TypedWithRelation,
  FlatOf,
  PrimaryKeyOf,
  OwnPropsOf,
  NavPropsOf,
  AggregateExpr,
  AggregateFn,
  AggregateControls,
  AggregateQuery,
  AggregateResult,
  AggregateStage,
  DecimalText,
  NestedAggregateControls,
  NestedAggregateQuery,
  NestedAggregateResult,
  StageRow,
  ValidNested,
  DbInsert,
  DbPatch,
  TDbArrayOps,
  DbRow,
  DbRowKey,
  VersionKeyOf,
  TDbWriteAction,
  TDbWriteGuardContext,
  TDbRemoveGuardContext,
  TDbWriteGuard,
  TDbWriteCheck,
  TDbWriteCheckContext,
  TDbRemoveGuard,
  TWriteOptions,
  TDeleteOptions,
  TIdResolveOptions,
  TRowResolveOptions,
  TTouchManyOptions,
  TDbLockMode,
  TDbLockWait,
  TDbReadLock,
  TReadLockOptions,
  // The controls / query of a typed read (the db-client's `ReadControls` build on them)
  DbReadControls,
  DbRowControls,
  DbWithRelation,
  DbReadQuery,
  FilterFields,
  TDbIsolationLevel,
  TTransactionOptions,
} from "./types";
export type { TGenericLogger } from "./logger";
export { NoopLogger } from "./logger";
export { createFailureCollector, createChangeRecorder } from "./shared/failure-collector";

// Re-export walker utilities from @uniqu/core for adapter implementations
export { walkFilter, isPrimitive, computeInsights } from "@uniqu/core";
export type { FilterVisitor } from "@uniqu/core";

// ── Relational filter predicates ($some / $none) ─────────────
export { isRelationOp, RELATION_OPS } from "@uniqu/core";
// Text form of an arithmetic `$expr` (`"a*2 + b"` → node tree), for aggregate
// `$select` entries built in code.
export { parseArith } from "./query/parse-arith";
export type { ArithExpr } from "@uniqu/core";
export type { RelationOp } from "@uniqu/core";
export {
  ResolvedRelationFilter,
  isResolvedRelationFilter,
  containsRelationFilter,
  forEachResolvedRelation,
  hasRelationOp,
  relationStaticFilter,
  andFilters,
  REL_FILTER_MAX_DEPTH,
  REL_FILTER_MAX_NODES,
} from "./query/relation-filter";
export type {
  ResolvedKeyRelationFilter,
  ResolvedStoreRelationFilter,
  TRelationFilterTable,
  TRelationFilterJunction,
  TRelationStaticFilter,
} from "./query/relation-filter";

// ── Query path guard + nullable typing ──────────────────────
export {
  guardPath,
  guardPaths,
  sortFieldNames,
  collectQueryPaths,
  classifyQueryPath,
  checkHavingKeys,
  checkSortKeys,
  unsupportedOperatorMessage,
  canFilterLeaf,
  narrowerFilterOps,
  listedFilterOps,
  unlistedFilterOp,
  unlistedOpReason,
  acceptedOperatorsHint,
  bucketSourceVerdict,
  groupSourceVerdict,
  ADAPTER_FILTER_REASON,
  ENCRYPTED_REASON,
} from "./query/query-guards";
export type {
  TQueryPathOp,
  TGuardedQuery,
  TQueryPathRefs,
  TFilterPredicate,
  TFilterRef,
  TQueryPathKind,
  TQueryPathSource,
  TBucketSourceVerdict,
  TBucketSourceTable,
  TGroupSourceVerdict,
} from "./query/query-guards";
export { findAncestorInSet } from "./table/table-metadata";

// ── Calendar buckets ─────────────────────────────────────────
export {
  normalizeComputedSelect,
  resolveCalendarBuckets,
  isBucketableField,
  isJsonValueField,
  jsonValueAncestor,
} from "./query/buckets";
export type { TResolvedBucket, TBucketFieldSource } from "./query/buckets";
export { numericOperandProblem } from "./query/aggregate-expr";
// ── Two-level aggregates, aggregate controls ─────────────────
export {
  AGGREGATE_CONTROLS,
  checkAggregateControls,
  holdsNumbers,
  resolveNestedOrThrow,
} from "./query/nested-aggregate";
export type {
  BucketExpr,
  BucketUnit,
  WeekStart,
  CalendarBucketLabel,
  ComputedExpr,
  ResolvedBucket,
} from "./agg";
export type { NullableOptional } from "./types";

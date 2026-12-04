export { AtscriptDbReadable, parseDefaultLiteral, resolveDesignType } from "./table/db-readable";
export { DEFAULT_DB_SPACE } from "./shared/consts";
export { DB_FULLTEXT_LANGUAGES, DB_FULLTEXT_MATCH_MODES } from "./shared/fulltext-options";
export { TableMetadata } from "./table/table-metadata";
export { FieldMappingStrategy, DocumentFieldMapper } from "./strategies/field-mapping";
export type { TReadControls } from "./strategies/field-mapping";
// Exact kinds (`decimal`, `long`; since 0.1.209): canonical long text, value identity and order,
// and the core's per-cell read / write steps (for adapters that decode engine objects);
// `toDecimalString` (since 0.1.207): a decimal as read from storage → its decimal string;
// `numericToNumber` (since 0.1.209): a `number` read as engine text / a bigint → a JS number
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
// ── Since 0.1.143 ────────────────────────────────────────────────────────────
export { selfOrAncestor } from "./shared/object";
export {
  searchIndexNotFoundMessage,
  vectorIndexNotFoundMessage,
  geoIndexNotFoundMessage,
} from "./shared/index-messages";

// ── Since 0.1.150 ────────────────────────────────────────────────────────────
export {
  INTEGER_REGEX_OP,
  searchTermInteger,
  splitFulltextFields,
  describeFulltext,
  defaultFulltextIndex,
} from "./shared/search-term";
// ── Since 0.1.165 ────────────────────────────────────────────────────────────
export { resolveFulltextIndex } from "./shared/search-term";
export { nestDottedWith } from "./shared/with-nesting";
export { soleUnionMember } from "./shared/union-shape";
// ── Since 0.1.184 ────────────────────────────────────────────────────────────
export { storedObjectType } from "./shared/union-shape";
export { searchMemberKind } from "./shared/search-fields";
export type { TSearchMemberKind } from "./shared/search-fields";

export type { DbResponse } from "./table/db-readable";
// Since 0.1.207: the aggregate typing `aggregate()` checks a query and types its rows by (the db-client's too)
export type {
  AggregateCheck,
  AggregateControlsCheck,
  AggregateOwn,
  AggregateRows,
  // Since 0.1.213: the controls `aggregate()` takes (uniqu's, and a grouped `$search` / `$index`)
  DbAggregateControls,
} from "./query/aggregate-types";
export { AtscriptDbTable } from "./table/db-table";
export type { MutationFilter } from "./table/db-table";
export { AtscriptDbView, isAtscriptDbView } from "./table/db-view";
// Since 0.1.205: a managed view's entry type, a `@db.view.writable` view's own (read-only) fields
export { viewEntryType, writableViewReadOnlyFields } from "./shared/view-entry";
// Since 0.1.207: the inputs of a `@db.compute.host` field from its metadata value
export { hostComputeInputs } from "./query/host-select";
export type { TViewColumnMapping, TViewJsonType } from "./table/db-view";
// ── Since 0.1.153: view read pruning ─────────────────────────────────────────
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
// ── Since 0.1.141 ────────────────────────────────────────────────────────────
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
// ── Since 0.1.197: the `/meta` type (browser-safe, also `@atscript/db/meta`) ──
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
  TDbWriteLimit,
  TDbDeleteManyOptions,
  TBulkWriteOptions,
  TDbDeleteResult,
  TDbIndex,
  TValidateRowsError,
  TDbIndexField,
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
  // Schema sync primitives (since 0.1.128)
  TPrimaryKeyChange,
  TExistingForeignKey,
  TReferencingForeignKey,
  TDbObjectKind,
  TEnsureTableOptions,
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
  // Since 0.1.213: the controls / query of a typed read (the db-client's `ReadControls` build on them)
  DbReadControls,
  DbReadQuery,
  TDbIsolationLevel,
  TTransactionOptions,
} from "./types";
export type { TGenericLogger } from "./logger";
export { NoopLogger } from "./logger";
export { createFailureCollector, createChangeRecorder } from "./shared/failure-collector";

// Re-export walker utilities from @uniqu/core for adapter implementations
export { walkFilter, isPrimitive, computeInsights } from "@uniqu/core";
export type { FilterVisitor } from "@uniqu/core";

// ── Relational filter predicates ($some / $none, since 0.1.147) ─────────────
export { isRelationOp, RELATION_OPS } from "@uniqu/core";
// Text form of an arithmetic `$expr` (`"a*2 + b"` → node tree), for aggregate
// `$select` entries built in code (since 0.1.168).
export { parseArith } from "@uniqu/core";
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

// ── Query path guard + nullable typing (since 0.1.128) ──────────────────────
export {
  guardPath,
  guardPaths,
  sortFieldNames,
  collectQueryPaths,
  classifyQueryPath,
  checkHavingKeys,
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

// ── Calendar buckets (since 0.1.132) ─────────────────────────────────────────
export {
  normalizeComputedSelect,
  resolveCalendarBuckets,
  isBucketableField,
  isJsonValueField,
  jsonValueAncestor,
} from "./query/buckets";
export type { TResolvedBucket, TBucketFieldSource } from "./query/buckets";
export { numericOperandProblem } from "./query/aggregate-expr";
// ── Two-level aggregates, aggregate controls (since 0.1.168) ─────────────────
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

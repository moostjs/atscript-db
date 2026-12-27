export {
  Client,
  actionIdentifier,
  encodeNavigateId,
  formatIdentifier,
  formatIdentifierField,
} from "./client";
// The types `Client`'s signatures name, for `ClientLike` implementers.
export type { ReadRow, InsertedRow, SingleInsertOf } from "./client";
// The aggregate typing, shared with the server's `aggregate()` (from @atscript/db).
export type {
  AggregateCheck,
  AggregateControlsCheck,
  AggregateRows,
  DbAggregateControls,
} from "@atscript/db";
export { offlineInfo } from "./offline-info";
export type { OfflineInfo } from "./offline-info";
export { MetaStore, clearMetaStore, defaultMetaStore } from "./meta-store";
export type { MetaStoreOptions } from "./meta-store";
export {
  ClientError,
  ActionNotFoundError,
  ActionUnsupportedError,
  ActionDisabledError,
  ActionTargetError,
  VersionMismatchError,
  TransportError,
  // A value export (the same class `/validator` exports).
  ClientValidationError,
} from "./client-error";
export type {
  ActionDisabledErrorBody,
  ActionTargetErrorBody,
  VersionMismatchErrorBody,
} from "./client-error";

// Re-exported from @atscript/db so consumers building UIs over /meta have a
// single import point for the action + CRUD permission wire types.
export type {
  TDbActionInfo,
  TDbActionTargetSummary,
  TDbAvailableActions,
  TDbActionLevel,
  TDbActionIntent,
  TDbActionProcessor,
  TCrudOp,
  TCrudPermissions,
  // A `$snippet` excerpt's parts (`query()` / `pages()` rows with `$snippet`)
  TDbSnippetPart,
} from "@atscript/db";
export type {
  ClientLike,
  ClientOptions,
  OfflineAnswer,
  OfflineRead,
  OfflineStoreLike,
  MetaResponse,
  PageResult,
  SearchIndexInfo,
  RelationInfo,
  FieldMeta,
  ServerError,
  AtscriptClientShape,
  DataOf,
  ResponseDataOf,
  OwnOf,
  NavOf,
  IdOf,
  WriteOf,
  ClientResponse,
  ReadControls,
  ReadQuery,
  InsertOf,
  PatchOf,
  RowOf,
  TClientCallOptions,
  TDbQueryTarget,
  // Re-exported from @atscript/db
  DbInsert,
  DbPatch,
  DbRow,
  TDbInsertResult,
  TDbInsertManyResult,
  TDbInsertIgnoreResult,
  TDbInsertManyIgnoreResult,
  TDbUpdateResult,
  TDbDeleteResult,
  // Re-exported from @uniqu/core
  FilterExpr,
  UniqueryControls,
  Uniquery,
  AggregateQuery,
  AggregateResult,
  BucketExpr,
  BucketUnit,
  CalendarBucketLabel,
  TypedWithRelation,
  ValidGroupBy,
  ValidAggSort,
  WeekStart,
  AggregateStage,
  NestedAggregateQuery,
  NestedAggregateResult,
  DecimalText,
  StageRow,
  ValidNested,
  AggregateControls,
  NestedAggregateControls,
  UniqueryInsights,
  ValidControls,
} from "./types";

// Calendar-bucket label helpers (from @uniqu/core): list or step through
// `YYYY-MM-DD` (hour: `YYYY-MM-DDTHH:00`) labels to fill empty buckets, or turn
// a label into its first instant for a time axis.
export { bucketSeries, nextBucketLabel, bucketStartInstant } from "@uniqu/core";
export type { BucketSeriesOptions, NextBucketOptions } from "@uniqu/core";

// Re-exported from @atscript/typescript for convenience
export type { TSerializedAnnotatedType } from "@atscript/typescript/utils";

// Re-export validation types (runtime exports live in @atscript/db-client/validator)
export type { ClientValidator, ClientValidatorOptions, ValidatorMode } from "./validator";

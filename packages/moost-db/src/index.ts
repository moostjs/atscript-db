export * from "./as-readable.controller";
export * from "./as-db-readable.controller";
export * from "./as-db.controller";
export * from "./as-value-help.controller";
export * from "./as-json-value-help.controller";
export * from "./decorators";
export * from "./db-space-registry";
export * from "./assert-exposed";
export { stableMeta } from "./meta/meta-cache";
export { getDbEndpoint } from "./db-endpoint";
export { ALL_OWNERS, type TAllOwners, type TRequestOwner } from "./row-owner";
export * from "./validation-interceptor";
export * from "./actions";
export {
  type AtscriptDbMate,
  type AtscriptDbMeta,
  type AtscriptDbParamsMeta,
  type TReadableBindingMeta,
  getAtscriptDbMate,
} from "./mate";

export { QUERY_CONTROLS, PAGES_CONTROLS, ONE_CONTROLS } from "./permissions/crud-controls";
export { DB_CRUD_HANDLERS, VALUE_HELP_CRUD_HANDLERS } from "./permissions/crud-handlers";

// Re-export the action + permission types from @atscript/db so consumers can
// import them from `@atscript/moost-db` in a single line.
export type {
  TDbActionInfo,
  TDbActionTargetSummary,
  TDbAvailableActions,
  TDbActionLevel,
  TDbActionIntent,
  TDbActionProcessor,
  TCrudOp,
  TCrudPermissions,
} from "@atscript/db";

// ── Capability index + terminal refs ────────────────────────
export {
  FieldCapabilityIndex,
  type TFieldCapability,
  type TCapabilityReadable,
  type TCapabilityVerdict,
  type TGateOp,
} from "./meta/field-capabilities";
// Terminal refs live in the core (`@atscript/db/meta`, browser-safe).
export { applyTerminalRefs, resolveTerminalRef, resolveProp } from "@atscript/db";
export type { TTerminalRef } from "@atscript/db";
// The structural query walker and its op / refs types live in the core (one
// walker for the HTTP gate and the core backstop) — re-exported for convenience.
export { collectQueryPaths } from "@atscript/db";
export type { TQueryPathOp, TQueryPathRefs } from "@atscript/db";
export {
  badRequest,
  errorEnvelope,
  MOOST_DB_MESSAGES,
  notFoundError,
  unknownFieldError,
  unknownRelationError,
  validatorErrorToHttp,
  versionMismatchError,
} from "./http-errors";
// HTTP client budget for relational predicates and `$with` nesting.
export {
  REL_FILTER_CLIENT_MAX_DEPTH,
  REL_FILTER_CLIENT_MAX_NODES,
  WITH_CLIENT_MAX_DEPTH,
} from "./relation-predicates";
export type { TBadRequestOptions, THttpErrorEntry, TMoostDbErrorCode } from "./http-errors";

// Validated-stage guard contexts for `AsDbController.guardWrite` / `guardRemove`
// and the post-write `checkWrite` context —
// re-exported so controllers need a single import.
export type {
  TDbWriteAction,
  TDbWriteGuardContext,
  TDbRemoveGuardContext,
  TDbWriteCheckContext,
} from "@atscript/db";

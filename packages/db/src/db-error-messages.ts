import type { AggregateIssueCode, NestedIssueCode } from "@uniqu/core";

import type { DbErrorCode, TDbErrorEntryCode } from "./db-error";

/** `DbError` codes whose templates are in moost-db's `MOOST_DB_MESSAGES`, which its own answers use too. */
type TCodeOfMoostDb =
  | "NOT_FOUND"
  | "INVALID_QUERY"
  | "NOT_SUPPORTED"
  | "INSERT_ONLY"
  | "SCHEMA_MISMATCH"
  | "STORE_FAILED"
  | "STORE_TIMEOUT"
  | "STORE_THROTTLED";

/** Every code a `DbError` or one of its entries has a template for here — a new code without one does not compile. */
type TCode =
  | Exclude<DbErrorCode, TCodeOfMoostDb>
  | TDbErrorEntryCode
  | AggregateIssueCode
  | NestedIssueCode;

/**
 * English templates of the codes a `DbError` and its entries carry, by code —
 * all but the ones in moost-db's `MOOST_DB_MESSAGES`. An error's `message` is
 * often more detailed; the template is the wording to translate from. Only
 * the template of an entry code names params: moost-db answers a `DbError`'s
 * own code without any.
 */
export const DB_ERROR_MESSAGES = /* @__PURE__ */ Object.freeze({
  // ── Entries of a refused write ──
  /** A unique key or the primary key already holds the value. `{ index, fields }`. */
  UNIQUE: "Value must be unique",
  /** A foreign key names a row that does not exist. `{ fields, target }`. */
  FK_MISSING: "References a non-existent record",
  /** Referencing rows block a delete or the change of a key. `{ table, referencedBy, fields }`. */
  FK_RESTRICT: 'Records of "{table}" are referenced by other records',

  // ── Refused writes ──
  /** A unique key is taken, referencing rows block a delete, or the row changed during the write. */
  CONFLICT: "The write conflicts with the stored data",
  /** A foreign key names no row, or a key other rows reference would change. */
  FK_VIOLATION: "The write breaks a reference between records",
  /** A trigger, a CHECK constraint or a document validator of the database refused the write. */
  RULE_VIOLATION: "A rule of the database refused the write",
  /** A delete cascades through too many levels. */
  CASCADE_CYCLE: "The delete cascades through too many levels",
  /** A nested write is deeper than `@db.depth.limit` allows. */
  DEPTH_EXCEEDED: "The nested data is too deep",
  /** The payload sets the `@db.column.version` column. */
  VERSION_COLUMN_WRITE: "The version of a record cannot be written directly",
  /** A field this kind of write may not set. Its entries carry `{ field, write }`, the error does not. */
  FIELD_NOT_WRITABLE: "The field cannot be set by this write",
  /** A write names another owner than the rows it may write have (`@db.table.ownedBy`). */
  OWNER_MISMATCH: "The record belongs to another owner",
  /** `withOptimisticRetry` ran out of attempts. */
  CAS_EXHAUSTED: "The record kept changing during the write",
  /** `touchMany`: a row is stale or missing. */
  CAS_MISMATCH: "Some of the records were changed or removed by someone else",
  /** The adapter has no conflict-ignoring insert. */
  ON_CONFLICT_NOT_SUPPORTED: "Skipping existing records is not supported by this adapter",

  // ── Contention and availability ──
  /** The transaction was chosen as a deadlock victim. */
  DEADLOCK: "The data is being changed by someone else — try again",
  /** A lock was not granted in time. */
  LOCK_TIMEOUT: "The data is locked by someone else — try again",
  /** The transaction could not be serialized with the ones running beside it. */
  SERIALIZATION_FAILURE: "The data was changed by someone else meanwhile — try again",
  /** SQLite: waited too long for the open transaction to end. */
  TX_WAIT_TIMEOUT: "The database is busy — try again later",
  /** The `DbSpace` was closed. */
  SPACE_CLOSED: "The DbSpace is closed; table and view handles can no longer be used",
  /** The adapter cannot lock rows on read. */
  LOCK_NOT_SUPPORTED: "Locking reads are not supported by this adapter",
  /** The adapter cannot run the requested isolation level. */
  ISOLATION_NOT_SUPPORTED: "The isolation level is not supported by this adapter",

  // ── The owner of a row (`@db.table.ownedBy`) ──
  /** Nobody said whose rows are meant. */
  OWNER_MISSING: "The owner of the data is not known",
  /** What was given as the owner is none. */
  OWNER_INVALID: "The owner of the data is not valid",

  // ── Encrypted fields ──
  /** The `DbSpace` of a table with `@db.encrypted` fields has no encryption options. */
  ENC_CONFIG_MISSING: "Encryption is not configured",
  /** An encryption key is missing or malformed. */
  ENC_KEY_INVALID: "The encryption key is not valid",
  /** A stored value of an encrypted field is plain text. */
  ENC_NOT_ENCRYPTED: "A stored value is not encrypted",
  /** A stored value cannot be decrypted. */
  ENC_DECRYPT_FAILED: "A stored value could not be decrypted",
  /** A filter on an encrypted field. */
  ENC_FIELD_FILTER: "Cannot filter by an encrypted field",
  /** A sort by an encrypted field. */
  ENC_FIELD_SORT: "Cannot sort by an encrypted field",
  /** A group or an aggregate over an encrypted field. */
  ENC_FIELD_AGG: "Cannot group or aggregate an encrypted field",
  /** A patch operator on an encrypted field. */
  ENC_FIELD_PATCH_OP: "Patch operators are not allowed on an encrypted field",

  // ── Queries ──
  /** A geo search without the geo index it needs. */
  GEO_INDEX_MISSING: "No geo index available",
  /** The adapter has no geo search. */
  GEO_NOT_SUPPORTED: "Geo search not supported by this adapter",
  /** A filter operator on a field of another type. */
  FILTER_TYPE_MISMATCH: "The filter does not fit the type of the field",
  /** The adapter cannot run this `$some` / `$none`. */
  REL_FILTER_NOT_SUPPORTED: "Filtering by related records is not supported here",
  /** The adapter cannot group by this calendar unit. */
  BUCKET_NOT_SUPPORTED: "Calendar buckets are not supported by this adapter",
  /** The database cannot resolve the time zone. */
  BUCKET_TZ_UNAVAILABLE: "The time zone is not available in the database",
  /** The adapter lacks the aggregate function. */
  AGG_FN_NOT_SUPPORTED: "The aggregate function is not supported by this adapter",
  /** The adapter has no arithmetic in aggregates. */
  AGG_EXPR_NOT_SUPPORTED: "Aggregate expressions are not supported by this adapter",
  /** The adapter has no `$where` on aggregates. */
  AGG_WHERE_NOT_SUPPORTED: "Conditional aggregates are not supported by this adapter",
  /** The adapter's `countDistinct` takes one field only. */
  AGG_FIELD_LIST_NOT_SUPPORTED:
    "countDistinct over several fields is not supported by this adapter",
  /** The adapter searches and totals, but not in one query. */
  AGG_SEARCH_NOT_SUPPORTED:
    "Totals of the rows found by a text search are not supported by this adapter",
  /** The adapter has no two-level aggregates. */
  AGG_NESTED_NOT_SUPPORTED: "Two-level aggregates ($from) are not supported by this adapter",

  // ── Entries of a refused aggregate query (`INVALID_QUERY`) ──
  /** Two result columns share a name. */
  AGG_ALIAS_COLLISION: "Two result columns have the same name",
  /** A `$from` inside `$from`. */
  AGG_NESTED_DEPTH: "A query has two levels at most",
  /** A control that is not valid at its level. */
  AGG_NESTED_CONTROL: "The control is not valid at this level of the query",
  /** The inner level has no `$groupBy`. */
  AGG_NESTED_UNGROUPED: "The inner level ($from) needs a non-empty $groupBy",
  /** Two columns of a level share a name. */
  AGG_NESTED_DUPLICATE_COLUMN: "Two columns of one level have the same name",
  /** A name that is not a column of the level it reads. */
  AGG_NESTED_UNKNOWN_COLUMN: "The column does not exist at this level of the query",
  /** Arithmetic over a column that holds no numbers. */
  AGG_NESTED_NOT_NUMERIC: "The column does not hold numbers",
} as const satisfies Record<TCode, string>);

/** A code of {@link DB_ERROR_MESSAGES}. */
export type TDbErrorMessageCode = keyof typeof DB_ERROR_MESSAGES;

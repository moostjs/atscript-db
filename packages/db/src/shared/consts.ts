/**
 * Space name used when a model has no `@db.space` annotation. The same
 * default is used by the ambient space registry in `@atscript/moost-db`
 * (which re-exports this constant).
 */
export const DEFAULT_DB_SPACE = "default";

/** `reason` of a `$groupBy` / bucket rejection for a field outside a strict aggregate table's dimensions. */
export const NOT_DIMENSION_REASON = "not a dimension";

/**
 * The `db.*` keys a UI formats a number with: its currency, its unit of
 * measure (a literal, or the sibling field holding it) and its decimal scale.
 * `/meta` serves them; a host-computed view field may carry them.
 */
export const NUMBER_FORMAT_DB_KEYS = [
  "db.amount.currency",
  "db.amount.currency.ref",
  "db.amount.minor",
  "db.amount.minor.ref",
  "db.unit",
  "db.unit.ref",
  "db.column.precision",
] as const;

/**
 * The options of a write of the SDK's own (a cascade's `setNull`, a
 * `rewriteRowsStep`): `updateMany` / `bulkUpdate` then set every field the
 * payload names, those written by the insert only (`TableMetadata.insertOnly`)
 * included. Recognised by identity — no other options object, and nothing a
 * request carries, can ask for it.
 * @internal
 */
export const SERVER_WRITE = Object.freeze({});

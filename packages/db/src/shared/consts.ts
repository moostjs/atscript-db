/**
 * Space name used when a model has no `@db.space` annotation. The same
 * default is used by the ambient space registry in `@atscript/moost-db`
 * (which re-exports this constant).
 */
export const DEFAULT_DB_SPACE = "default";

/** `reason` of a `$groupBy` / bucket rejection for a field outside a strict aggregate table's dimensions. */
export const NOT_DIMENSION_REASON = "not a dimension";

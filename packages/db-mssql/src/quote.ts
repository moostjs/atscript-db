/** Double-quotes an identifier (`"` doubled); QUOTED_IDENTIFIER is ON on every session. */
export function qi(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Double-quotes a table name, `schema.table` as `"schema"."table"` (split at the first dot). */
export function quoteTableName(name: string): string {
  const dot = name.indexOf(".");
  return dot < 0 ? qi(name) : `${qi(name.slice(0, dot))}.${qi(name.slice(dot + 1))}`;
}

/** A Unicode string literal: `N'…'` with `'` doubled (T-SQL has no backslash escapes). */
export function mssqlStringLiteral(value: string): string {
  return `N'${value.replace(/'/g, "''")}'`;
}

/** `@db.default.now`: the current UTC time in whole epoch milliseconds. */
export const NOW_MS_SQL = "DATEDIFF_BIG(MILLISECOND, '19700101', SYSUTCDATETIME())";

/** `@db.default.uuid` for a row written by other means than the adapter (which generates uuids itself). */
export const UUID_SQL = "LOWER(CONVERT(NCHAR(36), NEWID()))";

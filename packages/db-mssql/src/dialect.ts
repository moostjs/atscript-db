import { DbError } from "@atscript/db";
import {
  arithOverflowError,
  jsonDollarPath,
  numericOutOfRangeError,
  parseRegexString,
  tryRegexToLike,
} from "@atscript/db-sql-tools";
import type { SqlDialect, TSqlFragment } from "@atscript/db-sql-tools";
import type { TViewJsonType } from "@atscript/db";

import { mssqlAggregateArg, mssqlAggregateResult, mssqlCountDistinctColumns } from "./aggregates";
import { mssqlCalendarBucket, serverZoneError } from "./calendar/bucket";
import { errorNumber } from "./driver/driver-error";
import { readLockHint } from "./read-lock";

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

/** The ORDER BY of a T-SQL OFFSET or window when nothing orders the rows. */
const NO_ORDER = " ORDER BY (SELECT NULL)";

/** The longest `$in` / `$nin` list bound as one parameter per value. */
const IN_LIST_PARAMS = 200;

/**
 * `$regex` on SQL Server. A pattern a LIKE can express runs as a LIKE on
 * every version — with the `i` flag as `LOWER(col) LIKE LOWER(?)`, which
 * ignores case under any collation; without it the column's collation
 * decides. Any other pattern runs as `REGEXP_LIKE` (SQL Server 2025, Azure
 * SQL). `REGEXP_LIKE` ignores collation, so without `i` its flag is
 * computed per row from the column's own collation: `LEFT(col, 0)` is an
 * empty string in that collation, and comparing `'A'` with `'a'` through it
 * tells whether the collation ignores case. Where `REGEXP_LIKE` does not
 * exist (SQL Server 2022) the statement fails with error 195, which
 * {@link mssqlDialect}'s `mapQueryError` reports as a 400.
 */
export function mssqlRegex(quotedCol: string, value: unknown): TSqlFragment {
  const { pattern, flags } = parseRegexString(value);
  const ignoreCase = flags.includes("i");
  const like = tryRegexToLike(pattern, { brackets: true });
  if (like !== undefined) {
    return ignoreCase
      ? { sql: `LOWER(${quotedCol}) LIKE LOWER(?) ESCAPE '\\'`, params: [like] }
      : { sql: `${quotedCol} LIKE ? ESCAPE '\\'`, params: [like] };
  }
  const flag = ignoreCase
    ? "'i'"
    : `IIF(LEFT(${quotedCol}, 0) + N'A' = LEFT(${quotedCol}, 0) + N'a', 'i', 'c')`;
  return { sql: `REGEXP_LIKE(${quotedCol}, ?, ${flag})`, params: [pattern] };
}

/**
 * Typed read of a JSON leaf (`SqlDialect.jsonExtract`): what a derived
 * column computes (and, from Phase 3, a view field over a JSON leaf). Lax:
 * `JSON_VALUE` gives the leaf as text — NULL for a missing path, JSON
 * `null`, an object or an array, and a string leaf over 4,000 characters —
 * converted to the declared type. SQL Server 2022 cannot tell the JSON
 * string `"5"` from the number `5` in a scalar expression, so a leaf of
 * another JSON type converts (`"5"` → 5, `5` → `'5'`, `"true"` → 1) instead
 * of reading NULL. Rows Atscript DB writes are validated, so their leaves
 * always have the declared type. Deterministic, so a persisted computed
 * column over it can be indexed.
 */
export function mssqlJsonExtract(
  quotedCol: string,
  path: readonly string[],
  type: TViewJsonType,
): string {
  const leaf = `JSON_VALUE(${quotedCol}, ${jsonDollarPath(path, mssqlStringLiteral)})`;
  switch (type) {
    case "number": {
      return `TRY_CAST(${leaf} AS FLOAT)`;
    }
    case "boolean": {
      return `CASE ${leaf} WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END`;
    }
    default: {
      return leaf;
    }
  }
}

/**
 * A bigint as JSON text (`JSON.stringify` throws on one): the OPENJSON
 * value converts back exactly against a BIGINT column.
 */
const bigintAsText = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? value.toString() : value;

/** `DbError INVALID_QUERY` at `path`, the server's message as its `details`. */
export function invalidQuery(path: string, message: string, details: string): DbError {
  return new DbError("INVALID_QUERY", [{ path, message, details }]);
}

/**
 * The `DbError` of a value or pattern the server refuses (see
 * `SqlDialect.mapQueryError`), or `undefined`:
 * - 8115 / 220 / 232: arithmetic overflow, a value out of its column's range;
 * - 245 / 8114 / 241: a value that does not convert to the column's type;
 * - 2628 / 8152: text longer than its column (refused, never cut);
 * - 195 naming `REGEXP_LIKE`: a `$regex` a LIKE cannot express, on a
 *   server without `REGEXP_LIKE`;
 * - 19300–19399: a pattern `REGEXP_LIKE` cannot compile;
 * - 9820: a calendar bucket's zone the server does not know
 *   (`BUCKET_TZ_UNAVAILABLE`; the adapter probes the zones first).
 */
export function mapMssqlQueryError(error: unknown, arithmetic: boolean): Error | undefined {
  const n = errorNumber(error);
  if (n === undefined) return undefined;
  const message = (error as Error).message;
  switch (n) {
    case 8115:
    case 220:
    case 232: {
      return arithmetic ? arithOverflowError() : numericOutOfRangeError();
    }
    case 245:
    case 8114:
    case 241: {
      return invalidQuery("", `Invalid value: ${message}`, message);
    }
    case 2628:
    case 8152: {
      return invalidQuery("", `Value too long: ${message}`, message);
    }
    case 9820: {
      return serverZoneError(message);
    }
    case 195: {
      return message.includes("REGEXP_LIKE")
        ? invalidQuery(
            "",
            "This $regex pattern needs SQL Server 2025 or Azure SQL (REGEXP_LIKE); a LIKE cannot express it",
            message,
          )
        : undefined;
    }
    default: {
      return n >= 19300 && n <= 19399
        ? invalidQuery("", `Invalid pattern ($regex): ${message}`, message)
        : undefined;
    }
  }
}

/**
 * The T-SQL {@link SqlDialect}. Parameters are positional `?`; the driver
 * numbers them `@p1…` (no `paramPlaceholder`). NULL sorts lowest, as on
 * MySQL, and SQL Server has no `NULLS FIRST` / `LAST`: a requested
 * placement is a leading `CASE WHEN … IS NULL THEN 1 ELSE 0 END` key.
 */
export const mssqlDialect: SqlDialect = {
  quoteIdentifier: qi,
  quoteTable: quoteTableName,
  // (required by the type; `paging` renders every read's paging)
  unlimitedLimit: "",
  paging(limit, skip, ordered) {
    let sql = `${ordered ? "" : NO_ORDER} OFFSET ? ROWS`;
    const params: unknown[] = [skip ?? 0];
    if (limit !== undefined) {
      sql += " FETCH NEXT ? ROWS ONLY";
      params.push(limit);
    }
    return { sql, params };
  },
  limitOne: " OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY",
  emptyOrderBy: NO_ORDER,
  readLockHint,
  // Aggregates (aggregates.ts) and calendar buckets (calendar/bucket.ts).
  // FIRST_VALUE over an NVARCHAR(MAX) order key needs the ROWS frame (8728).
  orderedWindowFrame: " ROWS UNBOUNDED PRECEDING",
  conditionalAggregate: "case",
  truthy: (column) => `${column} = 1`,
  countDistinctColumns: mssqlCountDistinctColumns,
  namedDerivedColumns: true,
  aggregateArg: mssqlAggregateArg,
  aggregateResult: mssqlAggregateResult,
  castDouble: (expr) => `CAST(${expr} AS FLOAT)`,
  calendarBucket: mssqlCalendarBucket,
  stringLiteral: mssqlStringLiteral,
  booleanLiteral: (value) => (value ? "1" : "0"),
  // Booleans stay booleans, so they bind as BIT (an INT param against a BIT
  // column would convert the column)
  toValue(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === "object" && !(value instanceof Date) && !(value instanceof Uint8Array)) {
      return JSON.stringify(value);
    }
    return value;
  },
  toParam: (value) => (value === undefined ? null : value),
  regex: mssqlRegex,
  inList(quotedCol, values, negated) {
    if (values.length <= IN_LIST_PARAMS) return undefined;
    return {
      sql: `${quotedCol} ${negated ? "NOT IN" : "IN"} (SELECT value FROM OPENJSON(?))`,
      params: [JSON.stringify(values, bigintAsText)],
    };
  },
  integerText: (expr) => `CAST(CAST(${expr} AS BIGINT) AS NVARCHAR(20))`,
  jsonExtract: mssqlJsonExtract,
  predicateValue: (predicate) => `CASE WHEN ${predicate} THEN 1 ELSE 0 END`,
  mapQueryError: mapMssqlQueryError,
  createViewPrefix: "CREATE OR ALTER VIEW",
  schemaQualified: true,
};

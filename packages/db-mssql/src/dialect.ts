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
import { mssqlGeoWithin } from "./geo";
import { mssqlStringLiteral, qi, quoteTableName } from "./quote";
import { readLockHint } from "./read-lock";
import type { TMssqlServerInfo } from "./types";

export { NOW_MS_SQL, UUID_SQL, mssqlStringLiteral, qi, quoteTableName } from "./quote";

/** The ORDER BY of a T-SQL OFFSET or window when nothing orders the rows. */
const NO_ORDER = " ORDER BY (SELECT NULL)";

/** The longest `$in` / `$nin` list bound as one parameter per value. */
const IN_LIST_PARAMS = 200;

/** The parameters an `$in` / `$nin` of `n` values binds: one per value, one OPENJSON list past 200. */
export function inListParams(n: number): number {
  return n > IN_LIST_PARAMS ? 1 : n;
}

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
 * column computes, and a view column over a JSON leaf or over a primitive
 * `@db.json` column (`path` empty: its root value). `JSON_VALUE` gives the
 * leaf as text — NULL for a missing path, JSON `null`, an object or an
 * array, and a string leaf over 4,000 characters — converted to the
 * declared type.
 *
 * - `typed` (rule 23; SQL Server 2025 and Azure SQL, compatibility level
 *   170): a leaf of another JSON type reads NULL, as on the other
 *   databases. `JSON_QUERY(… WITH ARRAY WRAPPER)` gives the leaf's JSON
 *   text in brackets (`["5"]`, `[5]`, `[true]`), whose second character
 *   tells its type.
 * - lax (SQL Server 2022, which cannot tell the JSON string `"5"` from the
 *   number `5` in a scalar expression): a leaf of another JSON type
 *   converts (`"5"` → 5, `5` → `'5'`, `"true"` → 1). Rows Atscript DB writes
 *   are validated, so their leaves always have the declared type.
 *
 * Deterministic either way, so a persisted computed column over it can be
 * indexed.
 */
export function mssqlJsonExtract(
  quotedCol: string,
  path: readonly string[],
  type: TViewJsonType,
  typed = false,
): string {
  // The root of a primitive `@db.json` column: JSON_VALUE refuses a top-level
  // scalar (13609), so the value is read as the one item of an array
  const [src, at] =
    path.length === 0
      ? [`N'[' + ${quotedCol} + N']'`, `N'$[0]'`]
      : [quotedCol, jsonDollarPath(path, mssqlStringLiteral)];
  const leaf = `JSON_VALUE(${src}, ${at})`;
  const json = `JSON_QUERY(${src}, ${at} WITH ARRAY WRAPPER)`;
  /** `value`, typed: only where the leaf's JSON text passes `test`. */
  const ofType = (test: string, value: string) =>
    typed ? `CASE WHEN ${test} THEN ${value} END` : value;
  switch (type) {
    case "number": {
      return ofType(`SUBSTRING(${json}, 2, 1) LIKE N'[-0-9]'`, `TRY_CAST(${leaf} AS FLOAT)`);
    }
    case "boolean": {
      return typed
        ? `CASE ${json} WHEN N'[true]' THEN CAST(1 AS BIT) WHEN N'[false]' THEN CAST(0 AS BIT) END`
        : `CASE ${leaf} WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END`;
    }
    default: {
      return ofType(`LEFT(${json}, 2) = N'["'`, leaf);
    }
  }
}

/**
 * The value at `path` of the JSON text column `quotedCol` for schema sync's
 * copy into columns (`SqlDialect.jsonExtractText` / `jsonExtractValue`,
 * `json`), read from OPENJSON's key / value / type rows: in full (JSON_VALUE
 * reads at most 4,000 characters), NULL when the path is missing or holds
 * JSON `null`. As text a string is unquoted and any other value is its JSON
 * text; as JSON a string is quoted again. A malformed value fails the
 * statement.
 */
export function mssqlJsonCopyValue(
  quotedCol: string,
  path: readonly string[],
  json: boolean,
): string {
  const rows = `OPENJSON(${quotedCol}, ${jsonDollarPath(path.slice(0, -1), mssqlStringLiteral)})`;
  const value = json
    ? `CASE "type" WHEN 1 THEN N'"' + STRING_ESCAPE("value", 'json') + N'"' ELSE "value" END`
    : `"value"`;
  return `(SELECT ${value} FROM ${rows} WHERE "key" = ${mssqlStringLiteral(path.at(-1)!)} AND "type" <> 0)`;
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
 * - 8003 / 10738: a statement of more than 2,100 parameters / 1,000 rows
 *   in one VALUES list — a read's, an aggregate's or a write's;
 * - 195 naming `REGEXP_LIKE`: a `$regex` a LIKE cannot express, on a
 *   server without `REGEXP_LIKE`;
 * - 19300–19399: a pattern `REGEXP_LIKE` cannot compile;
 * - 9820: a calendar bucket's zone the server does not know
 *   (`BUCKET_TZ_UNAVAILABLE`; the adapter probes the zones first);
 * - 42204: a vector of other dimensions than its column's (the core checks
 *   them first: reachable only before the sync ran);
 * - 42241 / 13670: a vector value beyond the 32-bit float range (`1e39`),
 *   one that is no finite number (`NaN` and `Infinity` are JSON `null`).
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
    case 8003:
    case 10738: {
      return invalidQuery(
        "",
        "Too many values in one statement: SQL Server takes at most 2,100 parameters",
        message,
      );
    }
    case 9820: {
      return serverZoneError(message);
    }
    case 42204: {
      return invalidQuery("", `Invalid value: ${message}`, message);
    }
    case 42241: {
      return invalidQuery("", "Invalid vector: a value is beyond the 32-bit float range", message);
    }
    case 13670: {
      return invalidQuery("", "Invalid vector: every value must be a finite number", message);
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
  geoWithin: mssqlGeoWithin,
  inList(quotedCol, values, negated) {
    if (values.length <= IN_LIST_PARAMS) return undefined;
    return {
      sql: `${quotedCol} ${negated ? "NOT IN" : "IN"} (SELECT value FROM OPENJSON(?))`,
      params: [JSON.stringify(values, bigintAsText)],
    };
  },
  integerText: (expr) => `CAST(CAST(${expr} AS BIGINT) AS NVARCHAR(20))`,
  jsonExtract: mssqlJsonExtract,
  jsonExtractText: (quotedCol, path) => mssqlJsonCopyValue(quotedCol, path, false),
  jsonExtractValue: (quotedCol, path) => mssqlJsonCopyValue(quotedCol, path, true),
  predicateValue: (predicate) => `CASE WHEN ${predicate} THEN 1 ELSE 0 END`,
  mapQueryError: mapMssqlQueryError,
  createViewPrefix: "CREATE OR ALTER VIEW",
  schemaQualified: true,
};

/** {@link mssqlDialect} with typed JSON leaves (`mssqlJsonExtract`'s `typed`: rule 23). */
const mssqlTypedJsonDialect: SqlDialect = {
  ...mssqlDialect,
  jsonExtract: (quotedCol, path, type) => mssqlJsonExtract(quotedCol, path, type, true),
};

/**
 * The dialect derived columns and views are created with, by the database's
 * compatibility level (`serverInfo()`): JSON leaves typed from 170 on (SQL
 * Server 2025, Azure SQL), lax below or when not known yet (rule 23). A
 * view or derived column created at 170 fails to read below it (error 319).
 */
export function ddlDialect(
  info: Pick<TMssqlServerInfo, "compatibilityLevel"> | undefined,
): SqlDialect {
  return (info?.compatibilityLevel ?? 0) >= 170 ? mssqlTypedJsonDialect : mssqlDialect;
}

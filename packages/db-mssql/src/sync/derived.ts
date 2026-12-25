import type { TDbFieldMeta } from "@atscript/db";
import { derivedColumnExpr } from "@atscript/db-sql-tools";

import { mssqlDialect, qi } from "../dialect";
import { mssqlCollateClause } from "../type-mapper";

/**
 * The persisted computed column of a `@db.column.derived` field:
 * `"c" AS (TRY_CAST(<JSON leaf> AS <sqlType>)[ COLLATE c]) PERSISTED`.
 *
 * - The leaf is the dialect's lax `jsonExtract` (`JSON_VALUE` and a typed
 *   conversion).
 * - `TRY_CAST` gives the column exactly the type the model maps the field to,
 *   which introspection then reads back; a value that does not fit reads
 *   NULL, a text leaf longer than the column is cut.
 * - `PERSISTED`: a FLOAT computed column is imprecise and can be indexed only
 *   when persisted. The expression is deterministic, so every derived column
 *   can be indexed.
 *
 * A computed column takes no NULL / NOT NULL and no default: it is nullable.
 */
export function derivedColumnSql(field: TDbFieldMeta, sqlType: string): string {
  const expr = derivedColumnExpr(mssqlDialect, field);
  const collate = mssqlCollateClause(field, sqlType);
  return `${qi(field.physicalName)} AS (TRY_CAST(${expr} AS ${sqlType})${collate}) PERSISTED`;
}

import type { TDbFieldMeta } from "@atscript/db";
import { derivedColumnExpr } from "@atscript/db-sql-tools";

import { qi } from "../dialect";
import { mssqlCollateClause } from "../type-mapper";
import type { TMssqlSyncTable } from "./context";

/**
 * The persisted computed column of a `@db.column.derived` field:
 * `"c" AS (TRY_CAST(<JSON leaf> AS <sqlType>)[ COLLATE c]) PERSISTED`, its
 * `sqlType` the table's `typeMapper` gives.
 *
 * - The leaf is the table's `dialect`'s `jsonExtract` (`JSON_VALUE` and a
 *   conversion, typed or lax: `ddlDialect`, rule 23).
 * - `TRY_CAST` gives the column exactly the type the model maps the field to,
 *   which introspection then reads back; a value that does not fit reads
 *   NULL, a text leaf longer than a declared length is cut (without one the
 *   column is `NVARCHAR(4000)`, as wide as `JSON_VALUE` reads: rule 24).
 * - `PERSISTED`: a FLOAT computed column is imprecise and can be indexed only
 *   when persisted. The expression is deterministic, so every derived column
 *   can be indexed.
 *
 * A computed column takes no NULL / NOT NULL and no default: it is nullable.
 */
export function derivedColumnSql(
  field: TDbFieldMeta,
  table: Pick<TMssqlSyncTable, "typeMapper" | "dialect">,
): string {
  const sqlType = table.typeMapper(field);
  const expr = derivedColumnExpr(table.dialect, field);
  const collate = mssqlCollateClause(field, sqlType);
  return `${qi(field.physicalName)} AS (TRY_CAST(${expr} AS ${sqlType})${collate}) PERSISTED`;
}

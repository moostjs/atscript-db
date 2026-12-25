/** The T-SQL text of schema sync's column steps. Pure. */
import type { TDbFieldMeta } from "@atscript/db";
import { defaultValueForType, defaultValueToSqlLiteral } from "@atscript/db-sql-tools";

import { mssqlStringLiteral, qi } from "../dialect";
import { isTextType } from "../type-mapper";

/** ` NULL` / ` NOT NULL`. */
const nullability = (nullable: boolean): string => (nullable ? " NULL" : " NOT NULL");

/**
 * `ALTER TABLE t ALTER COLUMN "c" <type>[ COLLATE c] NULL|NOT NULL`. The
 * collation and the nullability are always restated: without COLLATE the
 * column takes the database's collation, without NULL / NOT NULL the
 * session's default decides.
 */
export function alterColumnSql(
  quotedTable: string,
  column: string,
  type: string,
  collateClause: string,
  nullable: boolean,
): string {
  return `ALTER TABLE ${quotedTable} ALTER COLUMN ${qi(column)} ${type}${collateClause}${nullability(nullable)}`;
}

/** `ALTER TABLE t DROP CONSTRAINT "name"` (a default, a key, a foreign key). */
export function dropConstraintSql(quotedTable: string, name: string): string {
  return `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${qi(name)}`;
}

/** `ALTER TABLE t ADD CONSTRAINT "DF_…" DEFAULT (<value>) FOR "c"`. */
export function addDefaultSql(
  quotedTable: string,
  constraint: string,
  column: string,
  value: string,
): string {
  return `ALTER TABLE ${quotedTable} ADD CONSTRAINT ${qi(constraint)} DEFAULT (${value}) FOR ${qi(column)}`;
}

/** `ALTER TABLE t DROP COLUMN "a", "b"`. */
export function dropColumnsSql(quotedTable: string, columns: readonly string[]): string {
  return `ALTER TABLE ${quotedTable} DROP COLUMN ${columns.map((c) => qi(c)).join(", ")}`;
}

/** `EXEC sp_rename N'"s"."t"."old"', N'new', N'COLUMN'`. */
export function renameColumnSql(quotedTable: string, from: string, to: string): string {
  return `EXEC sp_rename ${mssqlStringLiteral(`${quotedTable}.${qi(from)}`)}, ${mssqlStringLiteral(to)}, N'COLUMN'`;
}

/**
 * `EXEC sp_rename N'"s"."old"', N'new'[, N'OBJECT']`: a constraint (`OBJECT`)
 * or a table (no kind). `quotedFrom` is schema-qualified as needed; the new
 * name is plain.
 */
export function renameObjectSql(quotedFrom: string, to: string, kind?: "OBJECT"): string {
  return `EXEC sp_rename ${mssqlStringLiteral(quotedFrom)}, ${mssqlStringLiteral(to)}${kind ? `, N'${kind}'` : ""}`;
}

/** The value a required column takes where it holds none: the model's value default, else its type's zero. */
export function fallbackValueSql(field: TDbFieldMeta): string {
  return field.defaultValue?.kind === "value"
    ? defaultValueToSqlLiteral(field.designType, field.defaultValue.value, mssqlStringLiteral)
    : defaultValueForType(field.designType);
}

/** `UPDATE t SET "c" = <fallback> WHERE "c" IS NULL`: before a column becomes NOT NULL. */
export function backfillSql(quotedTable: string, field: TDbFieldMeta): string {
  const c = qi(field.physicalName);
  return `UPDATE ${quotedTable} SET ${c} = ${fallbackValueSql(field)} WHERE ${c} IS NULL`;
}

/** A float type: SQL Server's own conversion of one to text keeps 6 significant digits. */
const isFloatType = (type: string): boolean => /^(FLOAT|REAL)\b/i.test(type);

/** Whether `ALTER COLUMN` would lose digits going from `fromType` to `toType` (FLOAT / REAL → text). */
export function isLossyConversion(fromType: string, toType: string): boolean {
  return isFloatType(fromType) && isTextType(toType);
}

/**
 * The value of `quotedCol` (of `fromType`) for a column of `toType`: the
 * round-trip text `FORMAT(c, 'R', 'en-US')` from a float to text
 * (`3.14159265358979`, `1E+21`), else the column itself (the server converts
 * it implicitly).
 */
export function convertExpr(quotedCol: string, fromType: string, toType: string): string {
  return isLossyConversion(fromType, toType) ? `FORMAT(${quotedCol}, 'R', 'en-US')` : quotedCol;
}

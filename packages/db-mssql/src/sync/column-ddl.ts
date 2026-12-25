/** The T-SQL text of schema sync's column steps. Pure. */
import type { TDbFieldMeta } from "@atscript/db";
import { defaultValueToSqlLiteral, emptyValueLiteral } from "@atscript/db-sql-tools";

import {
  columnDefaultSql,
  columnDefinition,
  constraintName,
  defaultName,
  isNullableField,
} from "../ddl";
import { mssqlStringLiteral, qi } from "../dialect";
import { isVectorField } from "../vector";
import type { TLiveColumn } from "./catalog";
import type { TMssqlSyncTable } from "./context";
import { convertExpr } from "./conversion";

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

/** `ALTER TABLE t ADD <definition>, …`: columns, computed columns, constraints. */
export function addSql(quotedTable: string, ...definitions: string[]): string {
  return `ALTER TABLE ${quotedTable} ADD ${definitions.join(", ")}`;
}

/**
 * `ALTER TABLE … ADD` of a stored column:
 * - the primary key's increment: an IDENTITY (the existing rows are numbered);
 * - optional with a default: `… NULL CONSTRAINT "DF_…" DEFAULT (x) WITH VALUES`
 *   (the existing rows get it, as on PostgreSQL and MySQL);
 * - required with a default: the existing rows get the default;
 * - required without one: added with its type's empty value as a default
 *   (`emptyValueLiteral`: `[]` / `{}` for a JSON list or object). The
 *   default stays, so a running older version of the app, which does not
 *   write the column, can still insert; it is none of the model's
 *   (`existingColumns` does not report it);
 * - a required vector: without a default (it has no empty value:
 *   `isVectorField`), so only to an empty table — the adapter's
 *   `syncRefusals` refuses it on a table with rows.
 */
export function addColumnSql(table: TMssqlSyncTable, field: TDbFieldMeta): string {
  const def = columnDefinition(field, table);
  if (table.identity?.column === field.physicalName) return addSql(table.quoted, def);
  const hasDefault = columnDefaultSql(field) !== undefined;
  if (isNullableField(field)) return addSql(table.quoted, hasDefault ? `${def} WITH VALUES` : def);
  if (hasDefault || isVectorField(field)) return addSql(table.quoted, def);
  const df = defaultName(table.name, field.physicalName);
  return addSql(table.quoted, `${def} CONSTRAINT ${qi(df)} DEFAULT (${emptyValueLiteral(field)})`);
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

/** The value a required column takes where it holds none: the model's value default, else its type's empty value (`emptyValueLiteral`). */
export function fallbackValueSql(field: TDbFieldMeta): string {
  return field.defaultValue?.kind === "value"
    ? defaultValueToSqlLiteral(field.designType, field.defaultValue.value, mssqlStringLiteral)
    : emptyValueLiteral(field);
}

/** `UPDATE t SET "c" = <fallback> WHERE "c" IS NULL`: before a column becomes NOT NULL. */
export function backfillSql(quotedTable: string, field: TDbFieldMeta): string {
  const c = qi(field.physicalName);
  return `UPDATE ${quotedTable} SET ${c} = ${fallbackValueSql(field)} WHERE ${c} IS NULL`;
}

/**
 * Rebuilds `col` as `type` through a scratch column, its dependants already
 * lifted: for a float turning into text (`ALTER COLUMN` keeps 6 significant
 * digits; the value goes through `convertExpr`) and for an IDENTITY removed
 * (no `ALTER` can). The column moves to the end of the table. The scratch
 * name is cut to 128 characters as constraint names are.
 */
export function rebuildColumnSql(
  quotedTable: string,
  col: Pick<TLiveColumn, "name" | "type">,
  type: string,
  collateClause: string,
  nullable: boolean,
): string[] {
  const scratch = constraintName(`${col.name}__as_new`);
  const sql = [
    addSql(quotedTable, `${qi(scratch)} ${type}${collateClause} NULL`),
    `UPDATE ${quotedTable} SET ${qi(scratch)} = ${convertExpr(qi(col.name), col.type, type)}`,
    dropColumnsSql(quotedTable, [col.name]),
    renameColumnSql(quotedTable, scratch, col.name),
  ];
  if (!nullable) sql.push(alterColumnSql(quotedTable, col.name, type, collateClause, false));
  return sql;
}

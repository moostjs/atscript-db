/**
 * Tables and views by name: drops, the table rename, and the pre-flight
 * reads (object kind, referencing foreign keys, rows, key violations). The
 * name-taking members work on an administrative adapter too: an unqualified
 * name resolves in the login's default schema.
 */
import type { TDbObjectKind, TReferencingForeignKey } from "@atscript/db";
import { buildKeyViolationCount } from "@atscript/db-sql-tools";

import { defaultName, fkName, pkName } from "../ddl";
import { mssqlDialect, qi } from "../dialect";
import {
  readColumns,
  readExistingObjects,
  readForeignKeys,
  readForeignKeysAmong,
  readObjectKind,
  readReferencingForeignKeys,
} from "./catalog";
import { dropConstraintSql, renameObjectSql } from "./column-ddl";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext } from "./context";

/**
 * Renames constraints (`[from, to]` pairs, plain names in the bound table's
 * schema) that exist; a target name already taken keeps the old one, logged.
 */
export async function renameConstraints(
  ctx: TMssqlSyncContext,
  moves: ReadonlyArray<[from: string, to: string]>,
): Promise<void> {
  const real = moves.filter(([from, to]) => from !== to);
  if (real.length === 0) return;
  const existing = await readExistingObjects(
    ctx.exec(),
    real.flatMap(([from, to]) => [ctx.qualify(from), ctx.qualify(to)]),
  );
  for (const [from, to] of real) {
    if (!existing.has(ctx.qualify(from))) continue;
    if (existing.has(ctx.qualify(to))) {
      ctx.log(`-- constraint "${from}" keeps its name: "${to}" already exists`);
      continue;
    }
    await run(ctx, renameObjectSql(ctx.qualify(from), to, "OBJECT"));
  }
}

/** `DROP TABLE IF EXISTS` of the bound table. */
export async function dropTable(ctx: TMssqlSyncContext): Promise<void> {
  await run(ctx, `DROP TABLE IF EXISTS ${boundTable(ctx).quoted}`);
}

/**
 * `DROP TABLE IF EXISTS` by name. No foreign key is lifted: schema sync drops
 * children before parents, and a table still referenced from outside the
 * run makes the server refuse (3726), which the entry reports.
 */
export async function dropTableByName(
  ctx: TMssqlSyncContext,
  name: string,
  schema?: string,
): Promise<void> {
  await run(ctx, `DROP TABLE IF EXISTS ${ctx.qualify(name, schema)}`);
}

/**
 * Drops a foreign-key cycle in one transaction: the foreign keys among its
 * tables first (one multi-table DROP does not resolve a cycle), then the
 * tables.
 */
export async function dropTablesByName(
  ctx: TMssqlSyncContext,
  names: readonly string[],
  schemas?: ReadonlyArray<string | undefined>,
): Promise<void> {
  if (names.length === 0) return;
  const quoted = names.map((n, i) => ctx.qualify(n, schemas?.[i]));
  await ctx.transaction(async () => {
    for (const fk of await readForeignKeysAmong(ctx.exec(), quoted)) {
      await run(ctx, dropConstraintSql(ctx.qualify(fk.table, fk.schema), fk.name));
    }
    await run(ctx, `DROP TABLE IF EXISTS ${quoted.join(", ")}`);
  });
}

/** `DROP VIEW IF EXISTS` by name. */
export async function dropViewByName(
  ctx: TMssqlSyncContext,
  name: string,
  schema?: string,
): Promise<void> {
  await run(ctx, `DROP VIEW IF EXISTS ${ctx.qualify(name, schema)}`);
}

/**
 * Renames the table `oldName` (in the bound table's schema) to the bound
 * table's name, with the `PK_` / `DF_` / `FK_` constraints named after it, in
 * one transaction. Foreign keys follow the table both ways. Done already
 * (only the new name exists): nothing happens.
 */
export async function renameTable(ctx: TMssqlSyncContext, oldName: string): Promise<void> {
  const table = boundTable(ctx);
  const from = ctx.qualify(oldName);
  await ctx.transaction(async () => {
    const existing = await readExistingObjects(ctx.exec(), [from, table.quoted]);
    if (!existing.has(from) && existing.has(table.quoted)) return;
    await run(ctx, renameObjectSql(from, table.name));
    const moves: Array<[string, string]> = [[pkName(oldName), pkName(table.name)]];
    for (const col of await readColumns(ctx.exec(), table.quoted)) {
      if (col.dfName === defaultName(oldName, col.name)) {
        moves.push([col.dfName, defaultName(table.name, col.name)]);
      }
    }
    for (const [name, columns] of await readForeignKeys(ctx.exec(), table.quoted)) {
      if (name === fkName(oldName, columns)) moves.push([name, fkName(table.name, columns)]);
    }
    await renameConstraints(ctx, moves);
  });
}

/** What stands under `name`: a table, a view, or nothing. */
export async function getObjectKind(
  ctx: TMssqlSyncContext,
  name: string,
  schema?: string,
): Promise<TDbObjectKind | undefined> {
  return readObjectKind(ctx.exec(), ctx.qualify(name, schema));
}

/** The live foreign keys of any table that reference `name`, one entry per constraint. */
export async function getReferencingForeignKeys(
  ctx: TMssqlSyncContext,
  name: string,
  schema?: string,
): Promise<TReferencingForeignKey[]> {
  const fks = await readReferencingForeignKeys(ctx.exec(), ctx.qualify(name, schema));
  return fks.map((fk) => ({ table: fk.table, fields: fk.columns, targetFields: fk.refColumns }));
}

/** Whether the table (`name`, else the bound one) has a row. */
export async function hasRows(ctx: TMssqlSyncContext, name?: string): Promise<boolean> {
  const target = name === undefined ? boundTable(ctx).quoted : ctx.qualify(name);
  const sql = `SELECT CASE WHEN EXISTS (SELECT 1 FROM ${target}) THEN 1 ELSE 0 END AS "present"`;
  ctx.log(sql);
  const row = await ctx.exec().get<{ present: number }>(sql);
  return row?.present === 1;
}

/** Rows of the table (`name`, else the bound one) that `columns` cannot hold as a primary key. */
export async function countKeyViolations(
  ctx: TMssqlSyncContext,
  columns: readonly string[],
  name?: string,
): Promise<number> {
  const target = name === undefined ? boundTable(ctx).quoted : ctx.qualify(name);
  const sql = buildKeyViolationCount(mssqlDialect, target, columns);
  ctx.log(sql);
  const row = await ctx.exec().get<{ violations: number | string }>(sql);
  return Number(row?.violations ?? 0);
}

/**
 * Whether the text column `column` of the table `name` holds a value that is
 * no JSON list or object (`ISJSON(…, ARRAY | OBJECT)`, SQL Server 2022): text
 * and JSON share NVARCHAR(MAX), so a field that becomes a list or an object
 * keeps its column.
 */
export async function holdsPlainText(
  ctx: TMssqlSyncContext,
  column: string,
  name: string,
): Promise<boolean> {
  const c = qi(column);
  const sql =
    `SELECT TOP (1) 1 AS "one" FROM ${ctx.qualify(name)} ` +
    `WHERE ${c} IS NOT NULL AND ISJSON(${c}, ARRAY) = 0 AND ISJSON(${c}, OBJECT) = 0`;
  ctx.log(sql);
  return (await ctx.exec().get<{ one: number }>(sql)) != null;
}

/**
 * `recreateTable`: the table rebuilt under a temporary name and swapped in,
 * in one transaction (SQL Server's DDL is transactional, so a failure leaves
 * nothing behind).
 */
import { fkColumns, fkKey, isColumnTypeChanged } from "@atscript/db";

import {
  buildCreateTable,
  constraintName,
  createIndexSql,
  defaultName,
  fkName,
  pkName,
} from "../ddl";
import { mssqlStringLiteral, qi } from "../dialect";
import { readColumns, readReferencingForeignKeys } from "./catalog";
import { convertExpr, dropConstraintSql, fallbackValueSql, renameObjectSql } from "./column-ddl";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext } from "./context";
import { fitForeignKeys, inboundForeignKeySql, leftDroppedWarning } from "./dependants";
import { renameConstraints } from "./objects";

/**
 * Recreates the bound table losslessly:
 * 1. drops the foreign keys of other tables referencing it;
 * 2. creates the model's table under a temporary name (its self-references
 *    left out: `syncForeignKeys` adds them after);
 * 3. copies the columns both have (not computed: a derived column is
 *    computed again), converted where the type changed, a required column's
 *    NULL replaced by its default or its type's zero; `IDENTITY_INSERT` when
 *    the identity is among them;
 * 4. moves the new identity past the old one's last value (an id of a
 *    deleted row is never given again);
 * 5. drops the old table, renames the new one and its `PK_` / `DF_` / `FK_`
 *    constraints;
 * 6. creates the unique indexes the inbound foreign keys need, and re-adds
 *    those that fit the new columns (the others are left dropped, warned).
 */
/** The last value the identity of the table `quoted` gave (NULL: none yet). */
const lastIdentity = (quoted: string): string =>
  `(SELECT CONVERT(NUMERIC(38, 0), last_value) FROM sys.identity_columns WHERE object_id = OBJECT_ID(${mssqlStringLiteral(quoted)}))`;

/**
 * Moves the identity of `tmp` past the last value `old`'s gave: to it when
 * the copy left a lower one, to the next one when nothing was copied (a
 * table that never had a row takes the reseed value itself).
 */
function reseedSql(old: string, tmp: string): string {
  const name = mssqlStringLiteral(tmp);
  return (
    `DECLARE @last NUMERIC(38, 0) = ${lastIdentity(old)}; DECLARE @cur NUMERIC(38, 0) = ${lastIdentity(tmp)}; ` +
    `DECLARE @next NUMERIC(38, 0) = @last + 1; ` +
    `IF @last IS NOT NULL BEGIN ` +
    `IF @cur IS NULL DBCC CHECKIDENT (${name}, RESEED, @next) WITH NO_INFOMSGS ` +
    `ELSE IF @last > @cur DBCC CHECKIDENT (${name}, RESEED, @last) WITH NO_INFOMSGS ` +
    `END`
  );
}

export async function recreateTable(ctx: TMssqlSyncContext): Promise<void> {
  const table = boundTable(ctx);
  const readable = table.readable;
  const q = table.quoted;
  const tmp = constraintName(`${table.name}__tmp_${Date.now().toString(36)}`);
  const tq = ctx.qualify(tmp);
  await ctx.transaction(async () => {
    // 1. inbound foreign keys of other tables
    const inbound = (await readReferencingForeignKeys(ctx.exec(), q)).filter(
      (fk) => fk.parentId !== fk.refId,
    );
    const fits = await fitForeignKeys(ctx, table, inbound);
    for (const fk of inbound) {
      await run(ctx, dropConstraintSql(`${qi(fk.schema)}.${qi(fk.table)}`, fk.name));
    }

    // 2. the new table
    const live = new Map((await readColumns(ctx.exec(), q)).map((c) => [c.name, c]));
    await run(
      ctx,
      buildCreateTable(tq, readable.fieldDescriptors, readable.foreignKeys, {
        name: tmp,
        typeMapper: (f) => table.typeMapper(f),
        identity: table.identity,
        deferForeignKeysTo: new Set([table.name]),
      }),
    );

    // 3. copy
    const copied = readable.storedDescriptors.filter((f) => {
      const col = live.get(f.physicalName);
      return col !== undefined && !col.computed;
    });
    if (copied.length > 0) {
      const columns = copied.map((f) => qi(f.physicalName)).join(", ");
      const values = copied
        .map((f) => {
          const c = qi(f.physicalName);
          const from = live.get(f.physicalName)!.type;
          const to = table.typeMapper(f);
          const value = isColumnTypeChanged(from, to) ? convertExpr(c, from, to) : c;
          return !f.optional && !f.isPrimaryKey
            ? `COALESCE(${value}, ${fallbackValueSql(f)})`
            : value;
        })
        .join(", ");
      const insert = `INSERT INTO ${tq} (${columns}) SELECT ${values} FROM ${q}`;
      const identity =
        table.identity && copied.some((f) => f.physicalName === table.identity!.column);
      await run(
        ctx,
        identity
          ? `SET IDENTITY_INSERT ${tq} ON; ${insert}; SET IDENTITY_INSERT ${tq} OFF`
          : insert,
      );
    }

    // 4. the identity goes on after the old one's last value
    if (table.identity) await run(ctx, reseedSql(q, tq));

    // 5. swap
    await run(ctx, `DROP TABLE ${q}`);
    await run(ctx, renameObjectSql(tq, table.name));
    const moves: Array<[string, string]> = [[pkName(tmp), pkName(table.name)]];
    for (const f of readable.fieldDescriptors) {
      if (!f.ignored && !f.derived) {
        moves.push([defaultName(tmp, f.physicalName), defaultName(table.name, f.physicalName)]);
      }
    }
    for (const fk of readable.foreignKeys.values()) {
      const { fields } = fkColumns(fk);
      moves.push([fkName(tmp, fields), fkName(table.name, fields)]);
    }
    await renameConstraints(ctx, moves);

    // 6. inbound foreign keys (and the unique indexes they need)
    for (const index of readable.indexes.values()) {
      const columns = fkKey(index.fields.map((f) => f.name));
      if (index.type === "unique" && inbound.some((fk) => fkKey(fk.refColumns) === columns)) {
        await run(ctx, createIndexSql(q, index, index.key, table.unfiltered));
      }
    }
    for (const [i, fk] of inbound.entries()) {
      const sql = inboundForeignKeySql(q, fk);
      if (fits[i]) {
        await run(ctx, sql);
      } else {
        ctx.logger.warn(leftDroppedWarning(table.name, fk, sql));
      }
    }
  });
}

/**
 * `recreateTable`: the table rebuilt under a temporary name and swapped in,
 * in one transaction (SQL Server's DDL is transactional, so a failure leaves
 * nothing behind).
 */
import { fkColumns, fkKey, isColumnTypeChanged } from "@atscript/db";

import {
  buildCreateTable,
  columnDefaultSql,
  constraintName,
  createIndexSql,
  defaultName,
  fkName,
  pkName,
} from "../ddl";
import { mssqlStringLiteral, qi } from "../dialect";
import { isVectorField } from "../vector";
import { readColumnsByName, readReferencingForeignKeys } from "./catalog";
import { fallbackValueSql, renameObjectSql } from "./column-ddl";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext } from "./context";
import { conversionGuardSql, convertExpr } from "./conversion";
import { liftInbound, restoreInbound } from "./dependants";
import { renameConstraints } from "./objects";
import { readOwnObjects, restoreOwnObjects } from "./own-objects";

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

/**
 * Recreates the bound table losslessly:
 * 0. reads what somebody added to it by hand (`readOwnObjects`: triggers,
 *    CHECK constraints, the indexes and unique constraints that are not the
 *    adapter's, change tracking), refusing first what a new table would not
 *    have;
 * 1. drops the foreign keys of other tables referencing it;
 * 2. creates the model's table under a temporary name (its self-references
 *    left out: `syncForeignKeys` adds them after; a column whose field
 *    declares no collation keeps the old column's);
 * 3. copies the model's stored columns the old table has (a computed one
 *    too: a field no longer derived keeps its values; a derived column is
 *    computed again), converted where the type changed — refused first when
 *    that would alter a value (`conversionGuardSql`) — a required column's
 *    NULL replaced, in the new type, by its default or its type's empty
 *    value (but a vector's, which has none: `isVectorField`);
 *    `IDENTITY_INSERT` when the identity is among them;
 * 4. moves the new identity past the old one's last value (an id of a
 *    deleted row is never given again);
 * 5. drops the old table, renames the new one and its `PK_` / `DF_` / `FK_`
 *    constraints, and makes the objects of step 0 again on it (after the
 *    copy: its triggers never fire on it), one that does not fit failing
 *    the rebuild;
 * 6. creates the unique indexes the inbound foreign keys need, and re-adds
 *    those that fit the new columns (the others are left dropped, warned).
 */
export async function recreateTable(ctx: TMssqlSyncContext): Promise<void> {
  const table = boundTable(ctx);
  const readable = table.readable;
  const q = table.quoted;
  const tmp = constraintName(`${table.name}__tmp_${Date.now().toString(36)}`);
  const tq = ctx.qualify(tmp);
  await ctx.transaction(async () => {
    // 0. what was added by hand
    const own = await readOwnObjects(ctx);

    // 1. inbound foreign keys of other tables
    const inbound = await liftInbound(
      ctx,
      (await readReferencingForeignKeys(ctx.exec(), q)).filter((fk) => fk.parentId !== fk.refId),
    );

    // 2. the new table
    const live = await readColumnsByName(ctx.exec(), q);
    await run(
      ctx,
      buildCreateTable(tq, readable.fieldDescriptors, readable.foreignKeys, {
        name: tmp,
        typeMapper: (f) => table.typeMapper(f),
        dialect: table.dialect,
        identity: table.identity,
        deferForeignKeysTo: new Set([table.name]),
        liveCollation: (column) => live.get(column)?.collation,
      }),
    );

    // 3. copy
    const copied = readable.storedDescriptors.filter((f) => live.has(f.physicalName));
    for (const f of copied) {
      const guard = conversionGuardSql(
        q,
        f.physicalName,
        live.get(f.physicalName)!.type,
        table.typeMapper(f),
      );
      if (guard) await run(ctx, guard);
    }
    if (copied.length > 0) {
      const columns = copied.map((f) => qi(f.physicalName)).join(", ");
      const values = copied
        .map((f) => {
          const c = qi(f.physicalName);
          const from = live.get(f.physicalName)!.type;
          const to = table.typeMapper(f);
          const retyped = isColumnTypeChanged(from, to);
          const value = retyped ? convertExpr(c, from, to) : c;
          // (a vector has no empty value: NOT NULL refuses a NULL)
          if (f.optional || f.isPrimaryKey || isVectorField(f)) return value;
          // (the fallback in the new type: COALESCE takes the type of higher precedence)
          return `COALESCE(${retyped ? `CAST(${value} AS ${to})` : value}, ${fallbackValueSql(f)})`;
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
      // the columns the new table gave a `DF_`
      if (!f.ignored && !f.derived && columnDefaultSql(f) !== undefined) {
        moves.push([defaultName(tmp, f.physicalName), defaultName(table.name, f.physicalName)]);
      }
    }
    for (const fk of readable.foreignKeys.values()) {
      const { fields } = fkColumns(fk);
      moves.push([fkName(tmp, fields), fkName(table.name, fields)]);
    }
    await renameConstraints(ctx, moves);
    await restoreOwnObjects(ctx, own);

    // 6. inbound foreign keys (and the unique indexes they need)
    for (const index of readable.indexes.values()) {
      const columns = fkKey(index.fields.map((f) => f.name));
      if (index.type === "unique" && inbound.some(({ fk }) => fkKey(fk.refColumns) === columns)) {
        await run(ctx, createIndexSql(q, index, index.key, table.unfiltered(index)));
      }
    }
    await restoreInbound(ctx, inbound);
  });
}

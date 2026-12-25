/**
 * The DDL of one managed plain or unique index: a new one, or a drifted one
 * replaced in place (`MssqlAdapter._syncIndexes`); also an index a column
 * change lifted (`restoreDependants`).
 */
import { fkKey } from "@atscript/db";
import type { TDbIndex } from "@atscript/db";

import { createIndexSql, filteredMembers } from "../ddl";
import { errorNumber } from "../driver/driver-error";
import { readReferencingForeignKeys } from "./catalog";
import { dropConstraintSql } from "./column-ddl";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext, TMssqlSyncTable } from "./context";
import { fitKeyLengths } from "./key-length";

/**
 * Creates `index` as `name` (its rule-3 text members narrowed first), or
 * with `replace` puts it in place of the live index of that name in one
 * statement (`DROP_EXISTING`), so a replacement SQL Server refuses keeps
 * the old index. An index that becomes filtered first loses the foreign keys
 * that use it, in the same transaction: SQL Server can neither drop nor
 * filter such an index, and no model declares them any more (a member a
 * foreign key references is never filtered, rule 22).
 *
 * @throws a clear message when several rows leave empty a member that allows
 *   one empty value (`unfiltered`: a derived field, a foreign-key target)
 */
export async function putIndex(
  ctx: TMssqlSyncContext,
  index: TDbIndex,
  name: string,
  replace: boolean,
): Promise<void> {
  const table = boundTable(ctx);
  const sql = createIndexSql(table.quoted, index, name, table.unfiltered);
  try {
    await fitKeyLengths(ctx, index);
    if (!replace) {
      await run(ctx, sql);
      return;
    }
    await ctx.transaction(async () => {
      if (filteredMembers(index, table.unfiltered).length > 0) {
        await dropForeignKeysOn(ctx, table, index);
      }
      await run(ctx, `${sql} WITH (DROP_EXISTING = ON)`);
    });
  } catch (error) {
    throw oneEmptyValue(table, index, name, error) ?? error;
  }
}

/** Drops the foreign keys (of any table) that reference exactly the columns of `index`. */
async function dropForeignKeysOn(
  ctx: TMssqlSyncContext,
  table: TMssqlSyncTable,
  index: TDbIndex,
): Promise<void> {
  const key = fkKey(index.fields.map((f) => f.name));
  for (const fk of await readReferencingForeignKeys(ctx.exec(), table.quoted)) {
    if (fkKey(fk.refColumns) === key) {
      await run(ctx, dropConstraintSql(ctx.qualify(fk.table, fk.schema), fk.name));
    }
  }
}

/**
 * The error of a unique index SQL Server refuses for several empty values
 * (1505, a `<NULL>` key) in members that allow one, else `undefined`.
 */
function oneEmptyValue(
  table: TMssqlSyncTable,
  index: TDbIndex,
  name: string,
  error: unknown,
): Error | undefined {
  if (errorNumber(error) !== 1505 || !(error as Error).message.includes("<NULL>")) {
    return undefined;
  }
  const members = index.fields.filter((f) => f.optional && table.unfiltered.has(f.name));
  if (members.length === 0) return undefined;
  const names = members.map((f) => `"${f.name}"`).join(", ");
  return new Error(
    `Unique index "${name}" of "${table.name}" allows only one empty value in ${names}, but several rows leave it empty: SQL Server cannot filter the unique index of a field a foreign key points at, or of a derived field. Fill or delete those rows, then sync again. (${(error as Error).message})`,
    { cause: error },
  );
}

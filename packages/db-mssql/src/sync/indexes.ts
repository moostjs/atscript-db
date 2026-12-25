/**
 * The DDL of one managed plain or unique index: a new one, or a drifted one
 * replaced in place (`MssqlAdapter._syncIndexes`); also an index a column
 * change lifted (`restoreDependants`). And the foreign keys an index change
 * drops: only those of the space's tables (`dropForeignKeysUsing`).
 */
import type { TDbIndex } from "@atscript/db";

import { createIndexSql, filteredMembers } from "../ddl";
import { errorNumber } from "../driver/driver-error";
import { readForeignKeysUsing, readObjectIds } from "./catalog";
import type { TLiveForeignKey } from "./catalog";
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
 * filter such an index, and no model declares them any more (an index whose
 * columns a foreign key references is never filtered, rule 22) — only those
 * of the space's tables, another is refused ({@link dropForeignKeysUsing}).
 *
 * @throws a clear message when several rows leave empty a member that allows
 *   one empty value (`unfiltered`: a derived field, a foreign key's target),
 *   or when a foreign key of a table outside the space uses an index that
 *   becomes filtered
 */
export async function putIndex(
  ctx: TMssqlSyncContext,
  index: TDbIndex,
  name: string,
  replace: boolean,
): Promise<void> {
  const table = boundTable(ctx);
  const unfiltered = table.unfiltered(index);
  const sql = createIndexSql(table.quoted, index, name, unfiltered);
  try {
    await fitKeyLengths(ctx, index);
    if (!replace) {
      await run(ctx, sql);
      return;
    }
    await ctx.transaction(async () => {
      if (filteredMembers(index, unfiltered).length > 0) {
        await dropForeignKeysUsing(
          ctx,
          name,
          `Unique index "${name}" of "${table.name}" can't become filtered, as no foreign key of the model points at it any more (a foreign key can't use a filtered index)`,
        );
      }
      await run(ctx, `${sql} WITH (DROP_EXISTING = ON)`);
    });
  } catch (error) {
    throw oneEmptyValue(table, index, name, error) ?? error;
  }
}

/**
 * Drops the foreign keys that use the index `name` of the bound table (in
 * the caller's transaction): SQL Server can neither drop nor filter an index
 * a foreign key uses (3723, 1907). They are the space's tables' own: each
 * table's foreign-key sync adds back those its model declares (bound to the
 * index that is there then). A foreign key of another table is never
 * dropped: the change is refused, and nothing is dropped.
 *
 * @param refusal - the refusal's first words: what does not happen to the index
 * @throws naming the foreign keys of tables outside the space
 */
export async function dropForeignKeysUsing(
  ctx: TMssqlSyncContext,
  name: string,
  refusal: string,
): Promise<void> {
  const table = boundTable(ctx);
  const fks = await readForeignKeysUsing(ctx.exec(), table.quoted, name);
  await refuseOutsideForeignKeys(ctx, fks, refusal);
  for (const fk of fks) {
    await run(ctx, dropConstraintSql(ctx.qualify(fk.table, fk.schema), fk.name));
  }
}

/**
 * Refuses a change that would drop a foreign key among `fks` of a table
 * outside the space (a hand-made table, a table safe mode keeps): no later
 * sync would add it back.
 *
 * @param refusal - the message's first words: what does not happen
 * @throws `refusal`, naming those foreign keys and what to do
 */
export async function refuseOutsideForeignKeys(
  ctx: TMssqlSyncContext,
  fks: readonly TLiveForeignKey[],
  refusal: string,
): Promise<void> {
  if (fks.length === 0) return;
  const space = await readObjectIds(ctx.exec(), ctx.spaceTables());
  const outside = fks.filter((fk) => !space.has(fk.parentId));
  if (outside.length === 0) return;
  const one = outside.length === 1;
  const names = outside.map((fk) => `"${fk.name}" of "${fk.schema}.${fk.table}"`).join(", ");
  throw new Error(
    `${refusal}: foreign key${one ? "" : "s"} ${names} ${one ? "uses" : "use"} it. Schema sync drops only the foreign keys of the model's tables: drop ${one ? "that foreign key" : "those foreign keys"} (or add ${one ? "its table" : "their tables"} to the model), then sync again.`,
  );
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
  const unfiltered = table.unfiltered(index);
  const members = index.fields.filter((f) => f.optional && unfiltered.has(f.name));
  if (members.length === 0) return undefined;
  const names = members.map((f) => `"${f.name}"`).join(", ");
  return new Error(
    `Unique index "${name}" of "${table.name}" allows only one empty value in ${names}, but several rows leave it empty: SQL Server cannot filter the unique index of a field a foreign key points at, or of a derived field. Fill or delete those rows, then sync again. (${(error as Error).message})`,
    { cause: error },
  );
}

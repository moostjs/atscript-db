import { isColumnTypeChanged } from "@atscript/db";
import type { TDbFieldMeta, TPrimaryKeyChange } from "@atscript/db";

import { dropIndexSql, isNullableField, primaryKeyDefinition } from "../ddl";
import { columnCollation, isTextType, mssqlCollateClause, sameCollation } from "../type-mapper";
import { readColumnsByName, readManagedSpatialIndexes, readPrimaryKey } from "./catalog";
import type { TLiveColumn } from "./catalog";
import { addSql, alterColumnSql, dropConstraintSql } from "./column-ddl";
import { boundTable, modelField, run } from "./context";
import type { TMssqlSyncContext, TMssqlSyncTable } from "./context";
import { conversionGuardSql } from "./conversion";
import { liftDependants, restoreDependants } from "./dependants";

/** A model column to re-declare, with its live state. */
type TRedeclare = { field: TDbFieldMeta; col: TLiveColumn; nullable: boolean };

/**
 * Re-declares columns at their model type and collation with `nullable`,
 * their dependants lifted and restored around the `ALTER`s (an indexed
 * column cannot change its nullability while indexed); a type change that
 * would alter a stored value is refused first (`conversionGuardSql`).
 */
async function redeclare(
  ctx: TMssqlSyncContext,
  table: TMssqlSyncTable,
  columns: readonly TRedeclare[],
): Promise<void> {
  if (columns.length === 0) return;
  for (const { field, col } of columns) {
    const guard = conversionGuardSql(table.quoted, col.name, col.type, table.typeMapper(field));
    if (guard) await run(ctx, guard);
  }
  const lifted = await liftDependants(
    ctx,
    columns.map((c) => c.col.name),
    "alter",
  );
  for (const { field, col, nullable } of columns) {
    const type = table.typeMapper(field);
    const collate = mssqlCollateClause(field, type, col.collation);
    await run(ctx, alterColumnSql(table.quoted, col.name, type, collate, nullable));
  }
  await restoreDependants(ctx, lifted);
}

/**
 * Rewrites the primary key in one transaction:
 * 1. the entering columns become NOT NULL at their model type;
 * 2. the live key is dropped (when there is one), its managed spatial
 *    indexes first (SQL Server keeps a key a spatial index needs; index
 *    sync creates them again);
 * 3. `ADD CONSTRAINT "PK_<t>" PRIMARY KEY (…)`;
 * 4. the leaving columns still in the model take the model's nullability,
 *    type and collation (`syncColumns` leaves them to this step).
 *
 * A live foreign key still referencing the old key makes the drop fail: the
 * core drops a retargeting child's first and refuses the other cases.
 */
export async function rebuildPrimaryKey(
  ctx: TMssqlSyncContext,
  change: TPrimaryKeyChange,
): Promise<void> {
  const table = boundTable(ctx);
  const q = table.quoted;
  await ctx.transaction(async () => {
    const live = await readColumnsByName(ctx.exec(), q);
    const pk = await readPrimaryKey(ctx.exec(), q);
    const liveKey = new Set(pk?.columns ?? []);
    const differs = (names: readonly string[], nullable: (f: TDbFieldMeta) => boolean) =>
      names.flatMap((name): TRedeclare[] => {
        const field = modelField(table, name);
        const col = live.get(name);
        if (!field || !col || field.derived) return [];
        const want = nullable(field);
        const type = table.typeMapper(field);
        const collation = isTextType(type) ? columnCollation(field) : undefined;
        const changed =
          col.nullable !== want ||
          isColumnTypeChanged(col.type, type) ||
          (collation !== undefined && !sameCollation(collation, col.collation));
        return changed ? [{ field, col, nullable: want }] : [];
      });

    await redeclare(
      ctx,
      table,
      differs(
        change.to.filter((c) => !liveKey.has(c)),
        () => false,
      ),
    );
    if (pk) {
      for (const name of await readManagedSpatialIndexes(ctx.exec(), q)) {
        await run(ctx, dropIndexSql(q, name));
      }
      await run(ctx, dropConstraintSql(q, pk.name));
    }
    if (change.to.length > 0) {
      await run(ctx, addSql(q, primaryKeyDefinition(table.name, change.to)));
    }
    await redeclare(
      ctx,
      table,
      differs(
        change.from.filter((c) => !change.to.includes(c)),
        isNullableField,
      ),
    );
  });
}

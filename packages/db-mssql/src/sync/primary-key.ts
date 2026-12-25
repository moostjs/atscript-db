import { isColumnTypeChanged } from "@atscript/db";
import type { TDbFieldMeta, TPrimaryKeyChange } from "@atscript/db";

import { pkName } from "../ddl";
import { qi } from "../dialect";
import { mssqlCollateClause } from "../type-mapper";
import { readColumns, readPrimaryKey } from "./catalog";
import type { TLiveColumn } from "./catalog";
import { alterColumnSql, dropConstraintSql } from "./column-ddl";
import { boundTable, modelField, run } from "./context";
import type { TMssqlSyncContext, TMssqlSyncTable } from "./context";
import { liftDependants, restoreDependants } from "./dependants";

/** A model column to re-declare, with its live state. */
type TRedeclare = { field: TDbFieldMeta; col: TLiveColumn; nullable: boolean };

/**
 * Re-declares columns at their model type with `nullable`, their
 * dependants lifted and restored around the `ALTER`s (an indexed column
 * cannot change its nullability while indexed).
 */
async function redeclare(
  ctx: TMssqlSyncContext,
  table: TMssqlSyncTable,
  columns: readonly TRedeclare[],
): Promise<void> {
  if (columns.length === 0) return;
  const lifted = await liftDependants(
    ctx,
    columns.map((c) => c.col.name),
    "alter",
  );
  for (const { field, col, nullable } of columns) {
    const type = table.typeMapper(field);
    await run(
      ctx,
      alterColumnSql(table.quoted, col.name, type, mssqlCollateClause(field, type), nullable),
    );
  }
  await restoreDependants(ctx, lifted);
}

/**
 * Rewrites the primary key in one transaction:
 * 1. the entering columns become NOT NULL at their model type;
 * 2. the live key is dropped (when there is one: `syncColumns` may have
 *    left it dropped);
 * 3. `ADD CONSTRAINT "PK_<t>" PRIMARY KEY (…)`;
 * 4. the leaving columns still in the model take the model's nullability
 *    and type (the column diff skipped them while they were keyed).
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
    const live = new Map((await readColumns(ctx.exec(), q)).map((c) => [c.name, c]));
    const pk = await readPrimaryKey(ctx.exec(), q);
    const liveKey = new Set(pk?.columns ?? []);
    const differs = (names: readonly string[], nullable: (f: TDbFieldMeta) => boolean) =>
      names.flatMap((name): TRedeclare[] => {
        const field = modelField(table, name);
        const col = live.get(name);
        if (!field || !col || field.derived) return [];
        const want = nullable(field);
        const changed =
          col.nullable !== want || isColumnTypeChanged(col.type, table.typeMapper(field));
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
    if (pk) await run(ctx, dropConstraintSql(q, pk.name));
    if (change.to.length > 0) {
      await run(
        ctx,
        `ALTER TABLE ${q} ADD CONSTRAINT ${qi(pkName(table.name))} PRIMARY KEY (${change.to.map((c) => qi(c)).join(", ")})`,
      );
    }
    await redeclare(
      ctx,
      table,
      differs(
        change.from.filter((c) => !change.to.includes(c)),
        (f) => f.optional && !f.isPrimaryKey,
      ),
    );
  });
}

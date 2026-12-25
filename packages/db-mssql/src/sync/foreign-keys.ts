/**
 * Foreign-key constraint sync: every constraint `NO ACTION` (Atscript DB runs
 * cascades and set-null itself), matched by its sorted local columns.
 */
import { fkKey } from "@atscript/db";
import type { TForeignKeyDiffOptions } from "@atscript/db";

import { assertReferenceable, foreignKeyDefinition } from "../ddl";
import { readForeignKeys } from "./catalog";
import { dropConstraintSql } from "./column-ddl";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext } from "./context";

/**
 * The primitives of the core's foreign-key diff (`syncForeignKeysWithDiff`):
 * the live constraints, a drop, and an add `WITH CHECK` (the default: the
 * existing rows are validated, a missing parent fails it with 547).
 */
export function foreignKeyDiffOptions(
  ctx: TMssqlSyncContext,
  dryRun: boolean,
): TForeignKeyDiffOptions {
  const table = boundTable(ctx);
  return {
    dryRun,
    listExisting: () => readForeignKeys(ctx.exec(), table.quoted),
    dropConstraint: (name) => run(ctx, dropConstraintSql(table.quoted, name)),
    addConstraint: (fk) => {
      assertReferenceable(fk);
      return run(ctx, `ALTER TABLE ${table.quoted} ADD ${foreignKeyDefinition(table.name, fk)}`);
    },
  };
}

/** Drops the live foreign keys whose sorted local columns are among `keys`. */
export async function dropForeignKeys(
  ctx: TMssqlSyncContext,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  const table = boundTable(ctx);
  const wanted = new Set(keys);
  for (const [name, columns] of await readForeignKeys(ctx.exec(), table.quoted)) {
    if (wanted.has(fkKey(columns))) await run(ctx, dropConstraintSql(table.quoted, name));
  }
}

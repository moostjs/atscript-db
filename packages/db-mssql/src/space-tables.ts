/**
 * The tables of a `DbSpace`, as its `MssqlAdapter`s register them. The
 * space lists the fields foreign keys reference (`getReferencedFields`), but
 * neither which tables declare those foreign keys nor which fields go
 * together, and index sync needs both: an index stays plain only for a
 * foreign key referencing exactly its columns (rule 22), and only the
 * foreign keys of the space's tables may be dropped for an index (their own
 * sync puts back the ones their model declares).
 */
import { fkColumns, fkKey } from "@atscript/db";
import type { AtscriptDbReadable, DbSpace, TDbForeignKey } from "@atscript/db";

import { quoteTableName } from "./quote";

const tablesBySpace = new WeakMap<DbSpace, Set<AtscriptDbReadable>>();

/** Adds `table` (a view is no table) to the tables of `space`. */
export function registerSpaceTable(space: DbSpace, table: AtscriptDbReadable): void {
  if (table.isView) return;
  let tables = tablesBySpace.get(space);
  if (!tables) tablesBySpace.set(space, (tables = new Set()));
  tables.add(table);
}

/** The tables of `space`; without a space, `own` alone. */
function tablesOf(
  space: DbSpace | undefined,
  own: AtscriptDbReadable,
): Iterable<AtscriptDbReadable> {
  return (space && tablesBySpace.get(space)) ?? [own];
}

/** The quoted names (`"s"."t"`) of the tables of `space`; without a space, of `own` alone. */
export function spaceTableNames(space: DbSpace | undefined, own: AtscriptDbReadable): string[] {
  return [...tablesOf(space, own)].map((t) =>
    quoteTableName(t.schema ? `${t.schema}.${t.tableName}` : t.tableName),
  );
}

/**
 * The column sets ({@link fkKey} of the physical columns) that foreign keys
 * of the space's tables reference on `target`.
 */
export function referencedColumnSets(
  space: DbSpace | undefined,
  target: AtscriptDbReadable,
): Set<string> {
  const sets = new Set<string>();
  for (const table of tablesOf(space, target)) {
    let foreignKeys: Iterable<TDbForeignKey>;
    try {
      foreignKeys = table.foreignKeys.values();
    } catch {
      // a model that fails to build reports that on its own access
      continue;
    }
    for (const fk of foreignKeys) {
      if (fk.targetTable === target.tableName && fk.targetSchema === target.schema) {
        sets.add(fkKey(fkColumns(fk).targetFields));
      }
    }
  }
  return sets;
}

/**
 * Column changes: `syncColumns` (renames, adds, backfills, type /
 * nullability / default changes) and the drops — each call one transaction,
 * every decision taken from catalog reads before the DDL (a DDL error ends
 * the transaction on the server).
 */
import { isColumnTypeChanged } from "@atscript/db";
import type {
  TColumnDiff,
  TDbFieldMeta,
  TExistingColumn,
  TSyncChanges,
  TSyncColumnResult,
} from "@atscript/db";
import { isFillValue } from "@atscript/db-sql-tools";

import {
  columnDefaultSql,
  defaultName,
  dropIndexSql,
  fkName,
  isIncrement,
  isNullableField,
  isPlainOrUnique,
} from "../ddl";
import { qi } from "../dialect";
import { MAX_TEXT_TYPE, mssqlCollateClause } from "../type-mapper";
import { isVectorField } from "../vector";
import { readColumns, readColumnsByName, readForeignKeys, readManagedIndexesOver } from "./catalog";
import type { TLiveColumn } from "./catalog";
import {
  addColumnSql,
  addDefaultSql,
  addSql,
  alterColumnSql,
  backfillSql,
  dropColumnsSql,
  dropConstraintSql,
  rebuildColumnSql,
  renameColumnSql,
} from "./column-ddl";
import { boundTable, modelField, run } from "./context";
import type { TMssqlSyncContext, TMssqlSyncTable } from "./context";
import { conversionGuardSql, isLossyConversion } from "./conversion";
import { derivedColumnSql } from "./derived";
import { liftDependants, restoreDependants } from "./dependants";
import type { TLifted } from "./dependants";
import { isRule3Text, reportedType } from "./key-length";
import { modelDefault } from "./live-type";
import { hasRows, renameConstraints } from "./objects";

/**
 * The live columns of `quoted` for the column diff: the type (a rule-3 text
 * column reports the model's, see `reportedType`), NOT NULL, key membership,
 * the default in the model's form (`modelDefault`) — but the empty value an
 * added required column was given (`isFillValue`, see `addColumnSql`): it is
 * none of the model's — the collation of a text column, `generated` for a
 * computed column (no default: its expression is compared through the
 * stored snapshot). A column this sync renames is read for the field under
 * its old name.
 */
export async function existingColumns(
  ctx: TMssqlSyncContext,
  quoted: string,
): Promise<TExistingColumn[]> {
  const table = ctx.table;
  const descriptors = (table?.readable.fieldDescriptors ?? []).filter((f) => !f.ignored);
  const fields = new Map(descriptors.map((f) => [f.physicalName, f]));
  for (const f of descriptors) {
    if (f.renamedFrom && !fields.has(f.renamedFrom)) fields.set(f.renamedFrom, f);
  }
  return (await readColumns(ctx.exec(), quoted)).map((col) => {
    const field = fields.get(col.name);
    const dflt = col.computed ? undefined : modelDefault(col.dfDef ?? null, col.identity);
    const filled = !col.nullable && dflt !== undefined && field && isFillValue(field, dflt);
    const existing: TExistingColumn = {
      name: col.name,
      type: reportedType(field, col, field && table!.typeMapper(field)),
      notnull: !col.nullable,
      pk: col.pk,
      dflt_value: filled ? undefined : dflt,
    };
    if (col.collation !== undefined) existing.collation = col.collation;
    if (col.computed) existing.generated = true;
    return existing;
  });
}

/** A column `syncColumns` alters: the model's type, collation and nullability against the live column. */
interface TAlter {
  field: TDbFieldMeta;
  col: TLiveColumn;
  type: string;
  collate: string;
  /** Its type or collation changes. */
  retype: boolean;
  /** Rebuilt through a scratch column (`rebuildColumnSql`). */
  rebuild: boolean;
  nullable: boolean;
}

/**
 * The columns `syncColumns` alters: those whose type, nullability or
 * collation changes, an IDENTITY removed (rebuilt), and a rule-3 text column
 * whose key length follows its default. A column leaving the primary key is
 * left to `rebuildPrimaryKey`, which re-declares it once the key moved (a
 * skipped rebuild then changes nothing). Nullability is the model's only
 * where the diff changes it.
 */
function plannedAlters(
  table: TMssqlSyncTable,
  diff: TColumnDiff,
  live: ReadonlyMap<string, TLiveColumn>,
): Map<string, TAlter> {
  const leaving = new Set(
    diff.primaryKeyChanged?.from.filter((c) => !diff.primaryKeyChanged!.to.includes(c)),
  );
  const nullability = new Map(
    diff.nullableChanged.map(({ field }) => [field.physicalName, isNullableField(field)]),
  );
  const collated = new Set((diff.collationChanged ?? []).map(({ field }) => field.physicalName));
  const fields = new Map<string, TDbFieldMeta>();
  const rebuilt = new Set<string>();
  for (const { field } of [
    ...diff.typeChanged,
    ...diff.nullableChanged,
    ...(diff.collationChanged ?? []),
  ]) {
    fields.set(field.physicalName, field);
  }
  for (const { field, oldDefault } of diff.defaultChanged) {
    const col = live.get(field.physicalName);
    if (oldDefault === "fn:increment" && !isIncrement(field)) {
      fields.set(field.physicalName, field);
      rebuilt.add(field.physicalName);
    } else if (
      col &&
      isRule3Text(field) &&
      isColumnTypeChanged(col.type, table.typeMapper(field))
    ) {
      // a rule-3 text column keyed by its default (or no longer)
      fields.set(field.physicalName, field);
    }
  }
  const alters = new Map<string, TAlter>();
  for (const [name, field] of fields) {
    const col = live.get(name);
    if (!col || leaving.has(name)) continue;
    const type = table.typeMapper(field);
    const rebuild = rebuilt.has(name) || isLossyConversion(col.type, type);
    alters.set(name, {
      field,
      col,
      type,
      collate: mssqlCollateClause(field, type, col.collation),
      retype: rebuild || collated.has(name) || isColumnTypeChanged(col.type, type),
      rebuild,
      nullable: nullability.get(name) ?? col.nullable,
    });
  }
  return alters;
}

/**
 * The live columns `syncColumns(diff)` changes in a way SQL Server refuses
 * while the table's full-text index covers them (7614), under their names
 * before the sync. Read before its transaction, outside which the index is
 * released (`releaseFullText`; inside one it cannot be: 574):
 * - the columns it retypes ({@link plannedAlters}: a type, length or
 *   collation change, an IDENTITY removed — a default that moves no
 *   rule-3 key length is none);
 * - a derived column renamed (dropped and added again);
 * - a rule-3 member of a model index still `NVARCHAR(MAX)`: restoring the
 *   index after a lift narrows it (`fitKeyLengths`), as index sync would.
 */
export async function structuralColumns(
  ctx: TMssqlSyncContext,
  diff: TColumnDiff,
): Promise<string[]> {
  const table = boundTable(ctx);
  const live = await readColumnsByName(ctx.exec(), table.quoted);
  // under the names they have once renamed, as `syncColumns` reads them
  const renamed = new Map(
    diff.renamed.filter((r) => !r.field.derived).map((r) => [r.oldName, r.field.physicalName]),
  );
  const named = new Map([...live].map(([name, col]) => [renamed.get(name) ?? name, col]));
  const names = [...plannedAlters(table, diff, named).values()]
    .filter((a) => a.retype)
    .map((a) => a.col.name);
  names.push(...diff.renamed.filter((r) => r.field.derived).map((r) => r.oldName));
  for (const index of table.readable.indexes.values()) {
    if (!isPlainOrUnique(index)) continue;
    for (const { name } of index.fields) {
      const field = modelField(table, name);
      const col = named.get(name);
      if (field && isRule3Text(field) && col?.type === MAX_TEXT_TYPE) names.push(col.name);
    }
  }
  return names;
}

/** A required `@db.search.vector` field. */
const isRequiredVector = (f: TDbFieldMeta): boolean => isVectorField(f) && !isNullableField(f);

/**
 * Why schema sync can't make the vector changes of `changes` (a vector has
 * no empty value to fill in: `isVectorField`), one text each:
 * - a new required vector field on a table with rows;
 * - a vector field becoming required while a row has none (not in safe
 *   mode, which keeps the nullability).
 *
 * None on a `drop` table that a type change creates afresh. Read under the
 * names the table and columns have before the sync.
 */
export async function unfilledVectors(
  ctx: TMssqlSyncContext,
  changes: TSyncChanges,
): Promise<string[]> {
  const { diff } = changes;
  if (!diff || (changes.syncMethod === "drop" && diff.typeChanged.length > 0)) return [];
  const added = diff.added.filter(isRequiredVector);
  const required = changes.safe
    ? []
    : diff.nullableChanged.map(({ field }) => field).filter(isRequiredVector);
  if (added.length + required.length === 0) return [];
  const table = boundTable(ctx);
  const refusals: string[] = [];
  if (added.length > 0 && (await hasRows(ctx, changes.renamedFrom))) {
    for (const f of added) {
      refusals.push(
        `"${f.path}" of ${table.name} is a new required vector field, and the rows of the table have no vector for it (a vector has no empty value). Add it as optional, sync, fill it, then make it required.`,
      );
    }
  }
  const quoted =
    changes.renamedFrom === undefined ? table.quoted : ctx.qualify(changes.renamedFrom);
  for (const f of required) {
    const column = diff.renamed.find((r) => r.field.physicalName === f.physicalName)?.oldName;
    if (await holdsNull(ctx, quoted, column ?? f.physicalName)) {
      refusals.push(
        `"${f.path}" of ${table.name} becomes required, and some rows have no vector (a vector has no empty value). Fill the vectors first, then make it required.`,
      );
    }
  }
  return refusals;
}

/** Whether `column` of the table `quoted` holds a NULL. */
async function holdsNull(ctx: TMssqlSyncContext, quoted: string, column: string): Promise<boolean> {
  const sql = `SELECT CASE WHEN EXISTS (SELECT 1 FROM ${quoted} WHERE ${qi(column)} IS NULL) THEN 1 ELSE 0 END AS "present"`;
  ctx.log(sql);
  return (await ctx.exec().get<{ present: number }>(sql))?.present === 1;
}

/**
 * Applies a column diff in one transaction:
 * 1. renames (and the `DF_` / `FK_` names that follow them), the computed
 *    columns and managed indexes over them lifted till step 9;
 * 2. adds: the regular columns, then the derived ones in one statement;
 * 3. refuses a type change that would alter a stored value
 *    (`conversionGuardSql`);
 * 4. lifts the dependants of the columns whose type, collation, nullability
 *    or key length changes ({@link liftDependants});
 * 5. the type and collation (`ALTER COLUMN`, or the scratch-column rebuild
 *    of a float turning into text or of an IDENTITY removed), a column
 *    keeping its live nullability — so a backfill writes the new type;
 * 6. backfills of the columns becoming required (but a vector's);
 * 7. the nullability;
 * 8. default changes;
 * 9. restores the lifted dependants (their defaults as they were, but those
 *    of step 8).
 *
 * The nullability and defaults change only as the diff says (safe mode
 * hands none over); a primary-key column keeps its live nullability:
 * `rebuildPrimaryKey` owns the key.
 */
export async function syncColumns(
  ctx: TMssqlSyncContext,
  diff: TColumnDiff,
): Promise<TSyncColumnResult> {
  const table = boundTable(ctx);
  const q = table.quoted;
  return ctx.transaction(async () => {
    // 1. renames
    const renames = await renameColumns(ctx, table, diff.renamed);

    // 2. adds
    const derivedAdds: string[] = [];
    for (const field of [...diff.added, ...renames.readds]) {
      if (field.derived) {
        derivedAdds.push(derivedColumnSql(field, table));
      } else {
        await run(ctx, addColumnSql(table, field));
      }
    }
    if (derivedAdds.length > 0) await run(ctx, addSql(q, ...derivedAdds));

    // 3. conversions that would alter a value
    const live = await readColumnsByName(ctx.exec(), q);
    const alters = plannedAlters(table, diff, live);
    for (const { col, type } of alters.values()) {
      const guard = conversionGuardSql(q, col.name, col.type, type);
      if (guard) await run(ctx, guard);
    }

    // 4. lift
    const lifted = await liftDependants(ctx, [...alters.keys()], "alter");

    // 5. type and collation
    const nullableNow = new Map<string, boolean>();
    for (const [name, a] of alters) {
      if (!a.retype) {
        nullableNow.set(name, a.col.nullable);
        continue;
      }
      const nullable = a.rebuild || a.col.nullable || a.nullable;
      const statements = a.rebuild
        ? rebuildColumnSql(q, a.col, a.type, a.collate, true)
        : [alterColumnSql(q, name, a.type, a.collate, nullable)];
      for (const sql of statements) await run(ctx, sql);
      nullableNow.set(name, nullable);
    }

    // 6. backfills (none of a vector, which has no empty value: `syncRefusals`
    // refuses the change while a row has none)
    for (const { field } of diff.nullableChanged) {
      if (!field.optional && !isVectorField(field)) await run(ctx, backfillSql(q, field));
    }

    // 7. nullability
    for (const [name, a] of alters) {
      if (nullableNow.get(name) !== a.nullable) {
        await run(ctx, alterColumnSql(q, name, a.type, a.collate, a.nullable));
      }
    }

    // 8. default changes
    const replaced = new Set(diff.defaultChanged.map(({ field }) => field.physicalName));
    for (const { field } of diff.defaultChanged) {
      const name = field.physicalName;
      const dfName = live.get(name)?.dfName;
      if (dfName && !lifted.defaults.some((df) => df.name === dfName)) {
        await run(ctx, dropConstraintSql(q, dfName));
      }
      const value = columnDefaultSql(field);
      if (value !== undefined) {
        await run(ctx, addDefaultSql(q, defaultName(table.name, name), name, value));
      }
    }

    // 9. restore (the renames' last: their indexes as the model has them now)
    await restoreDependants(ctx, lifted, replaced);
    if (renames.lifted) await restoreDependants(ctx, renames.lifted);
    return {
      added: diff.added.map((f) => f.physicalName),
      renamed: diff.renamed.map((r) => r.field.physicalName),
    };
  });
}

/**
 * The renames, then the `DF_` / `FK_` constraints named after an old column
 * renamed along (a name that is not the adapter's, or whose target is taken,
 * stays). A derived column cannot be renamed (4928): it is dropped, and
 * returned to be added under its new name. A column that computed columns
 * read, or that a filtered index's filter names, cannot be renamed while they
 * exist (15336, 4922): they are lifted (with the other managed indexes over
 * it), and the lift returned for the caller to restore once the column has
 * its other changes too.
 */
async function renameColumns(
  ctx: TMssqlSyncContext,
  table: TMssqlSyncTable,
  renames: TColumnDiff["renamed"],
): Promise<{ readds: TDbFieldMeta[]; lifted?: TLifted }> {
  if (renames.length === 0) return { readds: [] };
  const q = table.quoted;
  const live = await readColumnsByName(ctx.exec(), q);
  const readds: TDbFieldMeta[] = [];
  const plain: TColumnDiff["renamed"] = [];
  for (const rename of renames) {
    if (live.get(rename.oldName)?.computed) {
      await dropIndexesForColumns(ctx, [rename.oldName]);
      await run(ctx, dropColumnsSql(q, [rename.oldName]));
      readds.push(rename.field);
    } else {
      plain.push(rename);
    }
  }
  const lifted = await liftDependants(
    ctx,
    plain.map((r) => r.oldName),
    "rename",
  );
  for (const { field, oldName } of plain) {
    await run(ctx, renameColumnSql(q, oldName, field.physicalName));
  }

  // the constraint names that follow
  const oldOf = new Map(plain.map((r) => [r.field.physicalName, r.oldName]));
  const moves: Array<[from: string, to: string]> = [];
  for (const { field, oldName } of plain) {
    const df = live.get(oldName)?.dfName;
    if (df === defaultName(table.name, oldName)) {
      moves.push([df, defaultName(table.name, field.physicalName)]);
    }
  }
  for (const [name, columns] of await readForeignKeys(ctx.exec(), q)) {
    const old = columns.map((c) => oldOf.get(c) ?? c);
    if (old.some((c, i) => c !== columns[i]) && name === fkName(table.name, old)) {
      moves.push([name, fkName(table.name, columns)]);
    }
  }
  await renameConstraints(ctx, moves);
  return { readds, lifted };
}

/**
 * Drops columns in one transaction: only those that still exist; each one's
 * default, the table's foreign keys over it and its managed indexes first;
 * the computed columns before the others.
 */
export async function dropColumns(
  ctx: TMssqlSyncContext,
  columns: readonly string[],
): Promise<void> {
  const table = boundTable(ctx);
  const q = table.quoted;
  await ctx.transaction(async () => {
    const live = await readColumnsByName(ctx.exec(), q);
    const present = columns.filter((c) => live.has(c));
    if (present.length === 0) return;
    for (const [name, fkColumns] of await readForeignKeys(ctx.exec(), q)) {
      if (fkColumns.some((c) => present.includes(c))) await run(ctx, dropConstraintSql(q, name));
    }
    await dropIndexesForColumns(ctx, present);
    for (const col of live.values()) {
      if (col.dfName && present.includes(col.name)) {
        await run(ctx, dropConstraintSql(q, col.dfName));
      }
    }
    const computed = present.filter((c) => live.get(c)!.computed);
    const stored = present.filter((c) => !live.get(c)!.computed);
    if (computed.length > 0) await run(ctx, dropColumnsSql(q, computed));
    if (stored.length > 0) await run(ctx, dropColumnsSql(q, stored));
  });
}

/** Drops the managed (`atscript__…`) indexes over `columns`, one statement each. */
export async function dropIndexesForColumns(
  ctx: TMssqlSyncContext,
  columns: readonly string[],
): Promise<void> {
  const table = boundTable(ctx);
  for (const name of await readManagedIndexesOver(ctx.exec(), table.quoted, columns)) {
    await run(ctx, dropIndexSql(table.quoted, name));
  }
}

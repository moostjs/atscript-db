/**
 * Lift and restore of what depends on columns: SQL Server refuses to alter a
 * column that a default (type change), an index, the primary key, a foreign
 * key or a computed column depends on (5074), and an error there ends the
 * transaction. So the adapter drops its own dependants, alters, and puts them
 * back, in the caller's transaction, deciding everything from catalog reads
 * made before the DDL. Hand-made indexes, unique and check constraints are
 * never lifted: the ALTER then fails with the server's 5074, which names them.
 */
import { fkColumns, fkKey, isColumnTypeChanged } from "@atscript/db";
import type { TDbForeignKey } from "@atscript/db";

import { createIndexSql, dropIndexSql, foreignKeyDefinition, primaryKeyDefinition } from "../ddl";
import { qi } from "../dialect";
import { columnCollation, isTextType, sameCollation } from "../type-mapper";
import {
  readColumnsByName,
  readDatabaseCollation,
  readDependants,
  readManagedIndexesOver,
} from "./catalog";
import type { TColumnDependants, TLiveColumn, TLiveForeignKey } from "./catalog";
import { addSql, alterColumnSql, dropColumnsSql, dropConstraintSql } from "./column-ddl";
import { boundTable, modelField, run } from "./context";
import type { TMssqlSyncContext } from "./context";
import { derivedColumnSql } from "./derived";

/** What a lift drops: `alter` — everything of the adapter's; `rename` — the computed columns reading them. */
export type TLiftScope = "alter" | "rename";

/** An inbound foreign key a lift dropped, and whether it fits the altered columns again. */
export interface TLiftedInbound {
  fk: TLiveForeignKey;
  /**
   * The referencing columns' live type equals the referenced columns' new
   * one, and so does their collation — or they take it ({@link follow}).
   */
  fits: boolean;
  /** The `ALTER COLUMN`s giving referencing columns the new collation, run before the re-add. */
  follow: string[];
}

/** A live primary key: its name and columns in key order. */
type TLivePrimaryKey = { name: string; columns: string[] };

/** What {@link liftDependants} dropped, as read, for {@link restoreDependants}. */
export interface TLifted {
  scope: TLiftScope;
  /** The columns lifted for. */
  columns: readonly string[];
  defaults: TColumnDependants["defaults"];
  /** The primary key, dropped to be added back. */
  pk?: TLivePrimaryKey;
  /** The primary key, dropped to stay so: a key change follows (`rebuildPrimaryKey` adds the new one). */
  keptPk?: TLivePrimaryKey;
  /** The managed (`atscript__…`) indexes dropped. */
  indexes: string[];
  computed: TColumnDependants["computed"];
  ownForeignKeys: TLiveForeignKey[];
  inboundForeignKeys: TLiftedInbound[];
}

const nothing = (columns: readonly string[], scope: TLiftScope): TLifted => ({
  scope,
  columns,
  defaults: [],
  indexes: [],
  computed: [],
  ownForeignKeys: [],
  inboundForeignKeys: [],
});

/**
 * Drops this adapter's dependants of `columns` (inside the caller's
 * transaction), in this order: inbound foreign keys, own foreign keys,
 * the indexes on the computed columns reading them and those columns, the
 * other managed indexes, the primary key, the defaults. Scope `rename` drops
 * only the computed columns and their indexes.
 */
export async function liftDependants(
  ctx: TMssqlSyncContext,
  columns: readonly string[],
  scope: TLiftScope,
  opts?: { keepPkDropped?: boolean },
): Promise<TLifted> {
  const table = boundTable(ctx);
  const lifted = nothing(columns, scope);
  if (columns.length === 0) return lifted;
  const q = table.quoted;
  const deps = await readDependants(ctx.exec(), q, columns);
  const computedCols = deps.computed.map((c) => c.col);
  const computedIndexes =
    computedCols.length > 0 ? await readManagedIndexesOver(ctx.exec(), q, computedCols) : [];
  lifted.computed = deps.computed;

  if (scope === "rename") {
    lifted.indexes = computedIndexes;
    for (const name of computedIndexes) await run(ctx, dropIndexSql(q, name));
    if (computedCols.length > 0) await run(ctx, dropColumnsSql(q, computedCols));
    return lifted;
  }

  const managed = deps.indexes.filter((i) => !i.pk && i.name.startsWith("atscript__"));
  // the primary key's index: named as the constraint, its columns in key order
  const pkIndex = deps.indexes.find((i) => i.pk);
  const pk = pkIndex && { name: pkIndex.name, columns: pkIndex.columns };
  if (opts?.keepPkDropped) lifted.keptPk = pk;
  else lifted.pk = pk;
  lifted.indexes = [...new Set([...computedIndexes, ...managed.map((i) => i.name)])];
  lifted.defaults = deps.defaults;
  lifted.ownForeignKeys = deps.ownForeignKeys;

  // the drops (the inbound foreign keys' fit read first)
  lifted.inboundForeignKeys = await liftInbound(ctx, deps.inboundForeignKeys, columns);
  for (const fk of lifted.ownForeignKeys) await run(ctx, dropConstraintSql(q, fk.name));
  for (const name of computedIndexes) await run(ctx, dropIndexSql(q, name));
  if (computedCols.length > 0) await run(ctx, dropColumnsSql(q, computedCols));
  for (const name of lifted.indexes) {
    if (!computedIndexes.includes(name)) await run(ctx, dropIndexSql(q, name));
  }
  if (pk) await run(ctx, dropConstraintSql(q, pk.name));
  for (const df of deps.defaults) await run(ctx, dropConstraintSql(q, df.name));
  return lifted;
}

/**
 * Drops the foreign keys of other tables referencing the bound table (the
 * lift's first DDL), having read before whether each fits the table again
 * once its columns have their model type and collation (a failing
 * `ADD CONSTRAINT` would end the transaction): every referencing column
 * whose referenced column is among `changed` (all of them without it) has
 * the same live type and, for text, the same collation. A referencing
 * column that differs in its collation alone takes the new one when
 * nothing else holds it — no index, computed column or other foreign key —
 * as SQL Server wants both ends equal (1757).
 */
export async function liftInbound(
  ctx: TMssqlSyncContext,
  inbound: readonly TLiveForeignKey[],
  changed?: readonly string[],
): Promise<TLiftedInbound[]> {
  const table = boundTable(ctx);
  const own = inbound.length > 0 ? await readColumnsByName(ctx.exec(), table.quoted) : undefined;
  let dbCollation: string | undefined;
  /** The type and collation a column has after the change (the model's; an undeclared collation stays). */
  const target = async (
    column: string,
  ): Promise<{ type: string; collation?: string } | undefined> => {
    const field = modelField(table, column);
    if (!field) return undefined;
    const type = table.typeMapper(field);
    if (!isTextType(type)) return { type };
    const collation =
      columnCollation(field) ??
      own?.get(column)?.collation ??
      (dbCollation ??= await readDatabaseCollation(ctx.exec()));
    return { type, collation };
  };
  const childColumns = new Map<string, Map<string, TLiveColumn>>();
  const lifted: TLiftedInbound[] = [];
  for (const fk of inbound) {
    const child = ctx.qualify(fk.table, fk.schema);
    let live = childColumns.get(child);
    if (!live) childColumns.set(child, (live = await readColumnsByName(ctx.exec(), child)));
    let fits = true;
    const follow: string[] = [];
    for (const [i, refCol] of fk.refColumns.entries()) {
      if (changed && !changed.includes(refCol)) continue;
      const want = await target(refCol);
      const have = live.get(fk.columns[i]!);
      if (!want || !have || isColumnTypeChanged(have.type, want.type)) {
        fits = false;
      } else if (want.collation !== undefined && !sameCollation(want.collation, have.collation)) {
        if (await heldOnlyBy(ctx, child, have.name, fk)) {
          const collate = ` COLLATE ${want.collation}`;
          follow.push(alterColumnSql(child, have.name, have.type, collate, have.nullable));
        } else {
          fits = false;
        }
      }
    }
    lifted.push({ fk, fits, follow });
  }
  for (const { fk } of lifted) {
    await run(ctx, dropConstraintSql(ctx.qualify(fk.table, fk.schema), fk.name));
  }
  return lifted;
}

/** Whether `fk` is the only dependant of `column` of `quoted` an `ALTER COLUMN` would stop at (a default is none). */
async function heldOnlyBy(
  ctx: TMssqlSyncContext,
  quoted: string,
  column: string,
  fk: TLiveForeignKey,
): Promise<boolean> {
  const deps = await readDependants(ctx.exec(), quoted, [column]);
  return (
    deps.indexes.length === 0 &&
    deps.computed.length === 0 &&
    deps.inboundForeignKeys.length === 0 &&
    deps.ownForeignKeys.every((f) => f.name === fk.name)
  );
}

/** A referential action as `sys.foreign_keys` describes it (`NO_ACTION`) in DDL (`NO ACTION`). */
const action = (desc: string): string => desc.replace(/_/g, " ");

/** A foreign key over the primary key `pk` (which stays dropped). */
const onKey = (fk: TLiveForeignKey, pk: TLivePrimaryKey | undefined): boolean =>
  pk !== undefined && fkKey(fk.refColumns) === fkKey(pk.columns);

/**
 * Re-adds the foreign keys {@link liftInbound} dropped, as they were, when
 * they fit — their referencing columns given the new collation first where
 * they follow; the others are left dropped with a warning (the referencing
 * table's own sync re-adds them once its column follows). One over `keptPk`
 * (which stays dropped) stays dropped too.
 */
export async function restoreInbound(
  ctx: TMssqlSyncContext,
  inbound: readonly TLiftedInbound[],
  keptPk?: TLivePrimaryKey,
): Promise<void> {
  const table = boundTable(ctx);
  for (const { fk, fits, follow } of inbound) {
    if (onKey(fk, keptPk)) continue;
    const sql = addSql(
      ctx.qualify(fk.table, fk.schema),
      `CONSTRAINT ${qi(fk.name)} FOREIGN KEY (${fk.columns.map((c) => qi(c)).join(", ")}) ` +
        `REFERENCES ${table.quoted} (${fk.refColumns.map((c) => qi(c)).join(", ")}) ` +
        `ON DELETE ${action(fk.onDelete)} ON UPDATE ${action(fk.onUpdate)}`,
    );
    if (fits) {
      for (const ddl of follow) await run(ctx, ddl);
      await run(ctx, sql);
    } else {
      ctx.logger.warn(
        `[atscript/db-mssql] foreign key "${fk.name}" of "${fk.schema}.${fk.table}" is left dropped: its columns no longer match "${table.name}" (${fk.refColumns.join(", ")}). The sync of "${fk.table}" re-adds it once they match; else re-add it with: ${sql}`,
      );
    }
  }
}

/**
 * Re-creates what {@link liftDependants} dropped — from the model where the
 * model has it, else from the live definition — in this order: the defaults
 * as they were (not those of `replacedDefaults`: the caller sets the
 * model's), the primary key (unless kept dropped), the computed columns,
 * the managed indexes the model still declares, the own foreign keys the
 * model still declares, and the inbound foreign keys that fit (the others
 * are left dropped with a warning: the referencing table's own sync re-adds
 * them once its column follows). After a `rename` lift: the model's derived
 * columns and their indexes only (a computed column the model does not have
 * read the old name).
 */
export async function restoreDependants(
  ctx: TMssqlSyncContext,
  lifted: TLifted,
  replacedDefaults?: ReadonlySet<string>,
): Promise<void> {
  const table = boundTable(ctx);
  const q = table.quoted;
  const alter = lifted.scope === "alter";

  // 1. defaults
  for (const df of lifted.defaults) {
    if (replacedDefaults?.has(df.col)) continue;
    await run(ctx, addSql(q, `CONSTRAINT ${qi(df.name)} DEFAULT ${df.def} FOR ${qi(df.col)}`));
  }

  // 2. primary key
  if (lifted.pk) await run(ctx, addSql(q, primaryKeyDefinition(table.name, lifted.pk.columns)));

  // 3. computed columns
  const computed = lifted.computed.flatMap((c) => {
    const field = modelField(table, c.col);
    if (field?.derived) return [derivedColumnSql(field, table.typeMapper(field))];
    return field || !alter ? [] : [`${qi(c.col)} AS ${c.def}${c.persisted ? " PERSISTED" : ""}`];
  });
  if (computed.length > 0) await run(ctx, addSql(q, ...computed));

  // 4. managed indexes the model still declares
  for (const name of lifted.indexes) {
    const index = table.readable.indexes.get(name);
    if (index && (index.type === "plain" || index.type === "unique")) {
      await run(ctx, createIndexSql(q, index, name, table.unfiltered));
    }
  }

  // 5. own foreign keys the model still declares
  const desired = new Map<string, TDbForeignKey>(
    [...table.readable.foreignKeys.values()].map((fk) => [fkKey(fkColumns(fk).fields), fk]),
  );
  for (const live of lifted.ownForeignKeys) {
    const fk = desired.get(fkKey(live.columns));
    if (!fk || (live.refId === live.parentId && onKey(live, lifted.keptPk))) continue;
    await run(ctx, addSql(q, foreignKeyDefinition(table.name, fk)));
  }

  // 6. inbound foreign keys that fit
  await restoreInbound(ctx, lifted.inboundForeignKeys, lifted.keptPk);
}

/**
 * Schema sync of the table's one full-text index, its release before the
 * structural steps SQL Server refuses while it exists, and the wait for its
 * asynchronous population. Full-text DDL never runs inside a transaction
 * (574): these steps run outside one.
 */
import type { TIndexChange } from "@atscript/db";

import { readColumnsByName, readPrimaryKey } from "../sync/catalog";
import { boundTable, modelField, run } from "../sync/context";
import type { TMssqlSyncContext, TMssqlSyncTable } from "../sync/context";
import type { TMssqlExecutor } from "../types";
import {
  ENSURE_CATALOG_SQL,
  FULLTEXT_CATALOG,
  FULLTEXT_CHANGE,
  LIVE_FULLTEXT_SQL,
  createFullTextSql,
  dropFullTextSql,
  fullTextDefinition,
  liveFullText,
} from "./plan";
import type { TFullTextPlan, TFullTextShape, TLiveFullText, TLiveFullTextRow } from "./plan";

/** The table `quoted`'s full-text index as it is live, if it has one. */
export async function readLiveFullText(
  ctx: TMssqlSyncContext,
  quoted: string,
): Promise<TLiveFullText | undefined> {
  return liveFullText(await ctx.exec().all<TLiveFullTextRow>(LIVE_FULLTEXT_SQL, [quoted]));
}

/** The catalog (once per database), then the index, keyed by the live primary key's index. */
async function createFullText(ctx: TMssqlSyncContext, shape: TFullTextShape): Promise<void> {
  const table = boundTable(ctx);
  const pk = await readPrimaryKey(ctx.exec(), table.quoted);
  if (!pk) {
    throw new Error(`"${table.name}" has no primary key, which its full-text index needs`);
  }
  await run(ctx, ENSURE_CATALOG_SQL);
  await run(ctx, createFullTextSql(table.quoted, shape, pk.name));
}

/**
 * The column `name` of an index under the name it has now: `name` where
 * `exists` says so, else the model field renamed from it
 * (`@db.column.renamed`) where its name exists; `undefined` for neither.
 */
function currentName(
  table: TMssqlSyncTable,
  name: string,
  exists: (column: string) => boolean,
): string | undefined {
  if (exists(name)) return name;
  return table.readable.fieldDescriptors.find(
    (f) => !f.ignored && f.renamedFrom === name && exists(f.physicalName),
  )?.physicalName;
}

/**
 * Brings the table's full-text index to `desired` (`undefined`: none) and
 * returns the change against the index the table had when the sync began
 * (the live one, else the one a structural step released in this run:
 * `released`), its columns under their model names — a renamed column
 * keeps the index (`sp_rename` carries it along), so a rename is no change
 * in the plan either. Reported under `atscript__fulltext`: `add`, `drop`,
 * or `rebuild` for another definition. An index released and re-created as
 * it was is no change, as the other dependants lifted around a structural
 * step — so the plan (`dryRun`, DDL-free) and the run agree. `desired`'s
 * warnings are logged on a real run.
 *
 * `keyPending`: safe mode skipped a primary-key change, so the live key is
 * the one the index would be keyed by. While it has several columns
 * (SQL Server keys a full-text index by one: 7653) the index waits, with a
 * warning on a real run, and nothing is reported.
 *
 * @throws when the table has a full-text index in another catalog (not
 *   Atscript DB's) and the model wants one: SQL Server allows one per table
 */
export async function syncFullText(
  ctx: TMssqlSyncContext,
  opts: {
    dryRun: boolean;
    released?: TLiveFullText;
    desired: TFullTextPlan | undefined;
    keyPending?: boolean;
  },
): Promise<TIndexChange[]> {
  const { dryRun, desired } = opts;
  const table = boundTable(ctx);
  if (desired && opts.keyPending) {
    const pk = await readPrimaryKey(ctx.exec(), table.quoted);
    if (pk && pk.columns.length !== 1) {
      if (!dryRun) {
        ctx.logger.warn(
          `[atscript/db-mssql] table "${table.name}": its full-text index waits for the primary-key change safe mode skipped — SQL Server keys it by a primary key of one column`,
        );
      }
      return [];
    }
  }
  const live = await readLiveFullText(ctx, table.quoted);
  if (!dryRun) for (const warning of desired?.warnings ?? []) ctx.logger.warn(warning);
  if (live && live.catalog !== FULLTEXT_CATALOG) {
    if (!desired) return [];
    throw new Error(
      `SQL Server allows one full-text index per table, and "${table.name}" has one in catalog "${live.catalog}" that Atscript DB does not manage`,
    );
  }
  const had = live ?? opts.released;
  const inModel = (column: string) => modelField(table, column) !== undefined;
  const was =
    had &&
    fullTextDefinition({
      columns: had.shape.columns.map((c) => ({
        name: currentName(table, c.name, inModel) ?? c.name,
        lcid: c.lcid,
      })),
      stoplist: had.shape.stoplist,
    });
  if (!desired) {
    if (live && !dryRun) await run(ctx, dropFullTextSql(table.quoted));
    return was === undefined ? [] : [{ name: FULLTEXT_CHANGE, action: "drop" }];
  }
  const definition = fullTextDefinition(desired);
  if (!dryRun && live?.definition !== definition) {
    if (live) await run(ctx, dropFullTextSql(table.quoted));
    await createFullText(ctx, desired);
  }
  if (was === definition) return [];
  return [{ name: FULLTEXT_CHANGE, action: was === undefined ? "add" : "rebuild" }];
}

/** The columns a structural step releases the full-text index for: live names, `"key"`, or read once an index exists. */
export type TReleaseColumns = readonly string[] | "key" | (() => Promise<readonly string[]>);

/**
 * Drops the table's managed full-text index when it covers one of `columns`
 * (a member or its key column, by live name), or for `"key"` whenever it
 * exists: SQL Server refuses to change the type of a member or drop it
 * (7614), to drop the primary key (3727) or alter its column (4922) while
 * the index exists. Index sync re-creates it in the same run
 * (`ctx.releasedFullText` keeps it as it was); a structural step that
 * fails re-creates it at once ({@link restoreFullText}). Never inside a
 * transaction.
 */
export async function releaseFullText(
  ctx: TMssqlSyncContext,
  columns: TReleaseColumns,
): Promise<void> {
  if (typeof columns !== "function" && columns.length === 0) return;
  const table = boundTable(ctx);
  const live = await readLiveFullText(ctx, table.quoted);
  if (live?.catalog !== FULLTEXT_CATALOG) return;
  const names = typeof columns === "function" ? await columns() : columns;
  if (names !== "key" && !names.some((c) => c === live.key || live.columns.includes(c))) {
    return;
  }
  await run(ctx, dropFullTextSql(table.quoted));
  ctx.releasedFullText(live);
}

/**
 * Re-creates `released` — the index a structural step of this run released
 * — after a later step failed (schema sync runs no index sync then), unless
 * the table has a full-text index again. A failed step's rollback left its
 * columns as they were; a step that went through before it may have renamed
 * a column (it is indexed under its new name), dropped one (left out), or
 * keyed the table by several columns (no index then).
 */
export async function restoreFullText(
  ctx: TMssqlSyncContext,
  released: TLiveFullText,
): Promise<void> {
  const table = boundTable(ctx);
  if (await readLiveFullText(ctx, table.quoted)) return;
  const pk = await readPrimaryKey(ctx.exec(), table.quoted);
  if (pk?.columns.length !== 1) return;
  const live = await readColumnsByName(ctx.exec(), table.quoted);
  const columns = released.shape.columns.flatMap((c) => {
    const name = currentName(table, c.name, (column) => live.has(column));
    return name === undefined ? [] : [{ name, lcid: c.lcid }];
  });
  if (columns.length === 0) return;
  // (its catalog exists: the index was in it)
  await run(
    ctx,
    createFullTextSql(table.quoted, { columns, stoplist: released.shape.stoplist }, pk.name),
  );
}

/** The pending changes and population status of a table's full-text index (NULL pending: none). */
export const FULLTEXT_PENDING_SQL =
  `SELECT CAST(OBJECTPROPERTYEX(OBJECT_ID(?), 'TableFulltextPendingChanges') AS INT) AS "pending", ` +
  `CAST(OBJECTPROPERTYEX(OBJECT_ID(?), 'TableFulltextPopulateStatus') AS INT) AS "status"`;

/**
 * Resolves once the full-text index of `quoted` has taken in every change:
 * no pending change and no population running (status 0 idle, or 4 auto
 * change tracking), read in a statement of its own. At once for a table
 * without one. SQL Server counts every session's changes as pending, those
 * of transactions still open too: a long transaction elsewhere, or steady
 * writes, keep it waiting till the timeout.
 *
 * @throws after `timeoutMs` (default 60 000), naming the pending count
 */
export async function waitForFullText(
  exec: TMssqlExecutor,
  quoted: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await exec.get<{ pending: number | null; status: number | null }>(
      FULLTEXT_PENDING_SQL,
      [quoted, quoted],
    );
    const pending = row?.pending ?? null;
    if (pending === null || (pending === 0 && (row?.status === 0 || row?.status === 4))) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `The full-text index of ${quoted} has not caught up after ${timeoutMs} ms (${pending} pending change(s), population status ${row?.status})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs ?? 100));
  }
}

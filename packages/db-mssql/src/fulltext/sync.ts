/**
 * Schema sync of the table's one full-text index, its release before the
 * structural steps SQL Server refuses while it exists, and the wait for its
 * asynchronous population. Full-text DDL never runs inside a transaction
 * (574): these steps run outside one.
 */
import type { TIndexChange } from "@atscript/db";

import { readPrimaryKey } from "../sync/catalog";
import { boundTable, run } from "../sync/context";
import type { TMssqlSyncContext } from "../sync/context";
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
import type { TFullTextPlan, TLiveFullText, TLiveFullTextRow } from "./plan";

async function readLive(
  ctx: TMssqlSyncContext,
  quoted: string,
): Promise<TLiveFullText | undefined> {
  return liveFullText(await ctx.exec().all<TLiveFullTextRow>(LIVE_FULLTEXT_SQL, [quoted]));
}

/** The catalog (once per database), then the index, keyed by the live primary key's index. */
async function createFullText(ctx: TMssqlSyncContext, plan: TFullTextPlan): Promise<void> {
  const table = boundTable(ctx);
  const pk = await readPrimaryKey(ctx.exec(), table.quoted);
  if (!pk) {
    throw new Error(`"${table.name}" has no primary key, which its full-text index needs`);
  }
  await run(ctx, ENSURE_CATALOG_SQL);
  await run(ctx, createFullTextSql(table.quoted, plan, pk.name));
}

/**
 * Brings the table's full-text index to `desired` (`undefined`: none) and
 * returns the change against the index the table had when the sync began
 * (the live one, else the one a structural step released in this run:
 * `released`, its definition), reported under `atscript__fulltext`: `add`,
 * `drop`, or `rebuild` for another definition. An index released and
 * re-created as it was is no change, as the other dependants lifted around
 * a structural step — so the plan (`dryRun`, DDL-free) and the run agree.
 * `desired`'s warnings are logged on a real run.
 *
 * @throws when the table has a full-text index in another catalog (not
 *   Atscript DB's) and the model wants one: SQL Server allows one per table
 */
export async function syncFullText(
  ctx: TMssqlSyncContext,
  opts: { dryRun: boolean; released?: string; desired: TFullTextPlan | undefined },
): Promise<TIndexChange[]> {
  const { dryRun, desired } = opts;
  const table = boundTable(ctx);
  const live = await readLive(ctx, table.quoted);
  if (!dryRun) for (const warning of desired?.warnings ?? []) ctx.logger.warn(warning);
  if (live && live.catalog !== FULLTEXT_CATALOG) {
    if (!desired) return [];
    throw new Error(
      `SQL Server allows one full-text index per table, and "${table.name}" has one in catalog "${live.catalog}" that Atscript DB does not manage`,
    );
  }
  const was = live?.definition ?? opts.released;
  if (!desired) {
    if (live && !dryRun) await run(ctx, dropFullTextSql(table.quoted));
    return was === undefined ? [] : [{ name: FULLTEXT_CHANGE, action: "drop" }];
  }
  const definition = fullTextDefinition(desired);
  if (live?.definition === definition) return [];
  if (!dryRun) {
    if (live) await run(ctx, dropFullTextSql(table.quoted));
    await createFullText(ctx, desired);
  }
  if (was === definition) return [];
  return [{ name: FULLTEXT_CHANGE, action: was === undefined ? "add" : "rebuild" }];
}

/**
 * Drops the table's managed full-text index when it covers one of `columns`
 * (a member or its key column), or for `"key"` whenever it exists: SQL
 * Server refuses to change the type of a member or drop it (7614), to drop
 * the primary key (3727) or alter its column (4922) while the index exists.
 * Index sync re-creates it in the same run (`ctx.releasedFullText` keeps
 * the definition it had). Never inside a transaction.
 *
 * @returns whether it dropped the index
 */
export async function releaseFullText(
  ctx: TMssqlSyncContext,
  columns: readonly string[] | "key",
): Promise<boolean> {
  if (columns.length === 0) return false;
  const table = boundTable(ctx);
  const live = await readLive(ctx, table.quoted);
  if (live?.catalog !== FULLTEXT_CATALOG) return false;
  if (columns !== "key" && !columns.some((c) => c === live.key || live.columns.includes(c))) {
    return false;
  }
  await run(ctx, dropFullTextSql(table.quoted));
  ctx.releasedFullText?.(live.definition);
  return true;
}

/** The pending changes and population status of a table's full-text index (NULL pending: none). */
export const FULLTEXT_PENDING_SQL =
  `SELECT CAST(OBJECTPROPERTYEX(OBJECT_ID(?), 'TableFulltextPendingChanges') AS INT) AS "pending", ` +
  `CAST(OBJECTPROPERTYEX(OBJECT_ID(?), 'TableFulltextPopulateStatus') AS INT) AS "status"`;

/**
 * Resolves once the full-text index of `quoted` has taken in every change:
 * no pending change and no population running (status 0 idle, or 4 auto
 * change tracking), read in a statement of its own. At once for a table
 * without one.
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

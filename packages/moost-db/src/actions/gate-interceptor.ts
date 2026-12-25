import { current, type EventContext } from "@wooksjs/event-core";
import {
  defineBeforeInterceptor,
  defineInterceptor,
  getControllerContext,
  type TInterceptorDef,
} from "moost";

import { getAtscriptDbMate } from "../mate";
import { ActionDisabledError } from "./action-disabled-error";
import { actionMetaOf } from "./current-action";
import {
  boundTableKey,
  controllerTable,
  dbActionIdSlot,
  dbActionIdsSlot,
  echoRequests,
  requestIdOf,
} from "./id-cache";
import { dbActionPreScopeSlot, dbActionRowSlot, dbActionRowsSlot } from "./row-cache";
import { scanParamLevel } from "./param-level";
import {
  ACTION_GATE_PRIORITY,
  actionPrepareInterceptor,
  awaitActionPrepared,
} from "./prepare-request";
import {
  dbActionQueryTargetSlot,
  dbActionSkippedKey,
  dbActionStaleKey,
  type TSkippedRow,
} from "./query-target";
import { dbActionOverlaySlot } from "./row-scope";
import {
  abortStreamedTarget,
  dbActionTargetKey,
  setMaterializedTarget,
  setStreamedTarget,
} from "./target";
import type { TDbActionDisabledVerdict, TOnDisabledRows } from "./types";
import { disabledRuleOf, judgeRow, judgeRows, useVerdictReason, verdictReason } from "./verdict";

// Bound-table controller wins over opts.table (spec contract).
function injectBoundTable(fallback: unknown): void {
  const ctx = current();
  if (ctx.has(boundTableKey)) return;
  const t = controllerTable(ctx) ?? fallback;
  if (t != null) ctx.set(boundTableKey, t);
}

/**
 * A query target the handler never runs for: a dry run → `{ matched }`; a
 * query matching no row → its (empty) summary.
 */
async function queryTargetReply(ctx: EventContext, reply: (r: unknown) => void): Promise<boolean> {
  const target = await ctx.get(dbActionQueryTargetSlot);
  if (!target) return false;
  if (target.dryRun) {
    reply({ matched: target.matched });
    return true;
  }
  if (target.ids.length > 0) return false;
  await setMaterializedTarget(ctx);
  reply(ctx.get(dbActionTargetKey).summary());
  return true;
}

export interface GateInterceptorOpts {
  action: string;
  level: "row" | "rows";
  disabled: (rows: unknown[]) => TDbActionDisabledVerdict[];
  onDisabledRows: TOnDisabledRows;
  table?: unknown;
}

export function buildGateInterceptor(opts: GateInterceptorOpts): TInterceptorDef {
  const { action, level, disabled, onDisabledRows, table } = opts;
  return defineBeforeInterceptor(async (reply) => {
    const ctx = current();
    // The controller's `prepareRequest` first — before any
    // id is validated or row loaded — then its row overlay, before the body
    // is read: authorize before parsing input.
    await awaitActionPrepared(ctx);
    injectBoundTable(table);
    await ctx.get(dbActionOverlaySlot);
    if (level === "row") {
      const row = await ctx.get(dbActionRowSlot);
      const verdict = judgeRow(action, disabled, row);
      if (verdict) {
        const id = await ctx.get(dbActionIdSlot);
        throw rowDisabledError(ctx, action, id, verdictReason(verdict));
      }
      return;
    }
    if (await queryTargetReply(ctx, reply)) return;
    await gateRows(ctx, action, disabled, onDisabledRows);
    await setMaterializedTarget(ctx);
  }, ACTION_GATE_PRIORITY);
}

/**
 * `'rows'` level: a request id without a loaded row (missing, outside the
 * row overlay or the action's `actionRowScope` — indistinguishable; for a
 * query target also a row that no longer matches the query) fails like a
 * disabled row with no reason; `disabled` (when given) judges the loaded
 * rows. Then `onDisabledRows` applies: `'reject'` → 409 listing every
 * failing id; `'skip'` → the cached ids / rows narrow to the survivors (zero
 * survivors → 409 with every id) and the skipped ids are recorded for
 * `useDbActionTarget().summary()`.
 */
async function gateRows(
  ctx: EventContext,
  action: string,
  disabled: ((rows: unknown[]) => TDbActionDisabledVerdict[]) | undefined,
  onDisabledRows: TOnDisabledRows,
): Promise<void> {
  const ids = (await ctx.get(dbActionIdsSlot)) as Record<string, unknown>[];
  const rows = (await ctx.get(dbActionRowsSlot)) as Array<Record<string, unknown> | undefined>;
  const existingRows: unknown[] = [];
  for (const row of rows) {
    if (row !== undefined) {
      existingRows.push(row);
    }
  }

  const verdicts = disabled ? judgeRows(action, disabled, existingRows) : undefined;

  const failing: { id: Record<string, unknown>; reason: string | undefined }[] = [];
  const passingRows: unknown[] = [];
  const passingIds: Record<string, unknown>[] = [];
  const skipped: TSkippedRow[] = [];
  const stale = ctx.has(dbActionStaleKey) ? ctx.get(dbActionStaleKey) : undefined;
  // The 409 translates in ActionDisabledError; `summary().skipped` here.
  const reasonOf = useVerdictReason();
  let verdictIndex = 0;
  for (let i = 0; i < ids.length; i++) {
    const row = rows[i];
    const verdict = row === undefined ? undefined : verdicts?.[verdictIndex++];
    if (row === undefined || verdict) {
      const reason = verdictReason(verdict);
      failing.push({ id: ids[i], reason });
      const skipReason = reasonOf(reason) ?? (stale?.has(i) ? "stale" : undefined);
      skipped.push(skipReason === undefined ? { id: ids[i] } : { id: ids[i], reason: skipReason });
    } else {
      passingRows.push(row);
      passingIds.push(ids[i]);
    }
  }

  if (onDisabledRows === "skip") {
    if (passingRows.length === 0) {
      // Zero survivors: every request id failed.
      throw disabledError(ctx, action, failing);
    }
    if (failing.length > 0) {
      ctx.set(dbActionRowsSlot, Promise.resolve(passingRows) as never);
      ctx.set(dbActionIdsSlot, Promise.resolve(passingIds));
      ctx.set(dbActionSkippedKey, skipped);
    }
    return;
  }
  if (failing.length > 0) {
    throw disabledError(ctx, action, failing);
  }
}

/**
 * The 409 of a `'rows'` gate: every failing REQUEST id in request order, each
 * as the client sent it, with its own reason (`resolveRowIds`)
 * — {@link echoRequests} is the one place that maps resolved ids back.
 */
function disabledError(
  ctx: EventContext,
  action: string,
  failing: readonly { id: Record<string, unknown>; reason: string | undefined }[],
): ActionDisabledError {
  const echoed = echoRequests(ctx, failing);
  return new ActionDisabledError(
    action,
    undefined,
    echoed.map((f) => f.id),
    echoed.map((f) => f.reason),
  );
}

/** The 409 of a `'row'` gate: the id as the client sent it. */
function rowDisabledError(
  ctx: EventContext,
  action: string,
  id: Record<string, unknown>,
  reason: string | undefined,
): ActionDisabledError {
  return new ActionDisabledError(action, requestIdOf(ctx, id), undefined, [reason]);
}

/** The action's scope restricts (or needs the loaded rows to decide) — see `TPreScope`. */
async function needsScopeLoad(ctx: EventContext, level: "row" | "rows"): Promise<boolean> {
  const pre = await ctx.get(dbActionPreScopeSlot)(level);
  return pre.kind === "deferred" || pre.scope !== null;
}

export interface ThinInterceptorOpts {
  table?: unknown;
  /**
   * Row-overlay verification — set for every `'row'` /
   * `'rows'` action without `disabled`. Omitted: bound-table injection only.
   */
  scope?: {
    action: string;
    level: "row" | "rows";
    onDisabledRows: TOnDisabledRows;
  };
}

/**
 * Interceptor for `'row'` / `'rows'` actions without `disabled` (and for a
 * `@DbActionRow*` handler of any other level: bound-table injection only):
 * runs the controller's `prepareRequest` (when defined),
 * injects the bound table and — only when there is something to verify —
 * checks the requested ids before the handler runs by loading the row(s) the
 * handler would get: `'row'` → the 404 of a missing row; `'rows'` →
 * out-of-scope and missing ids fail like disabled rows with no reason
 * (`onDisabledRows`). Something to verify: a row overlay (`transformOne` /
 * `transformFilter` overridden, non-empty), a non-empty `actionRowScope` for
 * the action (the hook is asked first, with the request's ids — an override
 * that restricts nothing verifies nothing), or a query target.
 * Nothing to verify → no query.
 */
export function buildThinInterceptor(opts: ThinInterceptorOpts): TInterceptorDef {
  const { table, scope } = opts;
  return defineBeforeInterceptor(async (reply) => {
    const ctx = current();
    await awaitActionPrepared(ctx);
    injectBoundTable(table);
    if (!scope) return;
    const overlay = await ctx.get(dbActionOverlaySlot);
    if (scope.level === "row") {
      if (overlay || (await needsScopeLoad(ctx, "row"))) {
        await ctx.get(dbActionRowSlot);
      }
      return;
    }
    if (await queryTargetReply(ctx, reply)) return;
    const target = await ctx.get(dbActionQueryTargetSlot);
    if (overlay || target || (await needsScopeLoad(ctx, "rows"))) {
      await gateRows(ctx, scope.action, undefined, scope.onDisabledRows);
    }
    await setMaterializedTarget(ctx);
  }, ACTION_GATE_PRIORITY);
}

export interface TargetInterceptorOpts {
  action: string;
  disabled?: (rows: unknown[]) => TDbActionDisabledVerdict[];
  table?: unknown;
}

/**
 * Gate of a `@DbActionTarget()` handler: runs
 * `prepareRequest`, the row overlay, then resolves the target — `{ ids }`
 * validated, `{ query }` resolved (phase 1; a dry run replies `{ matched }`
 * and a query matching no row its empty summary here, without the handler).
 * Its rows are gated batch by batch while the handler iterates them.
 */
export function buildTargetInterceptor(opts: TargetInterceptorOpts): TInterceptorDef {
  const { action, disabled, table } = opts;
  return defineBeforeInterceptor(async (reply) => {
    const ctx = current();
    await awaitActionPrepared(ctx);
    injectBoundTable(table);
    const { target, dryRun } = await setStreamedTarget(ctx, action, disabled);
    if (dryRun) reply({ matched: target.matched });
    else if (target.kind === "query" && target.matched === 0) reply(target.summary());
  }, ACTION_GATE_PRIORITY);
}

/** The gate the current action needs: by the level of its parameters and its options. */
function currentGate(): TInterceptorDef | undefined {
  const cc = getControllerContext<object>();
  if (!cc?.instance || !cc.method) return undefined;
  const ctor = cc.instance.constructor;
  const meta = actionMetaOf(ctor, cc.method);
  if (!meta) return undefined;
  const { level, hasTarget, hasRowParam } = scanParamLevel(
    getAtscriptDbMate().read(ctor, cc.method)?.params ?? [],
  );
  const { name: action, opts } = meta;
  const { table, onDisabledRows = "reject" } = opts;
  const disabled = disabledRuleOf(opts);
  if (level === "table") {
    if (hasRowParam) return buildThinInterceptor({ table });
    // Only an `AsReadableController` has a `prepareRequest`.
    return "parseRequest" in cc.instance ? actionPrepareInterceptor : undefined;
  }
  if (hasTarget) return buildTargetInterceptor({ action, disabled, table });
  return disabled
    ? buildGateInterceptor({ action, level, disabled, onDisabledRows, table })
    : buildThinInterceptor({ table, scope: { action, level, onDisabledRows } });
}

/**
 * The interceptor of every `@DbAction`. It decides at the request, not at decoration: only then
 * are the parameters and options an override takes from its base known. And it is ONE object, so
 * moost runs it once where a base and its override both carry it.
 *
 * A `@DbActionTarget()` handler failing after it received a batch answers the partial summary
 * with `aborted` (the batch it was on and every row not reached in `failed`) instead of the bare
 * error.
 */
export const actionInterceptor: TInterceptorDef = defineInterceptor(
  {
    before: (reply) => currentGate()?.before?.(reply),
    error(error, reply) {
      const summary = abortStreamedTarget(current(), error);
      if (summary) reply(summary);
    },
  },
  ACTION_GATE_PRIORITY,
);

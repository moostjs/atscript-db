import { type EventContext } from "@wooksjs/event-core";
import { getControllerContext } from "moost";

import { getAtscriptDbMate } from "../mate";
import type { TDbActionMeta } from "./keys";
import { requiredFieldsOf } from "./rows-by-id";

/** What the decorators wrote on `ctor`'s own `method` — nothing merged from its base. */
export function ownMethodMeta(ctor: Function, method: string) {
  const mate = getAtscriptDbMate();
  type TOwn = ReturnType<typeof mate.read>;
  return (
    Reflect as unknown as { getOwnMetadata(key: string, target: object, method: string): TOwn }
  ).getOwnMetadata(mate["workspace"], ctor.prototype as object, method);
}

/**
 * The action `ctor` serves with `method`. Where moost merges an override with its base
 * (`@Inherit()`) the options merge too, which mate, own-key-wins, does not do: what the override
 * leaves out comes from the base, and `requiredFields` add up — so the one `disabled` that counts
 * (the last one given) never judges rows without its fields, nor does the base's method miss any.
 */
export function actionMetaOf(ctor: Function, method: string): TDbActionMeta | undefined {
  const meta = getAtscriptDbMate().read(ctor, method);
  const own = ownMethodMeta(ctor, method);
  // mate hands the own record itself back where it merged nothing
  if (!meta?.atscript_db_action || meta === own) return meta?.atscript_db_action;
  const base = actionMetaOf(Object.getPrototypeOf(ctor) as Function, method);
  const action = own?.atscript_db_action;
  if (!action || !base) return action ?? base;
  const { name, opts } = action;
  return {
    name: name || base.name,
    opts: {
      ...base.opts,
      ...opts,
      label: opts.label ?? own.label ?? base.opts.label,
      requiredFields: [...new Set([...requiredFieldsOf(base.opts), ...requiredFieldsOf(opts)])],
      disabled: opts.disabled ?? base.opts.disabled,
    },
  };
}

/** The current event's {@link actionMetaOf}. Returns undefined outside a controller (e.g. direct-wook test paths). */
export function readCurrentActionMeta(ctx: EventContext): TDbActionMeta | undefined {
  const cc = getControllerContext<object>(ctx);
  if (!cc?.instance || !cc.method) return undefined;
  return actionMetaOf(cc.instance.constructor, cc.method);
}

/** Default cap on the identifiers one `'rows'`-level request may carry — see `DbActionOpts.maxIds`. */
export const DEFAULT_MAX_ACTION_IDS = 1000;

/** `opts.maxIds` of `opts` (`@DbAction` options), else {@link DEFAULT_MAX_ACTION_IDS}. */
export function maxIdsOfOpts(opts: unknown): number {
  const max = (opts as { maxIds?: unknown } | undefined)?.maxIds;
  return typeof max === "number" && Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX_ACTION_IDS;
}

/** The current action's `maxIds` (see {@link maxIdsOfOpts}). */
export function actionMaxIds(ctx: EventContext): number {
  return maxIdsOfOpts(readCurrentActionMeta(ctx)?.opts);
}

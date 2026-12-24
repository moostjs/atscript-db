// Host-computed view fields (`@db.compute.host`): the
// host-neutral part of the contract. Browser-safe — no Node built-ins, no
// adapters or tables — so every host (moost-db, a browser client) plans a
// read the same way.
import type { UniqueryControls } from "@uniqu/core";

import { selfOrAncestor } from "../shared/object";
import { excludesEveryField } from "./uniqu-select";

type TSelect = UniqueryControls["$select"];

/**
 * The inputs of a `@db.compute.host` field from its metadata value — one
 * entry per annotation line, `true` for a bare marker (no inputs).
 */
export function hostComputeInputs(value: unknown): readonly string[] {
  const lines = Array.isArray(value) ? value : [value];
  return Object.freeze(lines.filter((line): line is string => typeof line === "string"));
}

/** What {@link planHostSelect} reads of a view — an `AtscriptDbReadable` is one. */
export interface THostSelectSource {
  /** Host-computed field → the fields of the view it reads (its inputs). */
  readonly hostComputedFields: ReadonlyMap<string, readonly string[]>;
  /**
   * What an inclusion left with nothing to read (only input-free or unserved
   * host fields) reads instead — an empty inclusion would select every
   * field — stripped again.
   */
  readonly preferredId: readonly string[];
  /**
   * The stand-in when there is no {@link preferredId}: one selectable field
   * (the db layer: the view's first column; a host: its first visible field).
   */
  readonly fallbackField?: string;
}

/** A read's `$select` split by {@link planHostSelect}. */
export interface THostSelectPlan {
  /**
   * The `$select` to read with: no host field, the requested ones' inputs
   * added — the representation of the given one (array or map);
   * `undefined` = every field.
   */
  select: TSelect | undefined;
  /** The host fields to compute: named by the `$select` (or not excluded by it), visible. */
  requested: readonly string[];
  /**
   * Paths read only for the host — strip them from the rows once it has
   * computed. An object input below which the caller selected a path is not
   * listed: it is read whole, and the host strips the parts not selected (the
   * planner does not know the object's fields).
   */
  inputsOnly: readonly string[];
}

/**
 * Plans a read of a view with host-computed fields: removes the host fields
 * from `$select` (the backend has no column for them), adds the inputs of the
 * ones requested, and lists the paths added only for the host. `visible`
 * (default: every path) is the caller's field visibility; a host field is
 * requested only while it and every input are visible.
 *
 * - no `$select`: every visible host field is requested, the read is unchanged
 *   (it reads every field, inputs included);
 * - an inclusion (array or `{ f: 1 }` map): the host fields it names; an input
 *   it already selects (itself or an ancestor) is neither added nor stripped;
 *   one left with nothing to read reads the preferred id, else the fallback
 *   field (stripped again), and is refused (`INVALID_QUERY`) when the source has neither;
 * - an exclusion (`{ f: 0 }`): every host field it does not exclude; an input
 *   it excludes is read anyway and stripped.
 *
 * The same function the db layer applies to every read (a host field never
 * reaches the adapter) and a host calls first: it computes `requested` on
 * the rows and strips `inputsOnly`. The db layer never fills or strips.
 * `visible(p)` for an object input means its whole subtree is visible, and a
 * host passes `plan.select` to the db — never the raw `$select`.
 */
export function planHostSelect(
  source: THostSelectSource,
  raw: unknown,
  visible: (path: string) => boolean = () => true,
): THostSelectPlan {
  const hosts = source.hostComputedFields;
  const served = (key: string) => visible(key) && hosts.get(key)!.every(visible);
  const inputsOf = (keys: readonly string[]) => [
    ...new Set(keys.flatMap((key) => hosts.get(key)!)),
  ];
  if (raw == null) {
    return { select: undefined, requested: [...hosts.keys()].filter(served), inputsOnly: [] };
  }
  const passthrough: THostSelectPlan = { select: raw as TSelect, requested: [], inputsOnly: [] };
  if (hosts.size === 0) return passthrough;
  const isHost = (item: unknown): item is string => typeof item === "string" && hosts.has(item);
  const map = raw as Record<string, unknown>;
  const mapKeys = Array.isArray(raw) ? [] : Object.keys(map);
  const included: readonly unknown[] = Array.isArray(raw)
    ? raw
    : mapKeys.filter((key) => map[key] === 1 || map[key] === true);
  const excluded = mapKeys.filter((key) => map[key] === 0 || map[key] === false);

  if (included.length > 0 || excluded.length === 0) {
    // Inclusion (array or map): the selection plus the inputs it lacks
    const named = included.filter(isHost);
    if (named.length === 0) return passthrough;
    const requested = [...new Set(named)].filter(served);
    const real = included.filter((item) => !isHost(item));
    const have = real.filter((item): item is string => typeof item === "string");
    const haveSet = new Set(have);
    const added = inputsOf(requested).filter((path) => selfOrAncestor(path, haveSet) === undefined);
    // Below an input the caller selected a path: the host strips the rest (see `inputsOnly`).
    const inputsOnly = added.filter((path) => !have.some((s) => s.startsWith(`${path}.`)));
    const list = [...real, ...added];
    if (list.length === 0) {
      const fallback = source.fallbackField;
      // Never no `$select`: that reads the fields the caller may not see.
      if (source.preferredId.length === 0 && fallback === undefined) throw excludesEveryField();
      const standIn = source.preferredId.length > 0 ? source.preferredId : [fallback!];
      list.push(...standIn);
      inputsOnly.push(...standIn);
    }
    const select = Array.isArray(raw) ? list : Object.fromEntries(list.map((key) => [key, 1]));
    return { select: select as TSelect | undefined, requested, inputsOnly };
  }
  // Exclusion: every host field but the excluded ones. An input the caller
  // excluded — itself or through an excluded ancestor — is read whole and
  // stripped again; an excluded descendant of an input is read and stripped.
  const requested = [...hosts.keys()].filter((key) => !excluded.includes(key) && served(key));
  const kept = new Set(excluded.filter((key) => !hosts.has(key)));
  const inputsOnly: string[] = [];
  for (const path of inputsOf(requested)) {
    const hit = selfOrAncestor(path, kept);
    const unexcluded =
      hit === undefined ? [...kept].filter((key) => key.startsWith(`${path}.`)) : [hit];
    for (const key of unexcluded) {
      inputsOnly.push(key);
      kept.delete(key);
    }
  }
  return {
    select:
      kept.size > 0
        ? (Object.fromEntries([...kept].map((key) => [key, map[key]])) as TSelect)
        : undefined,
    requested,
    inputsOnly,
  };
}

/**
 * What a host's `computeHost(rows, ctx)` gets besides the rows.
 * Hosts extend it with their own extras (moost-db: endpoint,
 * projection, controls); reading other tables is host-specific.
 */
export interface THostComputeContext<V = Record<string, unknown>> {
  /** The host-computed fields this read serves — the ones to fill. */
  readonly fields: ReadonlySet<keyof V & string>;
}

/**
 * The host computation of a view's `@db.compute.host` fields: fills
 * `ctx.fields` on `rows` in place, after the read. `V` is
 * the view's row type.
 */
export type THostComputeFn<V = Record<string, unknown>> = (
  rows: V[],
  ctx: THostComputeContext<V>,
) => void | Promise<void>;

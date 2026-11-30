import { isEmptyObject, isPlainObject, planHostSelect, selfOrAncestor } from "@atscript/db";
import type { THostSelectSource, UniqueryControls } from "@atscript/db";

import { omitKeys } from "./actions/rows-by-id";
import { selectShape } from "./select-shape";

type TSelect = UniqueryControls["$select"] | undefined;

/**
 * A read's plan for the bound view's `@db.compute.host` fields (since
 * 0.1.205): core `planHostSelect` plus what the controller strips again.
 */
export interface THostPlan {
  /**
   * The `$select` to read with: no host field, the requested ones' inputs
   * added — after {@link withoutHostFields}, the `transformProjection` result.
   */
  readonly select: TSelect;
  /** The host fields the client asked for (all visible ones without a `$select`). */
  readonly requested: readonly string[];
  /** Paths read only for `computeHost` — stripped after the hooks, but for a preferred-id path (the response carries those anyway). */
  readonly inputsOnly: readonly string[];
  /** The client's own inclusion paths — set for an inclusion read only. */
  readonly selected?: readonly string[];
}

/** What a finished read does about host fields: the ones it serves and what it strips. */
export interface THostRead {
  readonly served: ReadonlySet<string>;
  /** Top-level keys removed after the hooks: the host fields not served, top-level inputs-only paths. */
  readonly dropKeys: readonly string[];
  /** Nested inputs-only paths. */
  readonly dropPaths: readonly THostDropPath[];
}

/** A nested inputs-only path (dot-split) — see {@link stripHostRead}. */
interface THostDropPath {
  readonly parts: readonly string[];
  /**
   * For an inclusion read: per depth, whether the parent there goes when the
   * strip empties it (or finds it `null`) — not when the client selected
   * something at or below it.
   */
  readonly prune?: readonly boolean[];
}

const NONE_VISIBLE = (): boolean => false;

/**
 * Plans the wire `$select` of a read: {@link planHostSelect} under the
 * request's `visible` — the controller's visibility, under which a host
 * field is visible only while every input (an object input: its whole
 * subtree) is.
 */
export function planHostRead(
  source: THostSelectSource,
  raw: unknown,
  visible: (path: string) => boolean,
): THostPlan {
  const own = (items: readonly unknown[]): string[] =>
    items.filter(
      (item): item is string => typeof item === "string" && !source.hostComputedFields.has(item),
    );
  const shape = selectShape(raw);
  const selected =
    shape.kind === "list"
      ? own(shape.items)
      : shape.kind === "map" && shape.included.length > 0
        ? own(shape.included)
        : undefined;
  return { ...planHostSelect(source, raw, visible), selected };
}

/**
 * `plan` reading `select` — a `transformProjection` result — without host
 * fields: a permission layer listing the readable's fields may name them, and
 * the db would add their inputs, which nothing strips. A stand-in it reads
 * instead of an emptied inclusion joins `inputsOnly`. Always checked — even
 * the planned select itself, which a transform may have changed in place.
 */
export function withoutHostFields(
  source: THostSelectSource,
  plan: THostPlan,
  select: TSelect,
): THostPlan {
  const guard = planHostSelect(source, select, NONE_VISIBLE);
  // `guard.select === select`: no host field named
  if (guard.select === select) return select === plan.select ? plan : { ...plan, select };
  return {
    ...plan,
    select: guard.select,
    inputsOnly: [...plan.inputsOnly, ...guard.inputsOnly],
  };
}

/**
 * The host step once the final projection is known (`kept`: its paths,
 * `null` = every field): a requested host field is served only if every
 * input survived `transformProjection`, the seal and the widening — an
 * input object a policy narrowed to some of its leaves drops the field, as
 * a hidden input does. `leavesBelow(path)` lists an object input's own leaves.
 */
export function serveHost(
  source: THostSelectSource,
  plan: THostPlan,
  kept: readonly string[] | null,
  leavesBelow: (path: string) => readonly string[],
): THostRead {
  const hosts = source.hostComputedFields;
  const keptSet = kept === null ? undefined : new Set(kept);
  const carried = (path: string): boolean => {
    if (keptSet === undefined || selfOrAncestor(path, keptSet) !== undefined) return true;
    const leaves = leavesBelow(path);
    return leaves.length > 0 && leaves.every((leaf) => selfOrAncestor(leaf, keptSet) !== undefined);
  };
  const served = new Set(plan.requested.filter((key) => hosts.get(key)!.every(carried)));
  const dropKeys = [...hosts.keys()].filter((key) => !served.has(key));
  const dropPaths: THostDropPath[] = [];
  for (const path of plan.inputsOnly) {
    if (source.preferredId.includes(path)) continue;
    if (path.includes(".")) dropPaths.push(dropPath(path, plan.selected));
    else dropKeys.push(path);
  }
  return { served, dropKeys, dropPaths };
}

/** `path` as a {@link THostDropPath}, for an inclusion read `selected` (the client's own paths). */
function dropPath(path: string, selected: readonly string[] | undefined): THostDropPath {
  const parts = path.split(".");
  if (selected === undefined) return { parts };
  const prune = parts.slice(0, -1).map((_, depth) => {
    // a parent the client selected something at or below is its own data
    const parent = parts.slice(0, depth + 1).join(".");
    return !selected.some((sel) => sel === parent || sel.startsWith(`${parent}.`));
  });
  return { parts, prune };
}

/**
 * Removes what a read must not carry — host fields not served and paths read
 * only for `computeHost` — from `rows`, in place in the array: a row losing a
 * top-level key is replaced by a rebuilt copy (`omitKeys`), nested paths are
 * deleted inside it. The caller skips a read with nothing to drop.
 */
export function stripHostRead(rows: Record<string, unknown>[], read: THostRead): void {
  const { dropKeys, dropPaths } = read;
  const top = new Set(dropKeys);
  for (let r = 0; r < rows.length; r++) {
    let row = rows[r]!;
    if (isPlainObject(row)) row = rows[r] = omitKeys(row, top);
    else for (const key of dropKeys) delete row[key];
    for (const { parts, prune } of dropPaths) stripPath(row, parts, 0, prune);
  }
}

/**
 * Deletes the path `parts` below `value`, through arrays of objects (an
 * excluded `items.qty` under a JSON-array input leaves every element); a
 * parent the strip emptied — or a `null` one — goes too where `prune` says so.
 */
function stripPath(
  value: unknown,
  parts: readonly string[],
  depth: number,
  prune: readonly boolean[] | undefined,
): void {
  if (Array.isArray(value)) {
    for (const element of value) stripPath(element, parts, depth, prune);
    return;
  }
  if (!isPlainObject(value)) return;
  const key = parts[depth]!;
  if (depth === parts.length - 1) {
    delete value[key];
    return;
  }
  const child = value[key];
  const prunes = prune?.[depth] === true;
  if (child === null && prunes) {
    delete value[key];
    return;
  }
  stripPath(child, parts, depth + 1, prune);
  if (prunes && isPlainObject(child) && isEmptyObject(child)) delete value[key];
}

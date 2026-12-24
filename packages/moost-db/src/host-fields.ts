import { planHostSelect, selfOrAncestor } from "@atscript/db";
import type { THostSelectSource, UniqueryControls } from "@atscript/db";

import { planStrip, type TRowShape, type TRowStrip } from "./row-strip";
import { selectShape } from "./select-shape";

type TSelect = UniqueryControls["$select"] | undefined;

/**
 * A read's plan for the bound view's `@db.compute.host` fields: core
 * `planHostSelect` plus what the controller strips again.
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

/**
 * What a finished read does about host fields: the ones it serves, and what
 * it strips after the hooks — the ones not served and the inputs-only paths.
 */
export interface THostRead extends TRowStrip {
  readonly served: ReadonlySet<string>;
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
  // A stand-in is no field the transform kept: nothing is computed from it.
  const fromIds = (key: string) =>
    source.hostComputedFields.get(key)!.every((input) => source.preferredId.includes(input));
  return {
    ...plan,
    select: guard.select,
    requested: guard.inputsOnly.length > 0 ? plan.requested.filter(fromIds) : plan.requested,
    inputsOnly: [...plan.inputsOnly, ...guard.inputsOnly],
  };
}

/**
 * The host step once the final projection is known (`kept`: its paths,
 * `null` = every field): a requested host field is served only if every
 * input survived `transformProjection`, the seal and the widening — an
 * input object a policy narrowed to some of its leaves drops the field, as
 * a hidden input does.
 */
export function serveHost(
  source: THostSelectSource,
  plan: THostPlan,
  kept: readonly string[] | null,
  shape: TRowShape,
): THostRead {
  const hosts = source.hostComputedFields;
  const keptSet = kept === null ? undefined : new Set(kept);
  const carried = (path: string): boolean => {
    if (keptSet === undefined || selfOrAncestor(path, keptSet) !== undefined) return true;
    const leaves = shape.columnsBelow(path);
    return leaves.length > 0 && leaves.every((leaf) => selfOrAncestor(leaf, keptSet) !== undefined);
  };
  const served = new Set(plan.requested.filter((key) => hosts.get(key)!.every(carried)));
  const drop = [
    ...[...hosts.keys()].filter((key) => !served.has(key)),
    ...[...plan.inputsOnly, ...unselectedParts(source, plan, shape)].filter(
      (path) => !source.preferredId.includes(path),
    ),
  ];
  const dropSet = new Set(drop);
  // An excluded object is no key of the row, also when its leaves were excluded one by one.
  const isEmptied = (parent: string): boolean =>
    shape
      .columnsBelow(parent)
      .every((leaf) => selfOrAncestor(leaf, dropSet) !== undefined || !carried(leaf));
  return { served, ...planStrip(drop, plan.selected, shape, isEmptied) };
}

/**
 * Of the object inputs below which the client selected a path — read whole for
 * the host, and not in `inputsOnly` —, the parts it did not select.
 */
function unselectedParts(source: THostSelectSource, plan: THostPlan, shape: TRowShape): string[] {
  const { selected } = plan;
  if (!selected) return [];
  const own = new Set(selected);
  const isParent = (path: string) => selected.some((sel) => sel.startsWith(`${path}.`));
  const parts = new Set<string>();
  for (const input of plan.requested.flatMap((key) => source.hostComputedFields.get(key)!)) {
    if (!isParent(input) || selfOrAncestor(input, own) !== undefined) continue;
    for (const leaf of shape.leavesBelow(input)) {
      if (selfOrAncestor(leaf, own) !== undefined) continue;
      // the topmost object with nothing selected in it: an array goes whole
      let end = leaf.indexOf(".", input.length + 1);
      while (end !== -1 && isParent(leaf.slice(0, end))) end = leaf.indexOf(".", end + 1);
      parts.add(end === -1 ? leaf : leaf.slice(0, end));
    }
  }
  return [...parts];
}

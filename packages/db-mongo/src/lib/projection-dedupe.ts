import type { DbControls } from "@atscript/db";

import { hasAncestorIn } from "./path-utils";

/**
 * The projection of a read's `$select`, or `undefined` for whole documents.
 * `series`: the rows of a time series come without the `_id` that every
 * document has, unless it is selected by name — no model declares it, it
 * names no row there, and a row with it could not be inserted again.
 */
export function readProjection(
  controls: DbControls | undefined,
  series: boolean,
): Record<string, 0 | 1> | undefined {
  const selected = controls?.$select?.asProjection;
  const projection = selected && dedupeProjection(selected);
  return series && projection?._id !== 1 ? { ...projection, _id: 0 } : projection;
}

// Drops descendant include keys when their parent is already included: Mongo's
// $project rejects {parent: 1, "parent.leaf": 1} with error 31249, and the
// parent include already covers every leaf. Exclusions (`_id: 0`) pass through.
export function dedupeProjection<V extends 0 | 1>(
  projection: Record<string, V>,
): Record<string, V> {
  const includeKeys = Object.keys(projection).filter((k) => projection[k] === 1);
  if (includeKeys.length < 2) return projection;
  const includes = new Set(includeKeys);
  const toRemove = new Set(includeKeys.filter((k) => hasAncestorIn(k, includes)));
  if (toRemove.size === 0) return projection;
  const result: Record<string, V> = {};
  for (const k of Object.keys(projection)) {
    if (!toRemove.has(k)) result[k] = projection[k];
  }
  return result;
}

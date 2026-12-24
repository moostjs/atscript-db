/**
 * A rename that a run set out to do and that no run has finished since: of a
 * table, or — with `table`, the table's name in that model — of one of its
 * columns. Kept in the order of the runs.
 */
export interface TUnfinishedRename {
  from: string;
  to: string;
  table?: string;
  /** The table's stored snapshot was written after it: the rename ran. */
  done?: true;
}

/**
 * Where unfinished renames took `name`: the first name on its way that is
 * `present` in the database, unless the model `wanted`s that one for itself.
 */
export function movedTo(
  name: string | undefined,
  renames: readonly TUnfinishedRename[] | undefined,
  present: (name: string) => boolean,
  wanted: (name: string) => boolean,
): string | undefined {
  if (name === undefined || !renames?.length) return undefined;
  const names = new Set([name]);
  for (const at of names) {
    for (const { from, to } of renames) {
      if (from !== at || names.has(to)) continue;
      if (!present(to)) names.add(to);
      else if (!wanted(to)) return to;
    }
  }
  return undefined;
}

/** The name the column `name` (or the object around it) has after `renames`, one after the other. */
export function renamedPath(name: string, renames: readonly TUnfinishedRename[]): string {
  let at = name;
  for (const { from, to } of renames) {
    if (at === from || at.startsWith(`${from}.`)) at = to + at.slice(from.length);
  }
  return at;
}

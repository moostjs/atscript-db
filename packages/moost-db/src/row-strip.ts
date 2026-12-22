import { isEmptyObject, isPlainObject } from "@atscript/db";

import { omitKeys } from "./actions/rows-by-id";

/** Paths read for the server only, removed from the rows again — see {@link stripRows}. */
export interface TRowStrip {
  /** Top-level keys. */
  readonly dropKeys: readonly string[];
  /** Nested paths. */
  readonly dropPaths: readonly TDropPath[];
}

/** What a strip needs to know of a readable's nested objects. */
export interface TRowShape {
  /** The columns strictly below the object `path` — an array counts as one; empty for a column. */
  columnsBelow(path: string): readonly string[];
  /** The leaves strictly below `path`, inside arrays too — empty for a leaf. */
  leavesBelow(path: string): readonly string[];
  /**
   * What a read returns for the object at `path` when none of the leaves it
   * selects below it has a value: no key, `null` or `{}`. `undefined`: the
   * object as it is stored.
   */
  bareParent(path: string): TBareParent | undefined;
}

type TBareParent = "absent" | "null" | "empty";

/** A nested path to remove (dot-split). */
interface TDropPath {
  readonly parts: readonly string[];
  /**
   * Per depth, what becomes of the parent there once the strip leaves it
   * without a value, so that its shape does not tell that the stripped path
   * had one: what {@link TRowShape.bareParent} says, or — in an inclusion
   * read whose client selected nothing at or below it — `"gone"`, a `null`
   * parent included.
   */
  readonly bare: readonly (TBareParent | "gone" | undefined)[];
}

/** Plans the removal of `paths` from the rows of a read — `selected`: the client's own paths, for an inclusion read. */
export function planStrip(
  paths: readonly string[],
  selected: readonly string[] | undefined,
  shape?: TRowShape,
): TRowStrip {
  const dropKeys: string[] = [];
  const dropPaths: TDropPath[] = [];
  for (const path of paths) {
    if (path.includes(".")) dropPaths.push(dropPath(path, selected, shape));
    else dropKeys.push(path);
  }
  return { dropKeys, dropPaths };
}

function dropPath(
  path: string,
  selected: readonly string[] | undefined,
  shape: TRowShape | undefined,
): TDropPath {
  const parts = path.split(".");
  const bare = parts.slice(0, -1).map((_, depth) => {
    const parent = parts.slice(0, depth + 1).join(".");
    // a parent the client selected something at or below is its own data
    const own =
      selected === undefined ||
      selected.some((sel) => sel === parent || sel.startsWith(`${parent}.`));
    return own ? shape?.bareParent(parent) : "gone";
  });
  return { parts, bare };
}

/**
 * Removes what a read must not carry from `rows`, in place in the array: a
 * plain row losing a top-level key is replaced by a rebuilt copy (`omitKeys`:
 * it stays in fast mode), any other object loses it in place; nested paths
 * are deleted inside the row.
 */
export function stripRows(rows: Record<string, unknown>[], strip: TRowStrip): void {
  const { dropKeys, dropPaths } = strip;
  if (dropKeys.length === 0 && dropPaths.length === 0) return;
  const top = new Set(dropKeys);
  for (let r = 0; r < rows.length; r++) {
    let row = rows[r]!;
    if (isPlainObject(row)) row = rows[r] = omitKeys(row, top);
    else for (const key of dropKeys) delete row[key];
    for (const { parts, bare } of dropPaths) stripPath(row, parts, 0, bare);
  }
}

/**
 * Deletes the path `parts` below `value`, through arrays of objects (an
 * excluded `items.qty` under a JSON-array input leaves every element), and
 * gives a parent left without a value the shape `bare` names.
 */
function stripPath(
  value: unknown,
  parts: readonly string[],
  depth: number,
  bare: TDropPath["bare"],
): void {
  if (Array.isArray(value)) {
    for (const element of value) stripPath(element, parts, depth, bare);
    return;
  }
  if (!isPlainObject(value)) return;
  const key = parts[depth]!;
  if (depth === parts.length - 1) {
    delete value[key];
    return;
  }
  const child = value[key];
  stripPath(child, parts, depth + 1, bare);
  const to = bare[depth];
  if (to === "gone" && child === null) delete value[key];
  else if (to !== undefined && isPlainObject(child)) {
    if (to === "gone" || to === "absent") {
      if (isEmptyObject(child)) delete value[key];
    } else if (Object.values(child).every((v) => v === null || v === undefined)) {
      value[key] = to === "null" ? null : {};
    }
  }
}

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

/** `"absent"`: no key instead of `{}`; `"gone"`: no key instead of `null` either. */
type TBareParent = "absent" | "null" | "empty" | "gone";

/** A nested path to remove (dot-split). */
interface TDropPath {
  readonly parts: readonly string[];
  /**
   * Per depth, what becomes of the parent there once the strip leaves it
   * without a value, so that its shape does not tell that the stripped path
   * had one: what {@link TRowShape.bareParent} says, or — in an inclusion
   * read whose client selected nothing at or below it — `"gone"`, a `null`
   * parent included; so is a parent an exclusion read excluded whole.
   */
  readonly bare: readonly (TBareParent | undefined)[];
}

/**
 * Plans the removal of `paths` from the rows of a read (a path that ends with a
 * dot names no key: only the objects on its way are judged) — `selected`: the
 * client's own paths, for an inclusion read; `isEmptied`: whether an exclusion
 * read leaves nothing of an object.
 */
export function planStrip(
  paths: readonly string[],
  selected: readonly string[] | undefined,
  shape?: Pick<TRowShape, "bareParent">,
  isEmptied: (parent: string) => boolean = () => false,
): TRowStrip {
  const dropKeys: string[] = [];
  const dropPaths: TDropPath[] = [];
  for (const path of paths) {
    if (path.includes(".")) dropPaths.push(dropPath(path, selected, shape, isEmptied));
    else dropKeys.push(path);
  }
  return { dropKeys, dropPaths };
}

function dropPath(
  path: string,
  selected: readonly string[] | undefined,
  shape: Pick<TRowShape, "bareParent"> | undefined,
  isEmptied: (parent: string) => boolean,
): TDropPath {
  const parts = path.split(".");
  const bare = parts.slice(0, -1).map((_, depth) => {
    const parent = parts.slice(0, depth + 1).join(".");
    // a parent the client selected something at or below is its own data
    const own =
      selected === undefined
        ? !isEmptied(parent)
        : selected.some((sel) => sel === parent || sel.startsWith(`${parent}.`));
    return own ? shape?.bareParent(parent) : "gone";
  });
  return { parts, bare };
}

/**
 * Removes what a read must not carry from `rows`, in place in the array: a
 * plain row losing a top-level key is replaced by a rebuilt copy (`omitKeys`:
 * it stays in fast mode), any other object loses it in place; nested paths
 * are removed from copies of the objects holding them.
 */
export function stripRows(rows: Record<string, unknown>[], strip: TRowStrip): void {
  const { dropKeys, dropPaths } = strip;
  if (dropKeys.length === 0 && dropPaths.length === 0) return;
  const top = new Set(dropKeys);
  for (let r = 0; r < rows.length; r++) {
    let row = rows[r]!;
    if (isPlainObject(row)) row = rows[r] = omitKeys(row, top);
    else for (const key of dropKeys) delete row[key];
    if (!isPlainObject(row)) continue;
    for (const { parts, bare } of dropPaths) stripPath(row, parts, 0, bare);
  }
}

/**
 * Deletes the path `parts` below `owner` — a row, or a copy made here —,
 * through arrays of objects (an excluded `items.qty` under a JSON-array input
 * leaves every element), and gives a parent left without a value the shape
 * `bare` names. The objects on the way are replaced by copies: a hook may have
 * put the same object under a host field, which keeps it whole.
 */
function stripPath(
  owner: Record<string, unknown>,
  parts: readonly string[],
  depth: number,
  bare: TDropPath["bare"],
): void {
  const key = parts[depth]!;
  if (depth === parts.length - 1) {
    delete owner[key];
    return;
  }
  const child = owner[key];
  const next = withoutPath(child, parts, depth + 1, bare);
  if (next !== child) owner[key] = next;
  const to = bare[depth];
  if (to === "gone" && next === null) delete owner[key];
  else if (to !== undefined && isPlainObject(next)) {
    if (to === "gone" || to === "absent") {
      if (isEmptyObject(next)) delete owner[key];
    } else if (Object.values(next).every((v) => v === null || v === undefined)) {
      owner[key] = to === "null" ? null : {};
    }
  }
}

/** `value` without the path `parts` from `depth` on; not an object or an array: as it is. */
function withoutPath(
  value: unknown,
  parts: readonly string[],
  depth: number,
  bare: TDropPath["bare"],
): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutPath(item, parts, depth, bare));
  if (!isPlainObject(value)) return value;
  const copy = { ...value };
  stripPath(copy, parts, depth, bare);
  return copy;
}

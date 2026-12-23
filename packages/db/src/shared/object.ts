/**
 * Plain object: prototype is `Object.prototype` or `null` — never a class
 * instance (`Date`, `Uint8Array`, `ObjectId`, …) and never an array.
 * Browser-safe; shared by the write paths, the HTTP shape gate and the client.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Zero-allocation emptiness check for a plain object (`{}` → `true`). */
export function isEmptyObject(obj: Record<string, unknown>): boolean {
  for (const _ in obj) return false;
  return true;
}

/** `value` is a plain object without keys. */
export function isEmptyPlainObject(value: unknown): boolean {
  return isPlainObject(value) && isEmptyObject(value);
}

/** `items` mapped by `fn`, copy-on-change: the same array when no item changes. */
export function mapItems<T>(items: T[], fn: (item: T) => T): T[] {
  let out: T[] | undefined;
  for (let i = 0; i < items.length; i++) {
    const next = fn(items[i]!);
    if (next !== items[i]) (out ??= items.slice())[i] = next;
  }
  return out ?? items;
}

/**
 * Finds the nearest ancestor of `path` that belongs to `set` (any keyed
 * container: a `Set` or a `Map`).
 * Used by both the build pipeline (in `_classifyFields`) and
 * runtime reconstruction on the Readable.
 */
export function findAncestorInSet(
  path: string,
  set: Pick<ReadonlySet<string>, "has">,
): string | undefined {
  let pos = path.length;
  while ((pos = path.lastIndexOf(".", pos - 1)) !== -1) {
    const ancestor = path.slice(0, pos);
    if (set.has(ancestor)) {
      return ancestor;
    }
  }
  return undefined;
}

/** The path of the field `name` next to `path`, in the same object (`price.amount`, `currency` → `price.currency`). */
export function siblingPath(path: string, name: string): string {
  return path.slice(0, path.lastIndexOf(".") + 1) + name;
}

/** `path` itself if it is in `set`, else its nearest ancestor in `set` ({@link findAncestorInSet}). */
export function selfOrAncestor(path: string, set: ReadonlySet<string>): string | undefined {
  return set.has(path) ? path : findAncestorInSet(path, set);
}

/** Splits a dot-path once; an already split path is used as-is. */
function segmentsOf(path: string | readonly string[]): readonly string[] {
  return typeof path === "string" ? path.split(".") : path;
}

/**
 * Reads a dot-path (or its segments) off a nested plain object: `undefined`
 * past a missing step, or a step that is not a plain object (arrays are not
 * descended into — no positional indexing).
 */
export function getPath(row: Record<string, unknown>, path: string | readonly string[]): unknown {
  let current: unknown = row;
  for (const seg of segmentsOf(path)) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

/**
 * The value `row` holds for the field `path` — under the path itself (a
 * top-level field, or a decomposed patch's dotted key), else read through its
 * nested objects.
 */
export function fieldValue(row: Record<string, unknown>, path: string): unknown {
  return path in row || !path.includes(".") ? row[path] : getPath(row, path);
}

/**
 * Deletes a dot-path (or its segments) from a nested plain object; a no-op
 * when an intermediate step is missing or not a plain object.
 */
export function deletePath(
  target: Record<string, unknown>,
  path: string | readonly string[],
): void {
  const segments = segmentsOf(path);
  let current: unknown = target;
  for (let i = 0; i < segments.length - 1; i++) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      return;
    }
    current = (current as Record<string, unknown>)[segments[i]!];
  }
  if (current !== null && typeof current === "object" && !Array.isArray(current)) {
    delete (current as Record<string, unknown>)[segments[segments.length - 1]!];
  }
}

/**
 * `JSON.stringify` with object keys sorted at every level — one string per
 * JSON value, whatever its key order (`{"b":1,"a":2}` = `{"a":2,"b":1}`).
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v === null || typeof v !== "object" || Array.isArray(v)
      ? v
      : // `fromEntries` defines each key as an own property — `__proto__` included
        Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
}

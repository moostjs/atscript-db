import { isPlainObject, mapItems } from "./object";

/**
 * `value` without what the path `segments` (from `at` on) leads to, where
 * `drop` holds — copied along the way, `value` itself when nothing is
 * dropped. An array on the path is entered by every element, a patch's array
 * operators by every item of theirs.
 */
function withoutPath(
  value: unknown,
  segments: readonly string[],
  at: number,
  drop: (value: unknown) => boolean,
): unknown {
  const inner = (v: unknown) => withoutPath(v, segments, at, drop);
  if (Array.isArray(value)) return mapItems(value, inner);
  if (!isPlainObject(value)) return value;
  const key = segments[at]!;
  if (Object.hasOwn(value, key)) {
    const child = value[key];
    if (at === segments.length - 1) {
      if (!drop(child)) return value;
      const { [key]: _, ...rest } = value;
      return rest;
    }
    const next = withoutPath(child, segments, at + 1, drop);
    return next === child ? value : { ...value, [key]: next };
  }
  let out: Record<string, unknown> | undefined;
  for (const op in value) {
    if (!op.startsWith("$") || !Array.isArray(value[op])) continue;
    const items = mapItems(value[op] as unknown[], inner);
    if (items !== value[op]) (out ??= { ...value })[op] = items;
  }
  return out ?? value;
}

/**
 * Drops the value at the path `segments` of `row` where `drop` holds: `row`
 * is changed in place, the objects inside it are copied.
 */
export function dropPath(
  row: Record<string, unknown>,
  segments: readonly string[],
  drop: (value: unknown) => boolean = () => true,
): void {
  const head = segments[0]!;
  if (!Object.hasOwn(row, head)) return;
  if (segments.length === 1) {
    if (drop(row[head])) delete row[head];
    return;
  }
  const next = withoutPath(row[head], segments, 1, drop);
  if (next !== row[head]) row[head] = next;
}

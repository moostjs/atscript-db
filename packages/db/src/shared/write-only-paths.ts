import type { TAtscriptAnnotatedType, TAtscriptTypeObject } from "@atscript/typescript/utils";

import { isNavRelation } from "./nav-relation";
import { isPlainObject } from "./object";
import { storedObjectType } from "./union-shape";

const memo = new WeakMap<TAtscriptAnnotatedType, ReadonlySet<string>>();

/**
 * The dot-paths below the object `root` that are write-only: a
 * `@db.writeOnly` field, every field inside one, and every object holding
 * one. A client never reads them back, so a patch that replaces the object
 * around such a path and leaves the path out keeps its stored value, on every
 * adapter — an explicit `null` for the path, or for an object around it,
 * clears it. Paths lead through stored objects only
 * ({@link storedObjectType}); a `@db.json`, `@db.encrypted` or array value is
 * one value, write-only by its own annotation. A navigation
 * property is not entered. Memoized per type.
 */
export function writeOnlyPaths(root: TAtscriptAnnotatedType): ReadonlySet<string> {
  let paths = memo.get(root);
  if (paths) return paths;
  const out = new Set<string>();
  const onPath = new Set<object>();
  /** Whether `type` holds a write-only path. */
  const visit = (
    type: TAtscriptAnnotatedType<TAtscriptTypeObject>,
    prefix: string,
    sealed: boolean,
  ): boolean => {
    if (onPath.has(type.type)) return false; // a recursive type
    onPath.add(type.type);
    let holds = false;
    for (const [key, prop] of type.type.props) {
      if (isNavRelation(prop)) continue;
      const meta = prop.metadata;
      const path = prefix ? `${prefix}.${key}` : key;
      const own = sealed || meta.has("db.writeOnly");
      const object =
        meta.has("db.json") || meta.has("db.encrypted") ? undefined : storedObjectType(prop);
      const inner = object ? visit(object, path, own) : false;
      if (own || inner) {
        out.add(path);
        holds = true;
      }
    }
    onPath.delete(type.type);
    return holds;
  };
  const object = storedObjectType(root);
  if (object) visit(object, "", false);
  memo.set(root, (paths = out));
  return paths;
}

/**
 * `next`, which replaces `stored` (values of the object `type`), with every
 * write-only path it leaves out ({@link writeOnlyPaths}) taken from
 * `stored`. `next` itself when there is nothing to take.
 */
export function keepWriteOnly(
  next: Record<string, unknown>,
  stored: Record<string, unknown>,
  type: TAtscriptAnnotatedType,
): Record<string, unknown> {
  const paths = writeOnlyPaths(type);
  return paths.size === 0 ? next : keepAt(next, stored, paths, "");
}

function keepAt(
  next: Record<string, unknown>,
  stored: Record<string, unknown>,
  paths: ReadonlySet<string>,
  prefix: string,
): Record<string, unknown> {
  let out = next;
  for (const [key, value] of Object.entries(stored)) {
    const path = prefix + key;
    if (!paths.has(path)) continue;
    const sent = next[key];
    const kept =
      sent === undefined
        ? value
        : isPlainObject(sent) && isPlainObject(value)
          ? keepAt(sent, value, paths, `${path}.`)
          : sent;
    if (kept === sent) continue;
    if (out === next) out = { ...next };
    out[key] = kept;
  }
  return out;
}

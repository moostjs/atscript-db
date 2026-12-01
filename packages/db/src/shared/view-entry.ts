import { isSameProp } from "@atscript/typescript/utils";
import type { AtscriptRef, TAtscriptAnnotatedType } from "@atscript/typescript/utils";

/**
 * The `@db.view.for` entry type of a managed view type; `undefined` for a
 * table or an external view.
 * @since 0.1.205
 */
export function viewEntryType(type: TAtscriptAnnotatedType): TAtscriptAnnotatedType | undefined {
  const ref = type.metadata.get("db.view.for") as AtscriptRef | undefined;
  if (!ref) return undefined;
  return (typeof ref === "function" ? ref : ref.type)();
}

const inheritedCache = new WeakMap<TAtscriptAnnotatedType, ReadonlySet<string>>();
const readOnlyFieldsCache = new WeakMap<TAtscriptAnnotatedType, ReadonlySet<string>>();
const NONE: ReadonlySet<string> = new Set();

/**
 * The top-level fields a view inherits from its entry (`extends`): the entry's
 * own props, or an `annotate` block's override of one (`isSameProp` sees
 * through the block's layer). Such a field IS the entry's field — it reads the
 * entry's column under its own name, its type's chain ref (a foreign key's
 * `Customer.id`) is never followed, it carries the entry's seals, and its
 * index / search-index annotations stay the entry's. An `annotate … as` copy
 * (or an alias) of a view inherits what its source does — its block only
 * annotates, though the fields it names are the copy's own nodes (since
 * 0.1.208). Empty for a table or an external view. The one runtime identity
 * check of thin views.
 * @since 0.1.205
 */
export function inheritedFields(type: TAtscriptAnnotatedType): ReadonlySet<string> {
  if (type.ref?.field === "") return inheritedFields(type.ref.type());
  const cached = inheritedCache.get(type);
  if (cached) return cached;
  const entry = viewEntryType(type);
  const inherited = new Set<string>();
  if (entry?.type.kind === "object" && type.type.kind === "object") {
    for (const [name, prop] of type.type.props) {
      const entryProp = entry.type.props.get(name);
      if (entryProp && isSameProp(entryProp, prop)) inherited.add(name);
    }
  }
  inheritedCache.set(type, inherited);
  return inherited;
}

/**
 * The read-only fields of a `@db.view.writable` view: the top-level fields it
 * declares itself — join columns, `@db.compute` and `@db.compute.host` fields —
 * rather than inherits from its entry ({@link inheritedFields}). A write
 * through the view's controller drops them; `/meta` serves them with
 * `fields[path].readOnly` (since 0.1.209). An `annotate … as` copy of the
 * view has the view's set (since 0.1.208). Empty for any other type.
 * @since 0.1.205
 */
export function writableViewReadOnlyFields(type: TAtscriptAnnotatedType): ReadonlySet<string> {
  if (!type.metadata.has("db.view.writable") || type.type.kind !== "object") return NONE;
  const cached = readOnlyFieldsCache.get(type);
  if (cached) return cached;
  const inherited = inheritedFields(type);
  const own = new Set<string>();
  for (const name of type.type.props.keys()) {
    if (!inherited.has(name)) own.add(name);
  }
  readOnlyFieldsCache.set(type, own);
  return own;
}

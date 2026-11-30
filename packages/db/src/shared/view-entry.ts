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

/**
 * Whether a view field is one the view inherits from its entry (`extends`):
 * the entry's own prop, or an `annotate` block's override of it (`isSameProp`
 * sees through the block's layer). Such a field IS the entry's field — it reads
 * the entry's column under its own name, its type's chain ref (a foreign
 * key's `Customer.id`) is never followed, it carries the entry's seals, and
 * its index / search-index annotations stay the entry's. The one runtime
 * identity check of thin views.
 * @since 0.1.205
 */
export function inheritedFromEntry(
  entry: TAtscriptAnnotatedType | undefined,
  fieldName: string,
  fieldType: TAtscriptAnnotatedType,
): boolean {
  if (entry?.type.kind !== "object") return false;
  const entryProp = entry.type.props.get(fieldName);
  return entryProp !== undefined && isSameProp(entryProp, fieldType);
}

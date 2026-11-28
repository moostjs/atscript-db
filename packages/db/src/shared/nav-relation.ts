import { NAV_PROP_ANNOTATIONS } from "@atscript/core/nav";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

/**
 * Returns true if the annotated type is a navigation relation (TO / FROM /
 * VIA / STORE — `NAV_PROP_ANNOTATIONS` of `@atscript/core/nav`).
 */
export function isNavRelation(type: TAtscriptAnnotatedType): boolean {
  return !!type.metadata && NAV_PROP_ANNOTATIONS.some((key) => type.metadata.has(key));
}

/**
 * The `stopAt` of a table's `flattenAnnotatedType` (since 0.1.198): a
 * navigation property is listed, nothing below it — the target's paths
 * belong to the target table.
 */
export function stopAtNav(_path: string, type: TAtscriptAnnotatedType): boolean {
  return isNavRelation(type);
}

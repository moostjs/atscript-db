import { NAV_PROP_ANNOTATIONS } from "@atscript/core/nav";
import type { TAtscriptAnnotatedType, TAtscriptTypeArray } from "@atscript/typescript/utils";

/**
 * Returns true if the annotated type is a navigation relation (TO / FROM /
 * VIA / STORE — `NAV_PROP_ANNOTATIONS` of `@atscript/core/nav`).
 */
export function isNavRelation(type: TAtscriptAnnotatedType): boolean {
  return !!type.metadata && NAV_PROP_ANNOTATIONS.some((key) => type.metadata.has(key));
}

/**
 * Returns true if the field has no column of its own: `@db.ignore`,
 * `@db.compute.host` or a navigation relation. Its type, however deep, is
 * one value — annotations inside it describe no column.
 */
export function isUnstored(type: TAtscriptAnnotatedType): boolean {
  const m = type.metadata;
  return !!m && (m.has("db.ignore") || m.has("db.compute.host") || isNavRelation(type));
}

/**
 * The `stopAt` of a table's / view's `flattenAnnotatedType`: an unstored
 * field ({@link isUnstored}) is listed, nothing below it — a navigation
 * target's paths belong to the target table, and an ignored or
 * host-computed field holds no columns.
 */
export function stopAtUnstored(_path: string, type: TAtscriptAnnotatedType): boolean {
  return isUnstored(type);
}

/**
 * The type a navigation field leads to: its element's (a to-many field) or
 * its own, through a reference — the table its nested writes write.
 */
export function navTargetType(fieldType: TAtscriptAnnotatedType): TAtscriptAnnotatedType {
  const element =
    fieldType.type.kind === "array" ? (fieldType.type as TAtscriptTypeArray).of : fieldType;
  return element.ref?.type() ?? element;
}

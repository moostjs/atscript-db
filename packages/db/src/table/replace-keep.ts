import { invalidQuery } from "../db-error";
import { findAncestorInSet, isPlainObject } from "../shared/object";
import { isStoredByField } from "../shared/union-shape";
import type { TableMetadata } from "./table-metadata";

/**
 * What a replace does with the fields its `keep` option names
 * (`TWriteOptions.keep`): the same for every row of the call.
 */
export interface TKeepPlan {
  /** The kept fields as the table stores them — a path inside a value stored whole names that value. */
  readonly paths: ReadonlySet<string>;
  /**
   * The fields a row may leave out whatever their type requires: the kept ones
   * and every object holding one — left out, it is kept whole.
   */
  readonly optional: ReadonlySet<string>;
}

/** The {@link TKeepPlan} of `fields`; `undefined` when the table keeps nothing for them. */
export function planKeep(meta: TableMetadata, fields: readonly string[]): TKeepPlan | undefined {
  const named = new Set<string>();
  for (const field of fields) {
    if (isTableOwned(meta, field)) continue;
    if (!meta.flatMap.has(field)) {
      throw invalidQuery(field, `keep: "${field}" is not a field of this table`);
    }
    named.add(storedPath(meta, field));
  }
  const paths = new Set([...named].filter((path) => findAncestorInSet(path, named) === undefined));
  if (paths.size === 0) return undefined;
  const optional = new Set(paths);
  for (const path of paths) {
    for (let dot = path.indexOf("."); dot !== -1; dot = path.indexOf(".", dot + 1)) {
      optional.add(path.slice(0, dot));
    }
  }
  return { paths, optional };
}

/**
 * A field the write itself decides or already keeps, or one without a column
 * (the row itself, `""` in the table's field map, included): never the
 * caller's to keep.
 */
function isTableOwned(meta: TableMetadata, field: string): boolean {
  const top = field.split(".", 1)[0]!;
  return (
    field === "" ||
    meta.navFields.has(top) ||
    meta.ignoredFields.has(top) ||
    meta.derivedFields.has(field) ||
    meta.primaryKeys.includes(top) ||
    meta.insertOnly.has(top) ||
    meta.versionField === top ||
    meta.onUpdateNow.has(top) ||
    meta.onUpdateInc.has(top)
  );
}

/** `path`, or the value stored whole (an array, `@db.json`, a union of objects, …) it lies in. */
function storedPath(meta: TableMetadata, path: string): string {
  for (let dot = path.indexOf("."); dot !== -1; dot = path.indexOf(".", dot + 1)) {
    const parent = path.slice(0, dot);
    const type = meta.flatMap.get(parent);
    if (!type || !isStoredByField(type)) return parent;
  }
  return path;
}

/**
 * The fields of the replace row `row` that keep their stored value: those of
 * the plan it carries no value for, or the outermost object around one that it
 * leaves out. A `null` is a value, also of an object around the field.
 */
export function keptFieldsOf(plan: TKeepPlan, row: Record<string, unknown>): string[] {
  const kept = new Set<string>();
  for (const path of plan.paths) {
    let value: unknown = row;
    for (let start = 0; start <= path.length && isPlainObject(value);) {
      const dot = path.indexOf(".", start);
      const end = dot === -1 ? path.length : dot;
      value = value[path.slice(start, end)];
      if (value === undefined) kept.add(path.slice(0, end));
      start = end + 1;
    }
  }
  return [...kept];
}

/** The stored columns of the logical fields `kept`: document paths, or every column of each. */
export function keptColumns(meta: TableMetadata, kept: readonly string[]): string[] {
  if (meta.nestedObjects) return kept.map((path) => meta.documentPath(path));
  const names = new Set(kept);
  return meta.storedDescriptors
    .filter(({ path }) => names.has(path) || findAncestorInSet(path, names) !== undefined)
    .map((fd) => fd.physicalName);
}

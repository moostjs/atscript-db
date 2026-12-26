import { NAV_PROP_ANNOTATIONS } from "@atscript/core/nav";

/**
 * The rules of an owner field (`@db.table.ownedBy`) the compiler plugin and
 * the runtime share.
 */

/** Annotations an owner field cannot carry, with the reason. */
export const OWNER_INCOMPATIBLE: ReadonlyArray<readonly [annotation: string, why: string]> = [
  ...NAV_PROP_ANNOTATIONS.map((name) => [name, "a relation holds no value of its own"] as const),
  ["db.ignore", "an ignored field is not stored"],
  ["db.json", "the database cannot compare a value stored as JSON"],
  ["db.encrypted", "the database cannot compare an encrypted value"],
  ["db.column.derived", "a derived field is computed, never written"],
  ["db.compute", "a computed field holds no stored value"],
  ["db.compute.host", "a computed field holds no stored value"],
  ["db.column.version", "every write changes the version"],
  ["db.onUpdate.now", "every write changes the field"],
  ["db.onUpdate.inc", "every write changes the field"],
  ["db.writable.update", "an insert cannot set the field"],
];

/** The actions of a foreign key that holds an owner field which would hand a row to another owner. */
export const OWNER_CHANGING_ACTIONS: ReadonlySet<string> = new Set(["setNull", "setDefault"]);

export const OWNER_ACTION_ANNOTATIONS = ["db.rel.onDelete", "db.rel.onUpdate"] as const;

/** The design types an owner field may have. */
export const OWNER_TYPES: ReadonlySet<string> = new Set(["string", "number"]);

/** Why field `name` cannot say whose a row is: one wording for the compiler and the runtime. */
export const ownerFieldMessage = {
  unknown: (name: string, type: string) =>
    `@db.table.ownedBy '${name}': "${type}" has no field "${name}"`,
  repeated: (name: string) => `@db.table.ownedBy '${name}': the field is named twice`,
  optional: (name: string) =>
    `@db.table.ownedBy '${name}': the field must be required — a row without an owner would belong to nobody`,
  type: (name: string) => `@db.table.ownedBy '${name}': the field must be a string or a number`,
  collate: (name: string, collation: string) =>
    `@db.table.ownedBy '${name}': the field cannot carry @db.column.collate '${collation}' — owners that differ in case or accents would be one, only 'binary' tells every text apart`,
  inexact: (name: string, column: string) =>
    `@db.table.ownedBy '${name}': the database may take texts that differ only in case or accents for the same, so two owners could be one — add @db.column.collate 'binary' to ${column}`,
  moves: (name: string, annotation: string, action: string) =>
    `@db.table.ownedBy '${name}': the foreign key of the field cannot have @${annotation} '${action}' — it would give the rows to another owner`,
  incompatible: (name: string, annotation: string, why: string) =>
    `@db.table.ownedBy '${name}': the field cannot carry @${annotation} — ${why}`,
};

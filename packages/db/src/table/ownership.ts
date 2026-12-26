import {
  normalizeForType,
  type AtscriptQueryFieldRef,
  type AtscriptQueryNode,
  type AtscriptRef,
  type TAtscriptAnnotatedType,
  type Validator,
} from "@atscript/typescript/utils";

import { DbError } from "../db-error";
import { computeOf, isFieldRef } from "../query/query-tree";
import { tableNameOf } from "../rel/relation-helpers";
import { isPlainObject } from "../shared/object";
import {
  OWNER_CHANGING_ACTIONS,
  OWNER_INCOMPATIBLE,
  OWNER_MOVES,
  OWNER_TYPES,
  ownerFieldMessage,
} from "../shared/owner-rules";
import { unionValueMembers } from "../shared/union-shape";
import { viewFieldSource, viewSourceOf } from "./view-source";
import { resolveDesignType } from "./db-readable";

/** One field that says whose a row is. */
export interface TOwnerField {
  /**
   * The name an owner is given by: the field `@db.table.ownedBy` names — of
   * a view that has its owner from its entry table, that table's name.
   */
  readonly name: string;
  /** The field of THIS table or view that holds it. */
  readonly path: string;
  readonly type: TAtscriptAnnotatedType;
  readonly validator: Validator;
}

/** Whose rows a table or view holds. */
export type TOwnership =
  | { readonly fields: readonly TOwnerField[]; readonly problem?: undefined }
  /** It reads rows that belong to owners and cannot tell them apart: only `ofAll()` reads it. */
  | { readonly fields?: undefined; readonly problem: string };

/** Who the rows of a bound table belong to: a value per owner field name. */
export interface TRowOwner {
  readonly names: readonly string[];
  readonly values: Readonly<Record<string, string | number>>;
}

/** An owner's fields as one table holds them: the value under the table's own path. */
export interface TOwnedField extends TOwnerField {
  readonly value: string | number;
}

const cache = new WeakMap<TAtscriptAnnotatedType, { ownership: TOwnership | undefined }>();

/**
 * Whose rows a table or view type holds: the fields its `@db.table.ownedBy`
 * names; a managed view without one, the rule of {@link viewOwnership}.
 * `undefined` for a type that has nothing to do with owners.
 * @throws when `@db.table.ownedBy` names a field that cannot hold an owner
 *   (the compiler refuses it too).
 */
export function ownershipOf(type: TAtscriptAnnotatedType): TOwnership | undefined {
  const known = cache.get(type);
  if (known) return known.ownership;
  // A view that reads itself through other views (sync refuses it) is not followed again
  cache.set(type, { ownership: { problem: "it reads itself" } });
  try {
    const ownership = readOwnership(type);
    cache.set(type, { ownership });
    return ownership;
  } catch (error) {
    cache.delete(type);
    throw error;
  }
}

function readOwnership(type: TAtscriptAnnotatedType): TOwnership | undefined {
  const names = type.metadata.get("db.table.ownedBy" as never) as string | string[] | undefined;
  if (names !== undefined) {
    return { fields: declaredFields(type, Array.isArray(names) ? names : [names]) };
  }
  return type.metadata.has("db.view.for" as never) ? viewOwnership(type) : undefined;
}

function declaredFields(type: TAtscriptAnnotatedType, names: readonly string[]): TOwnerField[] {
  const fields: TOwnerField[] = [];
  for (const name of names) {
    const problem = ownerFieldProblem(type, name, fields);
    if (problem) throw new Error(`Table "${tableNameOf(type)}": ${problem}`);
    fields.push(ownerField(name, name, propOf(type, name)!));
  }
  return fields;
}

function ownerField(name: string, path: string, type: TAtscriptAnnotatedType): TOwnerField {
  return { name, path, type, validator: type.validator() };
}

function propOf(type: TAtscriptAnnotatedType, name: string): TAtscriptAnnotatedType | undefined {
  return type.type.kind === "object" ? type.type.props.get(name) : undefined;
}

/** The runtime twin of the compiler's checks. */
function ownerFieldProblem(
  type: TAtscriptAnnotatedType,
  name: string,
  before: readonly TOwnerField[],
): string | undefined {
  const field = propOf(type, name);
  if (!field) return ownerFieldMessage.unknown(name, type.id ?? tableNameOf(type));
  if (before.some((other) => other.name === name)) return ownerFieldMessage.repeated(name);
  const metadata = field.metadata as unknown as ReadonlyMap<string, unknown>;
  for (const [annotation, why] of OWNER_INCOMPATIBLE) {
    if (metadata.has(annotation)) return ownerFieldMessage.incompatible(name, annotation, why);
  }
  const action = metadata.get("db.rel.onDelete") as string | undefined;
  if (action && OWNER_CHANGING_ACTIONS.has(action)) {
    return ownerFieldMessage.incompatible(name, `db.rel.onDelete '${action}'`, OWNER_MOVES);
  }
  if (field.optional || unionValueMembers(field).nullable) return ownerFieldMessage.optional(name);
  return OWNER_TYPES.has(resolveDesignType(field)) ? undefined : ownerFieldMessage.type(name);
}

// ── Views ────────────────────────────────────────────────────────────────────

/** A table or view a managed view reads, by the name its conditions use for it. */
interface TScope {
  name: string;
  type: TAtscriptAnnotatedType;
  ownership: TOwnership | undefined;
}

function scopeOf(type: TAtscriptAnnotatedType): TScope {
  const source = viewSourceOf(type);
  return { name: source.name, type: source.type, ownership: ownershipOf(source.type) };
}

function refType(ref: AtscriptRef): TAtscriptAnnotatedType {
  return typeof ref === "function" ? ref() : ref.type();
}

/**
 * The owner of a managed view without a `@db.table.ownedBy` of its own.
 * `undefined` when nothing it reads has an owner. Else it has the owner of
 * its entry table, if both hold:
 *
 * - every owner field of the entry is a plain column of the view, under any
 *   name;
 * - every join of a table with an owner compares the owner fields too, with
 *   those of the entry or of a table joined that way — a row of somebody
 *   else is then never joined, whatever a foreign key in the data says.
 *
 * Anything else reads rows of several owners and cannot tell them apart.
 */
function viewOwnership(type: TAtscriptAnnotatedType): TOwnership | undefined {
  const metadata = type.metadata as unknown as ReadonlyMap<string, unknown>;
  const entry = scopeOf(refType(metadata.get("db.view.for") as AtscriptRef));
  const joins = (
    (metadata.get("db.view.joins") as
      | Array<{ target: AtscriptRef; condition: AtscriptQueryNode }>
      | undefined) ?? []
  ).map(({ target, condition }) => ({ ...scopeOf(refType(target)), condition }));
  const owned = joins.filter((join) => join.ownership !== undefined);
  if (!entry.ownership && owned.length === 0) return undefined;

  if (!entry.ownership) {
    return { problem: `it joins "${owned[0]!.name}", and its entry "${entry.name}" has no owner` };
  }
  if (!entry.ownership.fields) {
    return { problem: `it reads "${entry.name}": ${entry.ownership.problem}` };
  }

  // Each scope that is known to hold rows of the view's owner only
  const tied = new Map<string, readonly TOwnerField[]>([[entry.name, entry.ownership.fields]]);
  for (const join of owned) {
    const { ownership } = join;
    if (!ownership!.fields) return { problem: `it reads "${join.name}": ${ownership!.problem}` };
    const loose = ownership!.fields.find((field) => !comparesOwner(join, field, entry.type, tied));
    if (loose || ownership!.fields.length !== entry.ownership.fields.length) {
      const name = (loose ?? ownership!.fields[0]!).path;
      return {
        problem:
          `it joins "${join.name}" without its owner — add ` +
          `"${join.type.id ?? join.name}.${name}" = the same field of "${entry.name}" to the join`,
      };
    }
    tied.set(join.name, ownership!.fields);
  }

  const fields: TOwnerField[] = [];
  for (const { name, path } of entry.ownership.fields) {
    const shown = shownAs(type, entry, path);
    if (!shown) return { problem: `it does not show "${path}" of "${entry.name}"` };
    fields.push(ownerField(name, shown, propOf(type, shown)!));
  }
  return { fields };
}

/** The view field that is a plain column over `path` of the entry. */
function shownAs(
  viewType: TAtscriptAnnotatedType,
  entry: TScope,
  path: string,
): string | undefined {
  if (viewType.type.kind !== "object") return undefined;
  for (const [name, field] of viewType.type.props) {
    if (computeOf(field) !== undefined || field.metadata.has("db.ignore" as never)) continue;
    const source = viewFieldSource(viewType, name, field, entry.type);
    if (source.agg || source.sourcePath !== path || !source.sourceType) continue;
    if (viewSourceOf(source.sourceType).name === entry.name) return name;
  }
  return undefined;
}

/** Whether the condition of `join` always compares owner `field` with the one of a `tied` scope. */
function comparesOwner(
  join: TScope & { condition: AtscriptQueryNode },
  field: TOwnerField,
  entry: TAtscriptAnnotatedType,
  tied: ReadonlyMap<string, readonly TOwnerField[]>,
): boolean {
  const scopeName = (ref: AtscriptQueryFieldRef) =>
    viewSourceOf(ref.type ? ref.type() : entry).name;
  const isJoined = (ref: AtscriptQueryFieldRef) =>
    ref.field === field.path && scopeName(ref) === join.name;
  const isTied = (ref: AtscriptQueryFieldRef) =>
    tied.get(scopeName(ref))?.some((f) => f.name === field.name && f.path === ref.field) === true;
  const compares = (node: AtscriptQueryNode): boolean => {
    if ("$and" in node) return node.$and.some(compares);
    if ("$or" in node || "$not" in node || node.op !== "$eq" || !isFieldRef(node.right)) {
      return false;
    }
    const { left, right } = node;
    return (isJoined(left) && isTied(right)) || (isJoined(right) && isTied(left));
  };
  return compares(join.condition);
}

// ── The owner a caller names ─────────────────────────────────────────────────

export function ownerError(
  code: "OWNER_MISSING" | "OWNER_INVALID",
  message: string,
  path = "",
): DbError {
  return new DbError(code, [{ path, message }]);
}

function invalidOwner(path: string, message: string): DbError {
  return ownerError("OWNER_INVALID", message, path);
}

/**
 * Whether `value` can name an owner: a number, or a text that is not empty
 * and has no blanks around it — a database that pads texts (SQL Server,
 * MySQL's older collations) finds `acme` for `acme `.
 */
export function isPlainOwner(value: unknown): value is string | number {
  return typeof value === "string"
    ? value !== "" && value === value.trim()
    : Number.isFinite(value);
}

function plainOwner(name: string, value: unknown): string | number {
  if (isPlainOwner(value)) return value;
  throw invalidOwner(
    name,
    `The owner needs a value for "${name}": a number, or a text without blanks around it, got ${shapeOf(value)}`,
  );
}

/** What `value` is, never its content (it may come from a request). */
function shapeOf(value: unknown): string {
  if (value === null || value === undefined || value === "")
    return JSON.stringify(value) ?? "undefined";
  if (typeof value === "string") {
    return value.trim() === "" ? "a blank text" : "a text with blanks around it";
  }
  if (typeof value === "number") return String(value);
  return Array.isArray(value) ? "an array" : `a value of type ${typeof value}`;
}

/** The owner `{ name: value, … }` names, each of its fields a value. */
export function namedOwner(owner: unknown): TRowOwner {
  const names = isPlainObject(owner) ? Object.keys(owner) : [];
  if (names.length === 0) {
    throw invalidOwner(
      "",
      `The owner must be an object that names its fields, such as { tenantId }, got ${shapeOf(owner)}`,
    );
  }
  const values: Record<string, string | number> = {};
  for (const name of names) {
    values[name] = plainOwner(name, (owner as Record<string, unknown>)[name]);
  }
  return { names, values };
}

/** The owner given to `of()` of a table with owner `fields`: a value for one field, an object for several. */
export function ownerFor(fields: readonly TOwnerField[], owner: unknown): TRowOwner {
  if (fields.length > 1) {
    const named = namedOwner(owner);
    const missing = fields.find(({ name }) => !Object.hasOwn(named.values, name));
    if (missing) plainOwner(missing.name, undefined);
    const extra = named.names.find((name) => !fields.some((field) => field.name === name));
    if (extra !== undefined) throw invalidOwner(extra, `"${extra}" is no field of the owner`);
    return named;
  }
  const { name } = fields[0]!;
  return { names: [name], values: { [name]: plainOwner(name, owner) } };
}

/**
 * `owner` in the fields of one table, each value as the table stores it
 * (its `@normalize.*` applied) and valid for its type; `undefined` when the
 * owner has other fields than the table asks for.
 */
export function ownedFields(
  fields: readonly TOwnerField[],
  owner: TRowOwner,
): TOwnedField[] | undefined {
  if (fields.length !== owner.names.length) return undefined;
  if (fields.some(({ name }) => !Object.hasOwn(owner.values, name))) return undefined;
  return fields.map((field) => {
    const value = ownerValue(field, owner.values[field.name]);
    if (value === undefined) {
      throw invalidOwner(field.name, `The owner is no valid value of "${field.name}"`);
    }
    return { ...field, value };
  });
}

/** `value` as `field` stores it; `undefined` when it is no value of the field. */
export function ownerValue(field: TOwnerField, value: unknown): string | number | undefined {
  if (typeof value !== resolveDesignType(field.type)) return undefined;
  const stored = normalizeForType(field.type, value) as string | number;
  return field.validator.validate(stored, true) ? stored : undefined;
}

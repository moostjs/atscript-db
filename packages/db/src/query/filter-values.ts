import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import type { ComparisonOp, FilterExpr } from "@uniqu/core";
import { isAggregateExpr, isAggregateOfExpr, isBucketExpr, isSelectArithExpr } from "@uniqu/core";

import { DbError, invalidQuery } from "../db-error";
import { resolveAlias } from "../agg";
import type { TableMetadata } from "../table/table-metadata";
import type { TDbFieldMeta } from "../types";
import { isPlainObject } from "../shared/object";
import { hasRelationOp } from "./relation-filter";
import { aliasKind, fieldKind, type TAliasKind, type TColumnSource } from "./aggregate-fns";
import { canonicalLong, writeLong } from "../shared/exact";
import { jsonValueAncestor } from "./buckets";
import { INTEGER_REGEX_OP } from "../shared/search-term";
import { searchMemberKind } from "../shared/search-fields";
import { unionValueMembers } from "../shared/union-shape";

/**
 * Filter VALUE guard: every comparison operand must be able
 * to denote the field's declared scalar type, so a mistyped value is one
 * `INVALID_QUERY` on every adapter instead of an engine error (PostgreSQL
 * `invalid input syntax`), a silent cast (MySQL `'x'` → `0`, wrong rows) or
 * an empty result (SQLite / MongoDB / memory).
 *
 * Accepted per scalar kind (`null` / `undefined` always pass; so does a class
 * instance such as an `ObjectId`, which only programmatic callers send and
 * which its adapter handles natively — a `Date` only on a field that holds
 * numbers, as its epoch milliseconds). {@link comparandOf} then makes the
 * accepted value one of the field's kind:
 *
 * - `number` and `decimal` — a number, a bigint, or a numeric string
 *   (`'5'`, `'-1.5e3'`, `'12.50'`) — for a `number`, one a JS number holds
 *   (`'1e400'` is refused);
 * - `long` — a safe-integer number, a bigint, or integer text (blanks, a `+`
 *   and leading zeros tolerated) within the signed 64-bit range (the
 *   core canonicalizes it — `canonicalLong`);
 * - an integer (`number.int` and its sizes, `number.timestamp`, a number
 *   with `@expect.int`, `@db.default.increment` or `@db.default.now`) — an
 *   integral number, a bigint, or an integer string (`'5'`, a finite JS
 *   number): integer columns cannot parse `5.5` (PostgreSQL `invalid input
 *   syntax for type bigint`);
 * - `boolean` — `true` / `false`, or `0` / `1`;
 * - `string` (every `string.*`, string literals) — a string, number, boolean
 *   or bigint: the URL grammar reads an unquoted `?code=123` as a number.
 *
 * A union accepts what any member accepts. An array field compares by
 * element — a comparand is one element of its element type (`$in` / `$nin`
 * take a list of elements) — and `$size` compares its length
 * ({@link checkSize}). JSON (`@db.json`), object, tuple (`db.geoPoint`) and
 * other non-scalar types are opaque — their values are never checked, though
 * an array among them keeps the array rules. `$regex` (and a bare `RegExp`)
 * needs a field that holds strings — or an integer search member
 * (`number.int` and its sizes, `@expect.int`, `@db.default.increment`),
 * which matches the number's decimal text — and a string / `RegExp` pattern.
 * A comparand is never a list ({@link comparesList}) but on a field whose
 * own value is one compared whole (a `db.geoPoint`, a tuple, an opaque
 * value), a `RegExp` only a bare value or the operand of `$eq` / `$ne` /
 * `$regex`; a list is never a field's bare value, an operator map holds
 * operators only, and the field operators are a closed set
 * ({@link FIELD_OPS}). `$exists` / `$geoWithin` are checked by
 * `guardFilter`; relational predicates by the related table.
 */

/** A scalar kind a field's values belong to; `any` = opaque, never checked. */
type TScalarKind = "string" | "number" | "integer" | "decimal" | "long" | "boolean" | "any";

/** The accepted value kinds of a field (union of its members / array element). */
interface TValueType {
  kinds: ReadonlySet<TScalarKind>;
  /** A `number.timestamp` member — the message names epoch milliseconds. */
  timestamp: boolean;
  /** An integer search member — `$regex` matches its decimal text. */
  integerText?: boolean;
  /**
   * An array field — not a `db.geoPoint`, not inside an array: `$size`
   * compares its length, every other operator its elements.
   */
  array?: boolean;
}

const OPAQUE: TValueType = { kinds: new Set<TScalarKind>(["any"]), timestamp: false };
const NUMBER: TValueType = { kinds: new Set<TScalarKind>(["number"]), timestamp: false };
const INTEGER: TValueType = { kinds: new Set<TScalarKind>(["integer"]), timestamp: false };
const STRING: TValueType = { kinds: new Set<TScalarKind>(["string"]), timestamp: false };
const DECIMAL: TValueType = { kinds: new Set<TScalarKind>(["decimal"]), timestamp: false };
const LONG: TValueType = { kinds: new Set<TScalarKind>(["long"]), timestamp: false };
const BOOLEAN: TValueType = { kinds: new Set<TScalarKind>(["boolean"]), timestamp: false };

/**
 * A `sum` of longs: any integer — the sum may pass the int64 range (MongoDB
 * and PostgreSQL's `sum(bigint)` answer a decimal).
 */
const LONG_SUM: TValueType = { kinds: new Set<TScalarKind>(["long", "integer"]), timestamp: false };

/** The values a `$having` comparand of an alias of each {@link TAliasKind} takes. */
const KIND_VALUES: Record<TAliasKind, TValueType> = {
  number: NUMBER,
  decimal: DECIMAL,
  long: LONG,
  boolean: BOOLEAN,
};

function collectKinds(
  type: TAtscriptAnnotatedType | undefined,
  kinds: Set<TScalarKind>,
  out: { timestamp: boolean },
  depth = 0,
): void {
  const def = type?.type as
    | {
        kind: string;
        designType?: string;
        items?: TAtscriptAnnotatedType[];
        of?: TAtscriptAnnotatedType;
        tags?: ReadonlySet<string>;
      }
    | undefined;
  const metadata = type?.metadata as { has?(key: string): boolean } | undefined;
  if (!def || depth > 8) {
    kinds.add("any");
    return;
  }
  switch (def.kind) {
    case "": {
      switch (def.designType) {
        case "string":
          kinds.add("string");
          return;
        case "number": {
          const timestamp = def.tags?.has("timestamp") === true;
          if (timestamp) out.timestamp = true;
          const integer =
            timestamp || def.tags?.has("int") === true || metadata?.has?.("expect.int") === true;
          kinds.add(integer ? "integer" : "number");
          return;
        }
        case "decimal":
          kinds.add("decimal");
          return;
        case "long":
          kinds.add("long");
          return;
        case "boolean":
          kinds.add("boolean");
          return;
        case "null":
        case "undefined":
        case "never":
          // No value besides `null` / `undefined` (always accepted).
          return;
        default:
          kinds.add("any");
          return;
      }
    }
    case "union":
      for (const item of def.items ?? []) collectKinds(item, kinds, out, depth + 1);
      return;
    case "array":
      // A filter on an array field tests its elements (containment).
      collectKinds(def.of, kinds, out, depth + 1);
      return;
    default:
      kinds.add("any");
  }
}

const typeCache = new WeakMap<TDbFieldMeta, TValueType>();

/**
 * The value kinds a filter on `fd` accepts (cached per descriptor). A leaf
 * inside a JSON value (a `@db.json` object or an array, addressable on
 * nested-object adapters) is opaque: its contents are not schema-enforced.
 */
function valueTypeOf(meta: TableMetadata, fd: TDbFieldMeta): TValueType {
  let vt = typeCache.get(fd);
  if (vt) return vt;
  if (
    jsonValueAncestor(fd.path, meta.jsonValueParents) !== undefined ||
    fd.encrypted ||
    fd.isGeoPoint ||
    fd.designType === "json" ||
    fd.designType === "object" ||
    !fd.type
  ) {
    vt = OPAQUE;
  } else {
    const kinds = new Set<TScalarKind>();
    const out = { timestamp: false };
    collectKinds(fd.type, kinds, out);
    // Values generated by `increment` / `now` are integers, and so is a
    // view's count column: so is the column type. A `uuid` or a value the
    // store fills (`store`) is not.
    const metadata = fd.type.metadata as { has?(key: string): boolean } | undefined;
    const integral =
      (fd.defaultValue?.kind === "fn" &&
        fd.defaultValue.fn !== "uuid" &&
        fd.defaultValue.fn !== "store") ||
      metadata?.has?.("db.agg.count") === true ||
      metadata?.has?.("db.agg.countDistinct") === true;
    if (integral && kinds.delete("number")) kinds.add("integer");
    vt =
      kinds.size === 0
        ? OPAQUE
        : {
            kinds,
            timestamp: out.timestamp,
            integerText: searchMemberKind(fd.type) === "integer",
          };
  }
  // `$size` compares an array's length, whatever its elements hold. Inside an
  // array of objects (`presence` is undefined for a path that crosses an
  // array) it would read the arrays of every element (MongoDB's `$where` sees
  // an array of arrays): no array field there.
  if (!fd.isGeoPoint && holdsArrays(fd.type) && meta.presence(fd.path) !== undefined) {
    vt = { ...vt, array: true };
  }
  typeCache.set(fd, vt);
  return vt;
}

/** Whether every value member of `type` is an array (`T[]`, `T[] | null`). */
function holdsArrays(type: TAtscriptAnnotatedType | undefined): boolean {
  if (!type) return false;
  const { members } = unionValueMembers(type);
  return members.length > 0 && members.every((member) => member.type.kind === "array");
}

/** Whether `$regex` on `fd` matches the decimal text of an integer. */
export function isIntegerTextField(meta: TableMetadata, fd: TDbFieldMeta): boolean {
  return valueTypeOf(meta, fd).integerText === true;
}

/**
 * Whether a filter on `fd` accepts `value` as a comparison operand — the
 * guard above (a key part takes the same values).
 */
export function acceptsFilterValue(meta: TableMetadata, fd: TDbFieldMeta, value: unknown): boolean {
  return rejectedValue(valueTypeOf(meta, fd), value) === undefined;
}

/**
 * A decimal literal (`5`, `-1.5`, `.5`, `5.`, `1e3`), surrounding blanks
 * allowed — no hex, no `Infinity`. The fraction is one optional group: two
 * adjacent digit runs (`\d+\.?\d*`) backtrack quadratically on long input.
 */
const NUMERIC_RE = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i;
/** An integer literal (`5`, `-12`), surrounding blanks allowed. */
const INTEGER_RE = /^\s*[+-]?\d+\s*$/;

/**
 * Whether numeric text is a finite JS number — a `number` comparand becomes
 * one (`numericComparand`), so `"1e400"` (Infinity) is refused; a
 * `decimal`'s text is never read as a JS number.
 */
function finiteText(text: string): boolean {
  return Number.isFinite(Number(text));
}

function acceptsScalar(kind: TScalarKind, value: unknown): boolean {
  switch (kind) {
    case "any":
      return true;
    case "string":
      return (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        typeof value === "bigint"
      );
    case "number":
    case "decimal":
      return (
        (typeof value === "number" && Number.isFinite(value)) ||
        typeof value === "bigint" ||
        (typeof value === "string" &&
          NUMERIC_RE.test(value) &&
          (kind === "decimal" || finiteText(value)))
      );
    case "integer":
      return (
        (typeof value === "number" && Number.isInteger(value)) ||
        typeof value === "bigint" ||
        (typeof value === "string" && INTEGER_RE.test(value) && finiteText(value))
      );
    case "long":
      return (
        (typeof value === "number" || typeof value === "bigint" || typeof value === "string") &&
        canonicalLong(value) !== undefined
      );
    default:
      // boolean
      return typeof value === "boolean" || value === 0 || value === 1;
  }
}

/** The first element of `value` (itself when not an array) `vt` rejects, or `undefined`. */
function rejectedValue(vt: TValueType, value: unknown): { value: unknown } | undefined {
  if (vt.kinds.has("any") || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const bad = rejectedValue(vt, item);
      if (bad) return bad;
    }
    return undefined;
  }
  if (value instanceof Date) {
    const numeric = vt.kinds.has("number") || vt.kinds.has("integer");
    return numeric && !Number.isNaN(value.getTime()) ? undefined : { value };
  }
  // Class instances (`ObjectId`, …) are the adapters' own currency.
  if (typeof value === "object" && !isPlainObject(value)) return undefined;
  for (const kind of vt.kinds) {
    if (acceptsScalar(kind, value)) return undefined;
  }
  return { value };
}

const KIND_LABEL: Record<Exclude<TScalarKind, "any">, string> = {
  string: "a string",
  number: "a number",
  integer: "an integer",
  decimal: "a decimal (number or numeric string)",
  long: "a 64-bit integer (integer string or safe integer)",
  boolean: "a boolean",
};

function expectedOf(vt: TValueType): string {
  const labels: string[] = [];
  for (const kind of vt.kinds) {
    if (kind === "any") continue;
    labels.push(
      kind === "integer" && vt.timestamp ? "an integer (epoch milliseconds)" : KIND_LABEL[kind],
    );
  }
  return labels.join(" or ");
}

function describeValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
  }
  if (isPlainObject(value)) return "an object";
  return String(value);
}

function valueError(path: string, op: string | undefined, message: string): DbError {
  return new DbError("INVALID_QUERY", [
    { path, message: `Invalid filter value for "${path}"${op ? ` (${op})` : ""}: ${message}` },
  ]);
}

function holdsStrings(vt: TValueType): boolean {
  return vt.kinds.has("string") || vt.integerText === true;
}

function checkRegex(path: string, vt: TValueType, op: string, pattern: unknown): void {
  if (!vt.kinds.has("any") && !holdsStrings(vt)) {
    throw valueError(
      path,
      op,
      `a pattern match needs a string or integer field, "${path}" holds ${expectedOf(vt)}`,
    );
  }
  if (typeof pattern !== "string" && !(pattern instanceof RegExp)) {
    throw valueError(path, op, `expected a regular expression, got ${describeValue(pattern)}`);
  }
}

function checkValue(path: string, vt: TValueType, op: string | undefined, value: unknown): void {
  if (value instanceof RegExp && (op === undefined || op === "$eq" || op === "$ne")) {
    checkRegex(path, vt, op ?? "RegExp", value);
    return;
  }
  if (value instanceof RegExp || (Array.isArray(value) && value.some(isRegExp))) {
    throw valueError(path, op, "a RegExp is no comparison value — use $regex");
  }
  const bad = rejectedValue(vt, value);
  if (bad) {
    throw valueError(path, op, `expected ${expectedOf(vt)}, got ${describeValue(bad.value)}`);
  }
}

function isRegExp(value: unknown): value is RegExp {
  return value instanceof RegExp;
}

/** Operators whose operand is compared with the field's values. */
export const COMPARE_OPS: ReadonlySet<string> = new Set([
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$in",
  "$nin",
]);

/** Makes one accepted comparand (a list element-wise) a value of the field's kind. */
export type TComparandStep = (value: unknown) => unknown;

/** A step over a list too (the operand of `$in` / `$nin`). */
function eachComparand(one: TComparandStep): TComparandStep {
  return (value) => (Array.isArray(value) ? value.map(one) : one(value));
}

/** A `Date` as its epoch milliseconds. */
const dateComparand = eachComparand((value) => (value instanceof Date ? value.getTime() : value));

/** A numeric string or bigint as its number, a `Date` as its epoch milliseconds. */
export const numericComparand = eachComparand((value) => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "bigint") return Number(value);
  return typeof value === "string" && NUMERIC_RE.test(value) ? Number(value) : value;
});

/** A number, boolean or bigint as its text. */
export const textComparand = eachComparand((value) => {
  const t = typeof value;
  return t === "number" || t === "boolean" || t === "bigint" ? String(value) : value;
});

/** `0` / `1` as `false` / `true`. */
export const booleanComparand = eachComparand((value) =>
  value === 0 ? false : value === 1 ? true : value,
);

const longComparand = eachComparand(writeLong);

/**
 * The step that turns a comparand `fd` accepts into a value of its kind:
 * engines compare by type (SQLite, MongoDB, memory) or cast (MySQL
 * `'5abc' = 5`), so `code = 123` on a text column, `active = 1` on a boolean
 * one or `n = "5"` on a number one would match nothing, or a wrong row,
 * depending on the engine. An array field's comparand is one of its elements.
 * A union of kinds keeps the comparand as given, but for a `Date` beside a
 * number member. `undefined` when there is nothing to convert: any other
 * union, an opaque value, and a scalar `decimal` / `long` (its write step
 * does it).
 */
export function comparandOf(meta: TableMetadata, fd: TDbFieldMeta): TComparandStep | undefined {
  const { kinds, array } = valueTypeOf(meta, fd);
  if (fd.type?.metadata.has("db.json")) return undefined;
  const only = (...of: TScalarKind[]) => [...kinds].every((kind) => of.includes(kind));
  if (only("number", "integer")) return numericComparand;
  if (only("string")) return textComparand;
  if (only("boolean")) return booleanComparand;
  if (!kinds.has("any") && (kinds.has("number") || kinds.has("integer"))) return dateComparand;
  // (elements are stored as written: a decimal's text is not comparable by value there)
  return array && only("long") ? longComparand : undefined;
}

/**
 * A filter / `$having` entry (a bare value or an operator map) with `one`
 * applied to each comparand: the bare value, or the operand of an operator
 * comparing with the field's values (`$in` / `$nin` arrays as a whole);
 * any other operator's operand as it is.
 */
export function mapComparands(value: unknown, one: (comparand: unknown) => unknown): unknown {
  if (!isPlainObject(value)) return one(value);
  const out: Record<string, unknown> = {};
  for (const [op, operand] of Object.entries(value)) {
    out[op] = COMPARE_OPS.has(op) ? one(operand) : operand;
  }
  return out;
}

/** The largest `$size` — MongoDB takes the length as a 32-bit integer. */
const MAX_SIZE = 2_147_483_647;

/** `$size`: an array field's length, an integer from 0 to {@link MAX_SIZE}. */
function checkSize(path: string, vt: TValueType, operand: unknown): void {
  if (!vt.array) {
    throw valueError(
      path,
      "$size",
      "needs an array field (not a db.geoPoint, not inside an array)",
    );
  }
  if (
    typeof operand !== "number" ||
    !Number.isInteger(operand) ||
    operand < 0 ||
    operand > MAX_SIZE
  ) {
    throw valueError(
      path,
      "$size",
      `expected an array length (an integer from 0 to ${MAX_SIZE}), got ${describeValue(operand)}`,
    );
  }
}

/**
 * Whether `op` compares with a list: its operand is one — or, for `$in` /
 * `$nin` (whose operand IS the list of comparands), holds one.
 */
function comparesList(op: string, operand: unknown): boolean {
  if (!Array.isArray(operand)) return false;
  if (op === "$in" || op === "$nin") return operand.some(Array.isArray);
  return op === "$regex" || COMPARE_OPS.has(op);
}

/** The refusal of a list comparand — {@link checkEntryShape}'s for a bare list too. */
const LIST_COMPARAND = "a list is no filter value — use $in to match one of several";

/**
 * Checks one filter entry's value (a bare value or an operator map) against
 * `vt`. The array rules (`$size`, element comparands) hold even when the
 * element kinds are opaque.
 */
function checkEntry(path: string, vt: TValueType, value: unknown): void {
  if (!isPlainObject(value)) {
    checkValue(path, vt, undefined, value);
    return;
  }
  for (const [op, operand] of Object.entries(value)) {
    if (op === "$size") {
      checkSize(path, vt, operand);
    } else if ((vt.array || !vt.kinds.has("any")) && comparesList(op, operand)) {
      // one rule: only a value compared whole (`db.geoPoint`, tuple, opaque)
      // takes a list; an array field compares its elements
      throw valueError(
        path,
        op,
        vt.array
          ? "compare an element, not the whole array (an empty array is $size: 0)"
          : LIST_COMPARAND,
      );
    } else if (op === "$regex") {
      checkRegex(path, vt, op, operand);
    } else if (COMPARE_OPS.has(op)) {
      checkValue(path, vt, op, operand);
    }
  }
}

/** The pattern matches of one filter entry's value against `vt` — {@link checkEntry} without its value rules. */
function checkPatterns(path: string, vt: TValueType, value: unknown): void {
  if (value instanceof RegExp) checkRegex(path, vt, "RegExp", value);
  if (!isPlainObject(value)) return;
  for (const [op, operand] of Object.entries(value)) {
    if (op === "$regex" || operand instanceof RegExp) checkRegex(path, vt, op, operand);
  }
}

/**
 * The field operators of a filter — a closed set: uniqu's `ComparisonOp`s and
 * `$geoWithin` (`$some` / `$none` are a navigation field's, checked by the
 * related table). Keyed by the type, so an operator uniqu adds fails to
 * compile here.
 */
const FIELD_OP_KEYS: Record<ComparisonOp | "$geoWithin", true> = {
  $eq: true,
  $ne: true,
  $gt: true,
  $gte: true,
  $lt: true,
  $lte: true,
  $in: true,
  $nin: true,
  $regex: true,
  $exists: true,
  $size: true,
  $geoWithin: true,
};
const FIELD_OPS: ReadonlySet<string> = new Set(Object.keys(FIELD_OP_KEYS));

/**
 * The shape rules of one entry, whatever its field: a list is no bare value
 * (it reads as an operator map), an operator map holds operators only (a
 * plain key would read as one), and every operator is a known one.
 */
function checkEntryShape(path: string, value: unknown): void {
  if (Array.isArray(value)) throw valueError(path, undefined, LIST_COMPARAND);
  if (!isPlainObject(value)) return;
  if (INTEGER_REGEX_OP in value) {
    throw valueError(path, INTEGER_REGEX_OP, "is internal — use $regex");
  }
  for (const op in value) {
    if (!op.startsWith("$")) {
      throw valueError(
        path,
        undefined,
        `"${op}" is no operator — filter inside an object by its dot path ("${path}.${op}")`,
      );
    }
    if (!FIELD_OPS.has(op)) {
      throw new DbError("INVALID_QUERY", [
        {
          path,
          message: `Unknown filter operator "${op}" on "${path}" — the field operators are a closed set: ${[...FIELD_OPS].join(", ")}`,
        },
      ]);
    }
    if ((op === "$in" || op === "$nin") && !Array.isArray(value[op])) {
      throw valueError(path, op, "expected a list of values");
    }
  }
}

/**
 * Walks `filter` (through `$and` / `$or` / `$not`; relational predicates are
 * the related table's): checks the shape of every field entry, and with
 * `check` the value of every entry whose key `typeOf` knows.
 */
function walkFilterValues(
  filter: unknown,
  typeOf: (key: string) => TValueType | undefined,
  check = checkEntry,
): void {
  if (!isPlainObject(filter)) return;
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$and" || key === "$or") {
      if (!Array.isArray(value) || !value.every(isPlainObject)) {
        throw invalidQuery(key, `${key} expects a list of filter objects`);
      }
      for (const child of value) walkFilterValues(child, typeOf, check);
      continue;
    }
    if (key === "$not") {
      if (value === undefined) continue;
      if (!isPlainObject(value)) throw invalidQuery("$not", "$not expects a filter object");
      walkFilterValues(value, typeOf, check);
      continue;
    }
    if (key.startsWith("$") || hasRelationOp(value)) continue;
    checkEntryShape(key, value);
    const vt = typeOf(key);
    if (vt) check(key, vt, value);
  }
}

/**
 * Rejects (`INVALID_QUERY`, `path` = the key) an entry of a condition over
 * result columns (the outer level of a two-level aggregate) whose shape no
 * adapter reads ({@link checkEntryShape}), and a pattern match on a column
 * that holds neither text nor integers of a field. `columnOf` names what a
 * column holds; one of no field and no kind is a calendar bucket's label.
 */
export function guardColumnCondition(
  meta: TableMetadata,
  filter: unknown,
  columnOf: (name: string) => TColumnSource | undefined,
): void {
  const typeOf = (key: string) => {
    const column = columnOf(key);
    if (!column) return undefined;
    if (column.fd) return valueTypeOf(meta, column.fd);
    return column.holds ? KIND_VALUES[column.holds] : STRING;
  };
  walkFilterValues(filter, typeOf, checkPatterns);
}

/**
 * Rejects (`INVALID_QUERY`, `path` = the field) a filter value that cannot
 * denote its field's declared type — see the module notes for the accepted
 * forms. Unknown paths are skipped (the path guard owns them).
 */
export function guardFilterValues(meta: TableMetadata, filter: FilterExpr | undefined): void {
  if (!filter) return;
  walkFilterValues(filter, (key) => {
    const fd = meta.descriptorByPath.get(key);
    return fd ? valueTypeOf(meta, fd) : undefined;
  });
}

/**
 * `$having` values: an aggregate alias takes what it holds — a count is an
 * integer; a `min` / `max` / `first` / `last` its source field's type; a
 * `sum` / `avg` / expression by {@link aliasKind} (a number, or — over a
 * decimal or long — that kind: `sum` of a long any integer, as the sum may
 * pass the int64 range, `avg` of one a decimal); a calendar-bucket alias a string label; any other
 * key a `$groupBy` field's own type. A numeric string is accepted for a
 * number alias and reaches the adapter as a number; an exact-kind alias's
 * comparand reaches it as the kind's text (`exactComparand`).
 */
export function guardHavingValues(
  meta: TableMetadata,
  controls: { $select?: unknown; $having?: unknown } | undefined,
): void {
  if (!controls?.$having) return;
  const aliases = new Map<string, TValueType>();
  const fdOf = (field: string) => meta.descriptorByPath.get(field);
  if (Array.isArray(controls.$select)) {
    for (const item of controls.$select) {
      if (isAggregateOfExpr(item) || isSelectArithExpr(item)) {
        aliases.set(item.$as, NUMBER);
      } else if (isAggregateExpr(item)) {
        const alias = resolveAlias(item);
        if (item.$fn === "count" || item.$fn === "countDistinct") {
          aliases.set(alias, INTEGER);
          continue;
        }
        const fd = typeof item.$field === "string" ? fdOf(item.$field) : undefined;
        const pick = item.$fn !== "sum" && item.$fn !== "avg";
        const kind = aliasKind(item, (field) => fieldKind(fdOf(field)));
        aliases.set(
          alias,
          pick && fd
            ? valueTypeOf(meta, fd)
            : kind === "long"
              ? LONG_SUM
              : kind
                ? KIND_VALUES[kind]
                : NUMBER,
        );
      } else if (isBucketExpr(item)) {
        aliases.set(resolveAlias(item), STRING);
      }
    }
  }
  walkFilterValues(controls.$having, (key) => {
    const alias = aliases.get(key);
    if (alias) return alias;
    const fd = meta.descriptorByPath.get(key);
    return fd ? valueTypeOf(meta, fd) : undefined;
  });
}

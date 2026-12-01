import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import type { FilterExpr } from "@uniqu/core";
import { isAggregateExpr, isAggregateOfExpr, isBucketExpr, isSelectArithExpr } from "@uniqu/core";

import { DbError } from "../db-error";
import { resolveAlias } from "../agg";
import type { TableMetadata } from "../table/table-metadata";
import type { TDbFieldMeta } from "../types";
import { isPlainObject } from "../shared/object";
import { hasRelationOp } from "./relation-filter";
import { aliasKind, fieldKind, type TAliasKind } from "./aggregate-fns";
import { canonicalLong } from "../shared/exact";
import { jsonValueAncestor } from "./buckets";
import { INTEGER_REGEX_OP } from "../shared/search-term";
import { searchMemberKind } from "../shared/search-fields";

/**
 * Filter VALUE guard (since 0.1.147): every comparison operand must be able
 * to denote the field's declared scalar type, so a mistyped value is one
 * `INVALID_QUERY` on every adapter instead of an engine error (PostgreSQL
 * `invalid input syntax`), a silent cast (MySQL `'x'` → `0`, wrong rows) or
 * an empty result (SQLite / MongoDB / memory).
 *
 * Accepted per scalar kind (`null` / `undefined` always pass; so do class
 * instances such as `Date` or `ObjectId`, which only programmatic callers
 * send and which adapters handle natively):
 *
 * - `number` and `decimal` — a number, a bigint, or a numeric string
 *   (`'5'`, `'-1.5e3'`, `'12.50'`) — for a `number`, one a JS number holds
 *   (`'1e400'` is refused, since 0.1.209);
 * - `long` — a safe-integer number, a bigint, or integer text (blanks, a `+`
 *   and leading zeros tolerated) within the signed 64-bit range (since
 *   0.1.209; the core canonicalizes it — `canonicalLong`);
 * - an integer (`number.int` and its sizes, `number.timestamp`, a number
 *   with `@expect.int`, `@db.default.increment` or `@db.default.now`) — an
 *   integral number, a bigint, or an integer string (`'5'`, a finite JS
 *   number): integer columns cannot parse `5.5` (PostgreSQL `invalid input
 *   syntax for type bigint`);
 * - `boolean` — `true` / `false`, or `0` / `1`;
 * - `string` (every `string.*`, string literals) — a string, number, boolean
 *   or bigint: the URL grammar reads an unquoted `?code=123` as a number.
 *
 * A union accepts what any member accepts; an array field checks its
 * element type (containment) and each element of an array operand. JSON
 * (`@db.json`), object, tuple (`db.geoPoint`) and other non-scalar types are
 * opaque — never checked. `$regex` (and a bare `RegExp`) needs a field that
 * holds strings — or an integer search member (`number.int` and its sizes,
 * `@expect.int`, `@db.default.increment`), which matches the number's decimal
 * text — and a string / `RegExp` pattern. `$exists` / `$geoWithin`
 * are checked by `guardFilter`; relational predicates by the related table.
 */

/** A scalar kind a field's values belong to; `any` = opaque, never checked. */
type TScalarKind = "string" | "number" | "integer" | "decimal" | "long" | "boolean" | "any";

/** The accepted value kinds of a field (union of its members / array element). */
interface TValueType {
  kinds: ReadonlySet<TScalarKind>;
  /** A `number.timestamp` member — the message names epoch milliseconds. */
  timestamp: boolean;
  /** An integer search member — `$regex` matches its decimal text (since 0.1.150). */
  integerText?: boolean;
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
  typeCache.set(fd, vt);
  return vt;
}

/** Whether `$regex` on `fd` matches the decimal text of an integer (since 0.1.150). */
export function isIntegerTextField(meta: TableMetadata, fd: TDbFieldMeta): boolean {
  return valueTypeOf(meta, fd).integerText === true;
}

/**
 * Whether a filter on `fd` accepts `value` as a comparison operand — the
 * guard above (a key part takes the same values, since 0.1.194).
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
 * one (`numericComparand`), so `"1e400"` (Infinity) is refused (since
 * 0.1.209); a `decimal`'s text is never read as a JS number.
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
  // Class instances (`Date`, `ObjectId`, …) are the adapters' own currency.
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
  return vt.kinds.has("string") || vt.kinds.has("any") || vt.integerText === true;
}

function checkRegex(path: string, vt: TValueType, op: string, pattern: unknown): void {
  if (!holdsStrings(vt)) {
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
  if (value instanceof RegExp) {
    checkRegex(path, vt, op ?? "RegExp", value);
    return;
  }
  const bad = rejectedValue(vt, value);
  if (bad) {
    throw valueError(path, op, `expected ${expectedOf(vt)}, got ${describeValue(bad.value)}`);
  }
}

/** Operators whose operand is compared with the field's values. */
const COMPARE_OPS: ReadonlySet<string> = new Set([
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$in",
  "$nin",
]);

/** A numeric string as its number (an array element-wise); any other value as it is. */
export function numericComparand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(numericComparand);
  return typeof value === "string" && NUMERIC_RE.test(value) ? Number(value) : value;
}

/**
 * A `$having` entry of an alias whose values are numbers (a bare value or an
 * operator map) with every numeric-string comparand — `$in` / `$nin`
 * elements included — as a number (since 0.1.207): engines compare a
 * computed number with a string by type, not by value (SQLite, MongoDB), so
 * `{ total: { $gt: "5" } }` matched nothing there.
 */
export function numericComparands(value: unknown): unknown {
  return mapComparands(value, numericComparand);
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

/** Checks one filter entry's value (a bare value or an operator map) against `vt`. */
function checkEntry(path: string, vt: TValueType, value: unknown): void {
  if (vt.kinds.has("any")) return;
  if (!isPlainObject(value)) {
    checkValue(path, vt, undefined, value);
    return;
  }
  for (const [op, operand] of Object.entries(value)) {
    if (op === "$regex") {
      checkRegex(path, vt, op, operand);
    } else if (COMPARE_OPS.has(op)) {
      checkValue(path, vt, op, operand);
    }
  }
}

/**
 * Walks `filter` (through `$and` / `$or` / `$not`; relational predicates are
 * the related table's) and checks every entry whose key `typeOf` knows.
 */
function walkFilterValues(filter: unknown, typeOf: (key: string) => TValueType | undefined): void {
  if (!isPlainObject(filter)) return;
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$and" || key === "$or") {
      if (Array.isArray(value)) {
        for (const child of value) walkFilterValues(child, typeOf);
      }
      continue;
    }
    if (key === "$not") {
      walkFilterValues(value, typeOf);
      continue;
    }
    if (key.startsWith("$") || hasRelationOp(value)) continue;
    if (isPlainObject(value) && INTEGER_REGEX_OP in value) {
      throw valueError(key, INTEGER_REGEX_OP, "is internal — use $regex");
    }
    const vt = typeOf(key);
    if (vt) checkEntry(key, vt, value);
  }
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
 * pass the int64 range, `avg` of one a decimal; since 0.1.209); a calendar-bucket alias a string label; any other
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

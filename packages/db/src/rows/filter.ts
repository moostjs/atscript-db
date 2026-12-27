import { walkFilter } from "@uniqu/core";
import type { FilterExpr, FilterVisitor, RelationOp } from "@uniqu/core";

import type { BaseDbAdapter } from "../base-adapter";
import { DbError } from "../db-error";
import {
  containsRelationFilter,
  forEachResolvedRelation,
  isResolvedRelationFilter,
  type ResolvedRelationFilter,
} from "../query/relation-filter";
import { compareExact, exactKey } from "../shared/exact";
import { getPath } from "../shared/object";
import { INTEGER_REGEX_OP } from "../shared/search-term";

/**
 * In-memory row predicate: given a document, decide whether it matches a
 * filter. This is the single unit of currency the whole engine composes —
 * leaves, logical nodes and the top-level filter all reduce to one of these.
 */
type Predicate = (row: Record<string, unknown>) => boolean;

/**
 * Dot-path getter — the core's `getPath`: walks plain objects, returning the
 * value at the end of the path or `undefined` if any intermediate segment is
 * missing or is not a plain object.
 *
 * LIMITATION (v1, accepted): this does NOT descend into arrays. If a segment
 * resolves to an array, traversal stops and `undefined` is returned — there is
 * no positional/`$elemMatch`-style indexing. Array-of-object matching is a
 * later concern; the SQL/Mongo adapters flatten differently and we do not want
 * to fake a semantic the store can't back yet.
 */
export { getPath };

/**
 * {@link getPath} compiled for one path: split once, and a single segment is
 * a direct property read — for callers that read the same path off many rows.
 */
export function pathReader(path: string): (row: Record<string, unknown>) => unknown {
  if (!path.includes(".")) {
    return (row) => row[path];
  }
  const segments = path.split(".");
  return (row) => {
    let current: unknown = row;
    for (const seg of segments) {
      if (current === null || typeof current !== "object" || Array.isArray(current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[seg];
    }
    return current;
  };
}

/**
 * Deep-equality for leaf values, used by `$eq`/`$ne`/`$in`/`$nin`.
 *
 * - `Date`s compare by their instant (`getTime()`), not identity.
 * - Everything else uses strict `===`. In particular `null === null` is `true`,
 *   while `undefined` (how {@link getPath} reports a missing field) is never
 *   equal to `null` here.
 *
 * NOTE: this stays STRICT on purpose — it backs `$in`/`$nin` and unique-index
 * tuple equality. The Mongo-like `$eq: null` ⇒ "null OR missing" match is a
 * separate, loose-`==` null branch handled in {@link eqTest} BEFORE it reaches
 * `valuesEqual`, so this function never has to conflate `undefined` with `null`.
 *
 * - An object or array (a tuple, a geo point, a `@db.json` value) compares by
 *   its content, whatever the order of an object's keys.
 */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => valuesEqual(item, b[i]));
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && valuesEqual(a[key as never], b[key as never]))
  );
}

/**
 * Mirror of `mongo-view-expr.ts`'s `parseRegexString`: normalize a `$regex` value
 * (or a bare `RegExp`) into a `{ pattern, flags }` pair. Accepts a `RegExp`
 * instance, a `/pattern/flags` string literal, or a plain string (treated as
 * the literal pattern with no flags).
 */
function parseRegexString(value: unknown): { pattern: string; flags: string } {
  if (value instanceof RegExp) {
    return { pattern: value.source, flags: value.flags };
  }
  const str = String(value);
  const match = str.match(/^\/(.+)\/([gimsuy]*)$/);
  if (match) {
    return { pattern: match[1]!, flags: match[2]! };
  }
  return { pattern: str, flags: "" };
}

/**
 * The `RegExp` of a filter's pattern on `field`. `g` / `y` are dropped: they
 * keep a position between rows.
 * @throws `INVALID_QUERY` for a pattern that does not compile, or may take
 *   exponential time ({@link repeatsNestedChoice}) — the match runs in this
 *   process, and a request can carry the pattern.
 */
function compileRegex(field: string, value: unknown): RegExp {
  const { pattern, flags } = parseRegexString(value);
  let problem = `it repeats, more than ${MAX_CHOICE_REPEATS} times, a group that itself holds a repeat or an alternation`;
  if (!repeatsNestedChoice(pattern)) {
    try {
      return new RegExp(pattern, flags.replace(/[gy]/g, ""));
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  throw new DbError("INVALID_QUERY", [
    { path: field, message: `Invalid pattern for "${field}" ($regex): ${problem}` },
  ]);
}

/** A quantifier at `lastIndex`: `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}` (lazy or not). */
const QUANTIFIER_RE = /(?:[*+?]|\{(\d+)(,(\d*))?\})\??/y;

/** The most times a pattern may repeat a group that itself holds a choice. */
const MAX_CHOICE_REPEATS = 5;

/**
 * Whether `pattern` repeats, more than {@link MAX_CHOICE_REPEATS} times, a
 * group that itself holds a repeat or an alternation (`(a+)+`, `(.|.)*`,
 * `(a+){25}`): a backtracking engine may try every way to split the text
 * between the two. A fixed count (`(\d{3}-)+`) is no choice; the repeats of
 * nested groups multiply (`((a+){5}){5}` is 25).
 */
function repeatsNestedChoice(pattern: string): boolean {
  // Per open group (the pattern itself first): 0 = no choice inside, else how
  // many times the most repeated one runs.
  const open = [0];
  /** The same of the atom just read, when it is a group. */
  let last = 0;
  const hold = (repeats: number) => {
    open[open.length - 1] = Math.max(open.at(-1)!, repeats);
  };
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    QUANTIFIER_RE.lastIndex = i;
    const [text, count, range, max] = QUANTIFIER_RE.exec(pattern) ?? [];
    if (text !== undefined) {
      const times =
        count === undefined ? (c === "?" ? 1 : Infinity) : Number(range ? max || Infinity : count);
      const repeats = last && last * times;
      if (repeats > MAX_CHOICE_REPEATS) return true;
      hold(Math.max(repeats, count === undefined || range !== undefined ? 1 : 0));
      i += text.length;
      continue;
    }
    last = 0;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[") {
      i++;
      while (i < pattern.length && pattern[i] !== "]") i += pattern[i] === "\\" ? 2 : 1;
    } else if (c === "(") {
      open.push(0);
      if (pattern[i + 1] === "?") i++;
    } else if (c === ")" && open.length > 1) {
      last = open.pop()!;
      hold(last);
    } else if (c === "|") {
      hold(1);
    }
    i++;
  }
  return false;
}

/**
 * Coerce an arbitrary leaf to a string for regex testing. The `unknown`
 * parameter is load-bearing: it keeps the `String()` coercion behind a typed
 * boundary so `no-base-to-string` does not fire at the call sites (where the
 * value narrows to a non-primitive `{}` and would otherwise trip the rule). Do
 * NOT inline `String(...)` at the call sites — that reintroduces the lint error.
 */
function stringifyLeaf(v: unknown): string {
  return String(v);
}

/**
 * `test` over a field's value — for an array, true when SOME element passes
 * (Mongo containment: `{ scores: { $gt: 5 } }` matches `[1, 9]`).
 */
function someValue(fieldValue: unknown, test: (value: unknown) => boolean): boolean {
  return Array.isArray(fieldValue) ? fieldValue.some(test) : test(fieldValue);
}

/** A pattern test of one value: present, and its text matches `regex`. */
function regexTest(regex: RegExp): (value: unknown) => boolean {
  return (v) => v != null && regex.test(stringifyLeaf(v));
}

/**
 * The `$eq` test of a field's value, built once per filter leaf — factored
 * out so `$ne` can be its exact negation.
 */
function eqTest(field: string, value: unknown): (fieldValue: unknown) => boolean {
  // Mongo-like null model: `{field: null}` / `{field: {$eq: null}}` matches a
  // row whose field is `null` OR absent/undefined (missing). Loose `==` catches
  // both null and undefined in one test. This is handled BEFORE the strict
  // `valuesEqual`/Date/RegExp paths below so a missing field still matches
  // `$eq: null`. Consequently `$ne: null` (the strict negation of this) matches
  // ONLY rows whose field holds a concrete, present, non-null value.
  if (value === null) {
    return (fieldValue) => matchesScalar(fieldValue, null);
  }
  // A bare `RegExp` value is treated as a match test (matches Mongo, where a
  // bare RegExp field value becomes a regex match rather than a literal eq).
  if (value instanceof RegExp) {
    const test = regexTest(compileRegex(field, value));
    return (fieldValue) => someValue(fieldValue, test);
  }
  return (fieldValue) => matchesScalar(fieldValue, value);
}

/**
 * Mongo containment: a scalar compared with an array field matches when ANY element
 * equals it (`{ labels: "bug" }` matches `["bug", "ui"]`). Non-array fields compare as before.
 * `null` also matches a missing field (`undefined`) and an array holding a `null` element,
 * as `{ labels: null }` / `$in: [null]` do in Mongo.
 */
function matchesScalar(fieldValue: unknown, value: unknown): boolean {
  if (value === null) {
    return fieldValue == null || (Array.isArray(fieldValue) && fieldValue.includes(null));
  }
  if (Array.isArray(fieldValue) && !Array.isArray(value)) {
    return fieldValue.some((el) => valuesEqual(el, value));
  }
  return valuesEqual(fieldValue, value);
}

/**
 * `$in` membership compiled once per filter leaf, factored out so `$nin` can be
 * its exact negation: true iff the field value {@link matchesScalar matches}
 * SOME element. Primitive elements (and `Date`s, by instant) are looked up in a
 * `Set` instead of scanned per row — `NaN` is left out of it (it equals
 * nothing, while a `Set` would find it), `-0`/`0` collapse as under `===`.
 * Any other element (an object / array, by content) keeps the scan.
 */
function compileIn(value: unknown): (fieldValue: unknown) => boolean {
  if (!Array.isArray(value)) {
    return () => false;
  }
  const primitives = new Set<unknown>();
  const instants = new Set<number>();
  const rest: unknown[] = [];
  let hasNull = false;
  for (const element of value as unknown[]) {
    if (element === null) {
      hasNull = true;
    } else if (element instanceof Date) {
      const time = element.getTime();
      if (!Number.isNaN(time)) instants.add(time);
    } else if (typeof element === "object") {
      rest.push(element);
    } else if (!(typeof element === "number" && Number.isNaN(element))) {
      primitives.add(element);
    }
  }
  const one = (v: unknown): boolean =>
    v instanceof Date
      ? instants.has(v.getTime())
      : (v === null || typeof v !== "object") && primitives.has(v);
  return (fieldValue) => {
    if (Array.isArray(fieldValue)) {
      if (hasNull && fieldValue.includes(null)) return true;
      for (const el of fieldValue) {
        if (one(el)) return true;
      }
      return rest.some((el) => matchesScalar(fieldValue, el));
    }
    if (fieldValue === null) {
      return hasNull;
    }
    if (fieldValue === undefined) {
      return hasNull || primitives.has(undefined);
    }
    return one(fieldValue) || rest.some((el) => valuesEqual(fieldValue, el));
  };
}

/**
 * Coerce a leaf to something the JS relational operators can order. `Date`s
 * become their epoch millis; everything else is passed through. Typed as
 * `number` purely so `<`/`>` type-check — at runtime JS still orders strings
 * lexicographically and numbers numerically (see {@link evalRelational}).
 */
function toOrdinal(v: unknown): number {
  return (v instanceof Date ? v.getTime() : v) as number;
}

/**
 * `$gt`/`$gte`/`$lt`/`$lte` over one value (the visitor applies it to each
 * element of an array field). A missing or `null` value never matches an
 * ordering comparison, and neither does a `null` operand — the visitor
 * compiles that to "no match" before reaching here (SQL's UNKNOWN, MongoDB's
 * type bracketing — JS would read it as `0`). `Date` operands are
 * normalized to epoch millis; all other comparisons use plain JS ordering
 * (numbers numerically, strings lexicographically) — NO collation or locale
 * awareness. This intentionally differs from SQL engines' collated ordering.
 */
function evalRelational(fieldValue: unknown, op: string, value: unknown): boolean {
  if (fieldValue === undefined || fieldValue === null) {
    return false;
  }
  const a = toOrdinal(fieldValue);
  const b = toOrdinal(value);
  switch (op) {
    case "$gt":
      return a > b;
    case "$gte":
      return a >= b;
    case "$lt":
      return a < b;
    case "$lte":
      return a <= b;
    default:
      return false;
  }
}

// ── Exact kinds (decimal / long) ─────────────────────────────

/**
 * The value identity of an exact-kind leaf (`exactKey`: `"1.0"`, `"1.00"`
 * and `1` are one value) — the leaf as it is when it is no number.
 */
export function exactIdentity(value: unknown): unknown {
  return value === null || value === undefined ? value : (exactKey(value) ?? value);
}

/**
 * {@link pathReader} of `field` — reading its value identity
 * ({@link exactIdentity}) when `exact` lists it (an exact-kind column).
 */
export function exactPathReader(
  field: string,
  exact: ReadonlySet<string> | undefined,
): (row: Record<string, unknown>) => unknown {
  const read = pathReader(field);
  return exact?.has(field) ? (row) => exactIdentity(read(row)) : read;
}

/**
 * The comparison of a leaf on a path holding an exact kind: equality, `$in`
 * and ranges by value ({@link exactIdentity}, `compareExact`); `null`, a
 * `RegExp`, `$exists` and a value that is no number keep the plain rules.
 */
function exactComparison(
  read: (row: Record<string, unknown>) => unknown,
  op: string,
  value: unknown,
): Predicate | undefined {
  switch (op) {
    case "$eq":
    case "$ne": {
      if (value === null || value instanceof RegExp) return undefined;
      const key = exactIdentity(value);
      const eq = (row: Record<string, unknown>) => exactIdentity(read(row)) === key;
      return op === "$eq" ? eq : (row) => !eq(row);
    }
    case "$in":
    case "$nin": {
      if (!Array.isArray(value)) return undefined;
      const isIn = compileIn(value.map(exactIdentity));
      return op === "$in"
        ? (row) => isIn(exactIdentity(read(row)))
        : (row) => !isIn(exactIdentity(read(row)));
    }
    case "$gt":
    case "$gte":
    case "$lt":
    case "$lte": {
      if (value == null) return () => false;
      const bound = exactIdentity(value);
      return (row) => {
        const fieldValue = read(row);
        if (fieldValue === undefined || fieldValue === null) return false;
        const c = compareExact(fieldValue, bound);
        if (Number.isNaN(c)) return evalRelational(fieldValue, op, value);
        return op === "$gt" ? c > 0 : op === "$gte" ? c >= 0 : op === "$lt" ? c < 0 : c <= 0;
      };
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Visitor that assembles an in-memory {@link Predicate} from a `FilterExpr`.
 *
 * The STRUCTURE (which logical/comparison nodes exist and how they nest) is
 * dictated by the shared {@link walkFilter} walker — the same one the SQL and
 * Mongo adapters use — so structural parity is guaranteed by construction. Only
 * the leaf/composition SEMANTICS below are this adapter's own, JS-native
 * contract.
 */
function memoryVisitor(exactPaths: ReadonlySet<string> | undefined): FilterVisitor<Predicate> {
  return {
    ...baseVisitor,
    comparison(field, op, value): Predicate {
      if (exactPaths?.has(field)) {
        const exact = exactComparison(pathReader(field), op as string, value);
        if (exact) return exact;
      }
      return baseVisitor.comparison(field, op, value);
    },
  };
}

const baseVisitor: FilterVisitor<Predicate> = {
  // A row matches iff EVERY child matches. Empty `$and` → always true
  // (vacuous truth; also how `walkFilter` normalizes an empty node).
  and(children: Predicate[]): Predicate {
    return (row) => children.every((child) => child(row));
  },

  // A row matches iff SOME child matches. Empty `$or` → matches NOTHING
  // (mirrors mongo-filter's `_impossible`: an empty disjunction is false).
  or(children: Predicate[]): Predicate {
    return (row) => children.some((child) => child(row));
  },

  // Logical negation of the (single) child predicate. Equivalent to Mongo's
  // `$nor: [child]` for the single-child case `walkFilter` produces.
  not(child: Predicate): Predicate {
    return (row) => !child(row);
  },

  comparison(field, op, value): Predicate {
    // The dot-path is split once per filter leaf, not once per row.
    const read = pathReader(field);
    if ((op as string) === INTEGER_REGEX_OP) {
      // Regex over the DECIMAL TEXT of an integer field (the core rewrites `$regex`
      // on integer fields into this). Only integral numbers / bigints have such a
      // text — a missing, null or non-numeric value never matches.
      const regex = compileRegex(field, value);
      return (row) => {
        const fieldValue = read(row);
        const integral =
          typeof fieldValue === "bigint" ||
          (typeof fieldValue === "number" && Number.isInteger(fieldValue));
        return integral && regex.test(String(fieldValue));
      };
    }
    switch (op) {
      // Equality. Mongo-like null model: `$eq: null` matches a field that is
      // `null` OR absent/undefined (missing). For a concrete (non-null) value a
      // missing field reads as `undefined` and never matches.
      case "$eq": {
        const eq = eqTest(field, value);
        return (row) => eq(read(row));
      }

      // Strict negation of `$eq`. For a concrete value, a MISSING field is "not
      // equal" so `$ne` matches it (→ true). For `$ne: null` the null model
      // flips this: since `$eq: null` matches null AND missing, `$ne: null`
      // matches ONLY a field with a concrete, present, non-null value.
      case "$ne": {
        const eq = eqTest(field, value);
        return (row) => !eq(read(row));
      }

      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        // A `null` operand never matches (see {@link evalRelational}); an
        // array field matches when an element does.
        if (value == null) return () => false;
        const test = (v: unknown) => evalRelational(v, op, value);
        return (row) => someValue(read(row), test);
      }

      // Membership: true iff the field equals some array element.
      case "$in": {
        const isIn = compileIn(value);
        return (row) => isIn(read(row));
      }

      // Negated membership: true when the field is absent or matches nothing.
      case "$nin": {
        const isIn = compileIn(value);
        return (row) => !isIn(read(row));
      }

      // Regex match. Built once; a missing/`null` field never matches, an
      // array field matches when an element does.
      case "$regex": {
        const test = regexTest(compileRegex(field, value));
        return (row) => someValue(read(row), test);
      }

      // `$exists` = "holds a value" (a stored null counts as absent, as in SQL):
      // `true` ⇔ `$ne: null`, `false` ⇔ `$eq: null`. See docs/api/queries.md.
      case "$exists": {
        const isNull = eqTest(field, null);
        return (row) => value === !isNull(read(row));
      }

      // An array of exactly that length; a missing, `null` or non-array value
      // never matches (as in Mongo — `$size: 0` is no "empty or missing" test).
      case "$size":
        return (row) => {
          const fieldValue = read(row);
          return Array.isArray(fieldValue) && fieldValue.length === value;
        };

      // Any operator outside the ComparisonOp union (e.g. `$geoWithin`) is not
      // representable by an in-memory scan — surface it as an invalid query
      // rather than silently mismatching. `op` is statically `never` here (the
      // union is exhausted above) but carries the real string at runtime.
      default: {
        const unsupportedOp: string = op;
        throw new DbError("INVALID_QUERY", [
          { path: field, message: `Unsupported filter operator: ${unsupportedOp}` },
        ]);
      }
    }
  },

  // A relational predicate reaching the unprepared (static) visitor — the
  // caller skipped `prepareRelationSets`; fail loud instead of mismatching.
  relation(field, op, operand): Predicate {
    return relationPredicate(undefined, field, op, operand);
  },
};

// ── Relational predicates ($some / $none) ───────────────────

/**
 * Per-predicate correlation sets: for every {@link ResolvedRelationFilter} of
 * a filter, the SOURCE correlation tuples (see {@link correlationKey}) that
 * have at least one related row matching the predicate's inner filter.
 * Built asynchronously by {@link prepareRelationSets}; consumed synchronously
 * by {@link buildMemoryPredicate}.
 */
export type RelationSets = ReadonlyMap<ResolvedRelationFilter, ReadonlySet<string>>;

/** Loads the rows of the table an adapter serves (one snapshot per call site's choosing). */
export type MemoryRowLoader = (adapter: BaseDbAdapter) => Promise<Record<string, unknown>[]>;

/** The exact-kind paths of the table an adapter serves (see {@link buildMemoryPredicate}). */
export type MemoryExactPathsOf = (adapter: BaseDbAdapter) => ReadonlySet<string> | undefined;

/**
 * Identity of the key tuple `fields` of `row` (dot-paths read nested), or
 * `undefined` when a component is `null` / missing — a NULL key component
 * never correlates (SQL `=` semantics: `$some` false, `$none` true).
 * Every component is type-tagged (see {@link keyPart}), matching the strict
 * equality the memory filter uses everywhere (`valuesEqual`): `1` ≠ `"1"`,
 * `5n` ≠ `"5n"`, a `Date` ≠ its ISO string; `Date`s compare by instant.
 */
function correlationKey(
  row: Record<string, unknown>,
  fields: readonly string[],
): string | undefined {
  const parts: string[] = [];
  for (const field of fields) {
    const part = keyPart(getPath(row, field));
    if (part === undefined) {
      return undefined;
    }
    parts.push(part);
  }
  return JSON.stringify(parts);
}

/**
 * Type-tagged identity of one key component, or `undefined` when it never
 * equals anything (`null` / missing, `NaN`).
 */
function keyPart(value: unknown): string | undefined {
  switch (typeof value) {
    case "string":
      return `s:${value}`;
    case "number":
      return Number.isNaN(value) ? undefined : `n:${value === 0 ? 0 : value}`;
    case "bigint":
      return `b:${value}`;
    case "boolean":
      return `t:${value}`;
    case "undefined":
      return undefined;
    default:
      if (value === null) return undefined;
      if (value instanceof Date) {
        const time = value.getTime();
        return Number.isNaN(time) ? undefined : `d:${time}`;
      }
      return `o:${JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v))}`;
  }
}

/** Source-side correlation columns of a resolved predicate (physical names). */
function sourceColumns(node: ResolvedRelationFilter): string[] {
  if (node.kind === "store") throw noJoinKeys(node);
  return node.junction
    ? node.junction.toSource.map((p) => p.source)
    : node.pairs.map((p) => p.source);
}

/** A `@db.rel.store` predicate — never built for this adapter (refused at table build). */
function noJoinKeys(node: ResolvedRelationFilter): Error {
  return new Error(
    `Relational predicate on "${node.nav}": a @db.rel.store relation has no join keys`,
  );
}

/**
 * The visitor's `relation` callback: a row satisfies `$some` when its source
 * correlation tuple is in the predicate's prepared set, `$none` otherwise.
 */
function relationPredicate(
  sets: RelationSets | undefined,
  field: string,
  op: RelationOp,
  operand: FilterExpr,
): Predicate {
  const node = operand as unknown;
  const set = isResolvedRelationFilter(node) ? sets?.get(node) : undefined;
  if (!set) {
    throw new DbError("REL_FILTER_NOT_SUPPORTED", [
      {
        path: field,
        message: `Relational predicate "${op}" on "${field}" was not prepared — call prepareRelationSets() before buildMemoryPredicate()`,
      },
    ]);
  }
  const columns = sourceColumns(node as ResolvedRelationFilter);
  const some = op === "$some";
  return (row) => {
    const key = correlationKey(row, columns);
    return (key !== undefined && set.has(key)) === some;
  };
}

/**
 * Resolves every relational predicate of a TRANSLATED filter (nested ones
 * included) into a correlation set, loading each related table through
 * `load`:
 *
 * - `to` / `from`: the related rows matching the inner filter contribute their
 *   `pairs[].target` tuples — equal to the source tuple (`pairs[].source`) of
 *   every row that has such a related row.
 * - `via`: the matching related rows' `junction.toTarget[].target` tuples
 *   select junction rows (also filtered by the junction part of
 *   `@db.rel.filter`), which contribute their `junction.toSource[].junction`
 *   tuples.
 *
 * Nested predicates are prepared against the related table's rows first
 * (their source is this predicate's target). Returns `undefined` when the
 * filter holds no predicate — callers then stay on the plain synchronous path.
 */
export async function prepareRelationSets(
  filter: FilterExpr | undefined,
  load: MemoryRowLoader,
  exactPathsOf?: MemoryExactPathsOf,
): Promise<RelationSets | undefined> {
  if (!containsRelationFilter(filter)) {
    return undefined;
  }
  const sets = new Map<ResolvedRelationFilter, Set<string>>();
  await prepareLevel(filter, { load, exactPathsOf, sets });
  return sets;
}

/** What preparing one operation's relational predicates shares. */
interface TPrepareContext {
  load: MemoryRowLoader;
  exactPathsOf?: MemoryExactPathsOf;
  sets: Map<ResolvedRelationFilter, Set<string>>;
}

/** Prepares the predicates at one level of `filter` (and, recursively, their operands). */
async function prepareLevel(filter: unknown, ctx: TPrepareContext): Promise<void> {
  const nodes: ResolvedRelationFilter[] = [];
  forEachResolvedRelation(filter, (node) => nodes.push(node), false);
  for (const node of nodes) {
    if (!ctx.sets.has(node)) {
      ctx.sets.set(node, await correlationSet(node, ctx));
    }
  }
}

/** Matching rows of `adapter`'s table for `filter` (its own predicates prepared first). */
async function matchingRows(
  adapter: BaseDbAdapter,
  filter: FilterExpr | undefined,
  ctx: TPrepareContext,
): Promise<Record<string, unknown>[]> {
  const rows = await ctx.load(adapter);
  if (!filter || Object.keys(filter).length === 0) {
    return rows;
  }
  await prepareLevel(filter, ctx);
  return rows.filter(buildMemoryPredicate(filter, ctx.sets, ctx.exactPathsOf?.(adapter)));
}

/** The source correlation tuples that have a related row matching `node`. */
async function correlationSet(
  node: ResolvedRelationFilter,
  ctx: TPrepareContext,
): Promise<Set<string>> {
  const targets = await matchingRows(node.target.adapter, node.filter, ctx);
  const result = new Set<string>();
  if (node.kind === "store") throw noJoinKeys(node);
  if (!node.junction) {
    const columns = node.pairs.map((p) => p.target);
    for (const row of targets) {
      const key = correlationKey(row, columns);
      if (key !== undefined) result.add(key);
    }
    return result;
  }
  const { junction } = node;
  const targetKeys = new Set<string>();
  const targetColumns = junction.toTarget.map((p) => p.target);
  for (const row of targets) {
    const key = correlationKey(row, targetColumns);
    if (key !== undefined) targetKeys.add(key);
  }
  if (targetKeys.size === 0) {
    return result;
  }
  const toTarget = junction.toTarget.map((p) => p.junction);
  const toSource = junction.toSource.map((p) => p.junction);
  for (const row of await matchingRows(junction.adapter, junction.filter, ctx)) {
    const targetKey = correlationKey(row, toTarget);
    if (targetKey === undefined || !targetKeys.has(targetKey)) continue;
    const sourceKey = correlationKey(row, toSource);
    if (sourceKey !== undefined) result.add(sourceKey);
  }
  return result;
}

/**
 * Compiles a {@link FilterExpr} into an in-memory row predicate
 * `(row) => boolean`, reusing the shared {@link walkFilter} walker so filter
 * structure matches the SQL/Mongo adapters by construction.
 *
 * An empty/absent filter (for which `walkFilter` returns `undefined`) compiles
 * to a match-everything predicate.
 *
 * A filter holding relational predicates (`ResolvedRelationFilter` operands)
 * needs `relationSets` — prepared internally by
 * `MemoryAdapter` from the related tables; a standalone call on such a
 * filter throws `REL_FILTER_NOT_SUPPORTED`.
 *
 * `exactPaths` are the paths holding an exact kind — a
 * `decimal` or `long`, kept as its text — compared by value: `"1.0"` equals
 * `"1.00"`, `"9"` is less than `"10"`, at any number of digits.
 */
export function buildMemoryPredicate(
  filter: FilterExpr,
  relationSets?: RelationSets,
  exactPaths?: ReadonlySet<string>,
): Predicate {
  const own = exactPaths?.size ? memoryVisitor(exactPaths) : baseVisitor;
  const visitor: FilterVisitor<Predicate> = relationSets
    ? {
        ...own,
        relation: (field, op, operand) => relationPredicate(relationSets, field, op, operand),
      }
    : own;
  const predicate = walkFilter(filter, visitor);
  return predicate ?? (() => true);
}

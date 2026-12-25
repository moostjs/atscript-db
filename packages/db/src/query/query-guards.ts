import type { AggregateQuery, FilterExpr, RelationOp, ResolvedBucket } from "@uniqu/core";
import {
  isAggregateExpr,
  isAggregateOfExpr,
  isBucketExpr,
  isPrimitive,
  isRelationOp,
  isSelectArithExpr,
} from "@uniqu/core";

import { DbError, aggregateExpressionsNotSupported, invalidQuery } from "../db-error";
import { DB_ERROR_MESSAGES } from "../db-error-messages";
import type { BaseDbAdapter } from "../base-adapter";
import { resolveAlias } from "../agg";
import {
  isBucketableField,
  jsonValueAncestor,
  resolveComputedSelect,
  type TComputedSelect,
} from "./buckets";
import { checkAggregateExprs, entryFields, rowOrderKeys } from "./aggregate-expr";
import { findAncestorInSet, isGeoPointType, type TableMetadata } from "../table/table-metadata";
import type { TDbFieldMeta } from "../types";
import { NOT_DIMENSION_REASON } from "../shared/consts";
import { isPlainObject } from "../shared/object";
import { holdsSeriesTime, seriesTimeSumMessage } from "../shared/time-series";
import { hasRelationOp, relGuardState, type TRelGuardState } from "./relation-filter";
import { guardColumnCondition, guardFilterValues, guardHavingValues } from "./filter-values";
import { resultColumns, type TColumnSource } from "./aggregate-fns";
import { isNullTest } from "./object-null";
import { isExclusionProjection } from "./uniqu-select";

/**
 * Engine-agnostic query-time guards, applied in the core layer BEFORE filter
 * translation (field-encryption spec §6, geo-index spec §4.2):
 *
 * - filters referencing an `@db.encrypted` field (incl. nested paths into an
 *   encrypted object) → `ENC_FIELD_FILTER`
 * - `$sort` on an encrypted field → `ENC_FIELD_SORT`
 * - `$groupBy` / aggregate refs on an encrypted field → `ENC_FIELD_AGG`
 * - `$geoWithin` on a non-geoPoint field → `FILTER_TYPE_MISMATCH`
 * - `$geoWithin` with a malformed circle → `INVALID_QUERY`
 * - `$geoWithin` on an adapter without geo support → `GEO_NOT_SUPPORTED`
 * - `$exists` with a non-boolean operand → `INVALID_QUERY`
 * - malformed `$select` computed entries / `$groupBy` entries, calendar
 *   buckets outside grouped queries or with a bad unit / zone / alias →
 *   `INVALID_QUERY` (the shared normalizer, `normalizeComputedSelect`)
 * - a calendar bucket over a field that is not a bucket source
 *   (`bucketSourceVerdict`) → `INVALID_QUERY`, or `BUCKET_NOT_SUPPORTED`
 *   when the adapter has no calendar buckets at all; a unit the adapter's
 *   `calendarBucketUnits()` lacks → `BUCKET_NOT_SUPPORTED`
 * - every filter / `$sort` / `$select` / `$groupBy` / `$having` / aggregate
 *   path must resolve to physical storage on THIS adapter and pass the
 *   capability its position (for a filter entry: its predicate class, see
 *   {@link canFilterLeaf}) needs → `INVALID_QUERY` (see {@link guardPaths}).
 *   Runs after the checks above so `ENC_*` codes keep firing first for
 *   encrypted subtrees.
 * - every filter / `$having` comparison value must be able to denote its
 *   field's declared type (`?n='x'` on a number) → `INVALID_QUERY`, after
 *   the path guard (see `guardFilterValues`).
 */

/** Validates a `[lng, lat]` tuple (GeoJSON coordinate order). */
export function assertGeoPoint(point: unknown, path: string): asserts point is [number, number] {
  const valid =
    Array.isArray(point) &&
    point.length === 2 &&
    typeof point[0] === "number" &&
    typeof point[1] === "number" &&
    Number.isFinite(point[0]) &&
    Number.isFinite(point[1]) &&
    point[0] >= -180 &&
    point[0] <= 180 &&
    point[1] >= -90 &&
    point[1] <= 90;
  if (!valid) {
    throw new DbError("INVALID_QUERY", [
      {
        path,
        message: `Invalid geo point at "${path}" — expected [lng, lat] with lng ∈ [-180, 180], lat ∈ [-90, 90]`,
      },
    ]);
  }
}

function isEncryptedRef(meta: TableMetadata, field: string): boolean {
  return (
    meta.encryptedFields.has(field) || findAncestorInSet(field, meta.encryptedFields) !== undefined
  );
}

function encryptedRefError(
  code: "ENC_FIELD_FILTER" | "ENC_FIELD_SORT" | "ENC_FIELD_AGG",
  field: string,
  what: string,
): DbError {
  return new DbError(code, [{ path: field, message: `Cannot ${what} encrypted field "${field}"` }]);
}

function guardGeoWithin(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  field: string,
  value: unknown,
): void {
  const fieldType = meta.flatMap?.get(field);
  if (!fieldType || !isGeoPointType(fieldType)) {
    throw new DbError("FILTER_TYPE_MISMATCH", [
      { path: field, message: `$geoWithin requires a db.geoPoint field; "${field}" is not one` },
    ]);
  }
  const circle = value as { center?: unknown; radius?: unknown } | null;
  if (typeof circle !== "object" || circle === null || Array.isArray(circle)) {
    throw new DbError("INVALID_QUERY", [
      { path: field, message: "$geoWithin expects { center: [lng, lat], radius: meters }" },
    ]);
  }
  assertGeoPoint(circle.center, `${field}.$geoWithin.center`);
  if (typeof circle.radius !== "number" || !Number.isFinite(circle.radius) || circle.radius <= 0) {
    throw new DbError("INVALID_QUERY", [
      { path: field, message: "$geoWithin radius must be a positive number of meters" },
    ]);
  }
  if (!adapter.isGeoSearchable()) {
    throw new DbError("GEO_NOT_SUPPORTED", [
      { path: field, message: "$geoWithin is not supported by this adapter" },
    ]);
  }
}

/**
 * Walks a filter expression, rejecting encrypted-field references and
 * validating operator operands: `$geoWithin` shapes and the boolean
 * `$exists` operand (this is the one owner of that rule).
 */
export function guardFilter(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  filter: FilterExpr | undefined,
  encCode: "ENC_FIELD_FILTER" | "ENC_FIELD_AGG" = "ENC_FIELD_FILTER",
): void {
  if (!filter || typeof filter !== "object") {
    return;
  }
  const hasEncrypted = meta.encryptedFields.size > 0;
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" || key === "$or") {
      // (a malformed list is `guardFilterValues`' to refuse)
      if (Array.isArray(value)) {
        for (const child of value) guardFilter(meta, adapter, child as FilterExpr, encCode);
      }
      continue;
    }
    if (key === "$not") {
      guardFilter(meta, adapter, value as FilterExpr, encCode);
      continue;
    }
    if (key.startsWith("$")) {
      continue;
    }
    if (hasRelationOp(value)) {
      // A relational predicate: the key is a navigation field (no column, no
      // encryption); the operands are guarded by the related table.
      guardRelationOperands(key, value);
      continue;
    }
    if (hasEncrypted && isEncryptedRef(meta, key)) {
      throw encryptedRefError(encCode, key, "filter on");
    }
    if (!isPrimitive(value)) {
      for (const [op, opValue] of Object.entries(value as Record<string, unknown>)) {
        if (op === "$geoWithin") {
          guardGeoWithin(meta, adapter, key, opValue);
        } else if (op === "$exists" && typeof opValue !== "boolean") {
          throw new DbError("INVALID_QUERY", [
            { path: key, message: `$exists on "${key}" expects true or false` },
          ]);
        }
      }
    }
  }
}

/**
 * Shape rules of a relational predicate's operator map: only `$some` /
 * `$none` (never mixed with comparison operators), each operand a filter
 * object.
 */
function guardRelationOperands(key: string, ops: Record<string, unknown>): void {
  for (const [op, operand] of Object.entries(ops)) {
    if (!isRelationOp(op)) {
      throw new DbError("INVALID_QUERY", [
        { path: key, message: `Cannot mix "$some" / "$none" with "${op}" on "${key}"` },
      ]);
    }
    if (!isPlainObject(operand)) {
      throw new DbError("INVALID_QUERY", [
        { path: key, message: `"${op}" on "${key}" expects a filter object` },
      ]);
    }
  }
}

/**
 * `$limit` / `$skip` are row counts: safe integers from 0. An engine reads
 * anything else its own way (SQLite's `LIMIT -1` is no limit).
 */
function guardPage(controls: { $limit?: unknown; $skip?: unknown } | undefined): void {
  for (const name of ["$limit", "$skip"] as const) {
    const value = controls?.[name];
    if (value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0)) continue;
    throw invalidQuery(
      name,
      `${name} must be an integer from 0, got ${typeof value === "number" ? value : typeof value}`,
    );
  }
}

/** Rejects a `$with` that is no list of relation names and `{ name }` entries. */
function guardWith(relations: unknown): void {
  if (relations === undefined || relations === null) return;
  const nameOf = (entry: unknown) => (isPlainObject(entry) ? entry.name : entry);
  if (!Array.isArray(relations) || relations.some((r) => typeof nameOf(r) !== "string")) {
    throw invalidQuery(
      "$with",
      '$with must be a list of relations, e.g. ["author"] or [{ name: "author" }]',
    );
  }
}

/** Rejects a `$sort` that is no object of `1` / `-1`, and its keys referencing encrypted fields. */
export function guardSort(meta: TableMetadata, sort: unknown): void {
  if (sort === undefined || sort === null) return;
  if (!isPlainObject(sort) || Object.values(sort).some((dir) => dir !== 1 && dir !== -1)) {
    throw invalidQuery("$sort", "$sort must be an object of fields with 1 or -1, e.g. { name: 1 }");
  }
  if (meta.encryptedFields.size === 0) return;
  for (const key of Object.keys(sort as Record<string, unknown>)) {
    if (isEncryptedRef(meta, key)) {
      throw encryptedRefError("ENC_FIELD_SORT", key, "sort by");
    }
  }
}

// ── Path guard: existence + physical capability ──────────────────────────────

/** The query positions a field path can appear in. */
export type TQueryPathOp =
  | "filter"
  | "sort"
  | "select"
  | "groupBy"
  | "having"
  | "aggregate"
  /** The source field of a calendar bucket (`{ $bucket, $field }` in `$select`). */
  | "bucket";

const OP_VERB: Record<TQueryPathOp, string> = {
  filter: "filter on",
  sort: "sort by",
  select: "select",
  groupBy: "group by",
  having: "filter ($having) on",
  aggregate: "aggregate over",
  bucket: "bucket",
};

/** Query shape accepted by {@link guardPaths} / {@link collectQueryPaths} — the raw (pre-translation) uniqu controls. */
export interface TGuardedQuery {
  filter?: FilterExpr;
  controls?: {
    $sort?: unknown;
    $select?: unknown;
    $groupBy?: unknown;
    $limit?: unknown;
    $skip?: unknown;
    $having?: unknown;
    $rowOrder?: unknown;
    $nulls?: unknown;
    $with?: unknown;
    /** The inner level of a two-level aggregate. */
    $from?: unknown;
  };
}

/**
 * A query-path rejection: one entry for `path` with its own machine-readable
 * `reason` — `UNKNOWN_FIELD` `{ field }`, `NOT_A_RELATION`
 * `{ field }`, `NAVIGATION_PATH` / `FIELD_NOT_PERMITTED` /
 * `FIELD_NESTED_OBJECT` / `FIELD_ENCRYPTED` / `FIELD_HOST_COMPUTED`
 * `{ field, op }`, `FIELD_IN_JSON`
 * `{ field, column, op }`, or `INVALID_QUERY` — the same codes moost-db's
 * HTTP gate answers with, under the error's own `code`.
 */
function pathError(
  path: string,
  message: string,
  reason: { code: string; params?: Record<string, unknown> },
  code: "INVALID_QUERY" | "BUCKET_NOT_SUPPORTED" = "INVALID_QUERY",
): DbError {
  return new DbError(code, [{ path, message, ...reason }]);
}

/** The `reason` of a {@link pathError} on an existing `field` used in `op`. */
function fieldReason(
  code: string,
  field: string,
  op: TQueryPathOp,
  extra?: Record<string, unknown>,
): { code: string; params: Record<string, unknown> } {
  return { code, params: { field, op, ...extra } };
}

const INVALID = { code: "INVALID_QUERY" } as const;

/**
 * The one wording for a filter-node `$`-key that is not `$and` / `$or` /
 * `$not` (uniqu's walker would treat it as a field named `$…`). The core
 * guard and the HTTP gate both answer with it; `path` is the operator itself.
 */
export function unsupportedOperatorMessage(op: string): string {
  return `Unsupported filter operator "${op}" — use $and, $or or $not`;
}

/**
 * Normalizes every accepted `$sort` form (`"a,-b"`, `["a", "-b"]`,
 * `[{ a: 1 }]`, `{ a: 1 }`) into its field names. Mirrors the HTTP layer's
 * walker so programmatic callers get the same acceptance set.
 */
export function sortFieldNames(sort: unknown): string[] {
  if (!sort) return [];
  if (typeof sort === "string") {
    const out: string[] = [];
    for (const part of sort.split(",")) {
      const name = part.trim().replace(/^[-+]/, "").split(":")[0];
      if (name) out.push(name);
    }
    return out;
  }
  if (Array.isArray(sort)) {
    const out: string[] = [];
    for (const entry of sort) {
      if (typeof entry === "string") {
        out.push(entry.replace(/^[-+]/, ""));
      } else if (entry && typeof entry === "object") {
        out.push(...Object.keys(entry as Record<string, unknown>));
      }
    }
    return out;
  }
  if (typeof sort === "object") {
    return Object.keys(sort as Record<string, unknown>);
  }
  return [];
}

// ── Filter predicate classes (shared by the core guard and the HTTP gate) ─────

/**
 * The operator class a filter entry needs from its field:
 * - `compare` — value comparison (bare values, `$eq`, `$gt`, `$in`, `$regex`, an
 *   array's `$size`, any mix);
 * - `geo` — a `$geoWithin` entry;
 * - `exists` — an entry whose sole operator is `$exists`;
 * - `relation` — a relational predicate (`$some` / `$none` only) on a
 *   navigation field.
 */
export type TFilterPredicate = "compare" | "geo" | "exists" | "relation";

/** One filter entry, collected per occurrence: its key and the predicate class its operators need. */
export interface TFilterRef {
  path: string;
  predicate: TFilterPredicate;
  /**
   * The entry only tests presence (`null`, `$eq` / `$ne: null`, `$exists`)
   * — the one filter a stored object accepts.
   */
  nullTest?: boolean;
  /**
   * `relation` entries: each operator with its operand (a filter on the
   * related table, not walked here).
   */
  relation?: Array<{ op: RelationOp; filter: FilterExpr }>;
  /**
   * Other entries: the entry's operators (`$eq` for a bare value), checked
   * against the adapter's `filterOps(fd)` list.
   */
  ops?: string[];
}

/**
 * The reason clause for a leaf the adapter cannot filter (value comparison).
 * @internal Shared wording for moost-db's capability index — not consumer API.
 */
export const ADAPTER_FILTER_REASON = "adapter cannot filter on this storage type";

/**
 * The reason clause for an `@db.encrypted` leaf in a comparing / ordering position.
 * @internal Shared wording for moost-db's capability index — not consumer API.
 */
export const ENCRYPTED_REASON = "field is @db.encrypted (ciphertext cannot be compared or ordered)";

/** The reason clause for grouping by or aggregating a value with a sealed field inside. */
function sealedFieldReason(sealed: string): string {
  return `it holds the sealed field "${sealed}"`;
}

/**
 * The adapter-shaped capability {@link canFilterLeaf} consults (a `BaseDbAdapter`
 * or a readable); without `filterOps` no operator list applies.
 */
type TFilterCapabilitySource = Pick<BaseDbAdapter, "canFilterField" | "isGeoSearchable"> &
  Partial<Pick<BaseDbAdapter, "filterOps">>;

/** The operator each non-`compare` predicate class stands for, in `filterOps` order. */
export const FILTER_PREDICATE_OPS = { exists: "$exists", geo: "$geoWithin" } as const;

/** Classifies one filter entry's value (`{ key: value }`); operand validity is `guardFilter`'s. */
export function filterPredicateOf(value: unknown): TFilterPredicate {
  if (isPrimitive(value)) return "compare";
  const ops = value as Record<string, unknown>;
  if ("$geoWithin" in ops) return "geo";
  const keys = Object.keys(ops);
  if (keys.length > 0 && keys.every(isRelationOp)) return "relation";
  return keys.length === 1 && keys[0] === "$exists" ? "exists" : "compare";
}

/**
 * The operators of a filter entry's value: its keys, `$eq` for a bare value.
 * A RegExp is a pattern match: bare it is `$regex`, as the operand of `$eq` /
 * `$ne` it adds `$regex`.
 */
function entryOpsOf(value: unknown): string[] {
  if (value instanceof RegExp) return ["$regex"];
  if (!isPlainObject(value)) return ["$eq"];
  const ops = Object.keys(value);
  const map = value as Record<string, unknown>;
  if ((map.$eq instanceof RegExp || map.$ne instanceof RegExp) && !ops.includes("$regex")) {
    ops.push("$regex");
  }
  return ops;
}

/** The `{ op, filter }` list of a `relation` entry's operator map. */
function relationOpsOf(value: unknown): Array<{ op: RelationOp; filter: FilterExpr }> {
  const out: Array<{ op: RelationOp; filter: FilterExpr }> = [];
  for (const [op, filter] of Object.entries(value as Record<string, unknown>)) {
    if (isRelationOp(op)) out.push({ op, filter: filter as FilterExpr });
  }
  return out;
}

/**
 * Whether a stored leaf accepts a filter entry of this predicate class — the
 * one rule the core path guard and moost-db's HTTP capability index both
 * apply. The type's rule per class:
 *
 * - `compare` → `adapter.canFilterField(fd)`;
 * - `exists` → any stored column: it tests whether the column holds a value
 *   (SQL `IS [NOT] NULL`), never its content, so the scalar veto (JSON /
 *   array storage on relational adapters) does not apply;
 * - `geo` → a `db.geoPoint` leaf on a geo-searchable adapter.
 *
 * `@db.encrypted` vetoes every class. With `ops` (the entry's operators,
 * `TFilterRef.ops`) every one of them must also be in the
 * adapter's `filterOps(fd)` list when it defines one — a sole `$exists`
 * included; without `ops` only the type's rule is answered.
 */
export function canFilterLeaf(
  fd: TDbFieldMeta,
  predicate: TFilterPredicate,
  adapter: TFilterCapabilitySource,
  ops?: readonly string[],
): boolean {
  if (fd.encrypted) return false;
  let accepted: boolean;
  switch (predicate) {
    case "relation":
      // A stored leaf is never a navigation relation.
      return false;
    case "exists":
      accepted = true;
      break;
    case "geo":
      accepted = fd.isGeoPoint === true && adapter.isGeoSearchable();
      break;
    default:
      accepted = adapter.canFilterField(fd);
  }
  return (
    accepted && (ops === undefined || unlistedFilterOp(adapter.filterOps?.(fd), ops) === undefined)
  );
}

/**
 * The first of `ops` missing from an adapter's `filterOps(fd)` `list`;
 * `undefined` when every one is listed or there is no list.
 */
export function unlistedFilterOp(
  list: readonly string[] | undefined,
  ops: readonly string[],
): string | undefined {
  return list === undefined ? undefined : ops.find((op) => !list.includes(op));
}

/** The predicate class a single operator belongs to. */
function predicateOfOp(op: string): TFilterPredicate {
  return op === "$exists" ? "exists" : op === "$geoWithin" ? "geo" : "compare";
}

/**
 * The operators of the adapter's `filterOps(fd)` list the leaf's type
 * accepts, in the list's order (what `/meta` serves as `filterOps`);
 * `undefined` when the adapter defines no list.
 */
export function listedFilterOps(
  fd: TDbFieldMeta,
  adapter: TFilterCapabilitySource,
): string[] | undefined {
  return adapter
    .filterOps?.(fd)
    ?.filter((op) => canFilterLeaf(fd, predicateOfOp(op), adapter, [op]));
}

/**
 * The reason clause for an operator the adapter's `filterOps(fd)` list leaves
 * out, naming the operators the field accepts.
 * @internal Shared wording for moost-db's capability index — not consumer API.
 */
export function unlistedOpReason(op: string, accepted: readonly string[]): string {
  return `the adapter does not accept ${op} on this field${acceptedOperatorsHint(accepted)}`;
}

/**
 * The operators of the non-`compare` predicate classes a leaf accepts — its
 * type's rule intersected with the adapter's `filterOps(fd)` list —
 * named in a value-comparison rejection by the core guard, and
 * listed (under the HTTP policy) as `/meta.fields[P].filterOps`.
 */
export function narrowerFilterOps(fd: TDbFieldMeta, adapter: TFilterCapabilitySource): string[] {
  const ops: string[] = [];
  for (const [predicate, op] of Object.entries(FILTER_PREDICATE_OPS)) {
    if (canFilterLeaf(fd, predicate as TFilterPredicate, adapter, [op])) ops.push(op);
  }
  return ops;
}

/** The rejection suffix naming {@link narrowerFilterOps} — `""` when there are none. */
export function acceptedOperatorsHint(ops: readonly string[]): string {
  return ops.length > 0 ? ` (accepted operators: ${ops.join(", ")})` : "";
}

// ── Calendar-bucket source ───────────────────────────────────────────────────

/**
 * The table side of a {@link bucketSourceVerdict}: `TableMetadata` itself,
 * or moost-db's capability index assembling the same names from a readable.
 */
export interface TBucketSourceTable {
  /** Paths of the `isJsonValueField` descriptors — see `jsonValueAncestor`. */
  jsonValueParents: ReadonlySet<string>;
  /** Declared dimensions / measures — see {@link isStrictTable}. */
  dimensions: readonly string[];
  measures: readonly string[];
}

/**
 * {@link bucketSourceVerdict}'s answer. `reason` is the shared clause (no
 * trailing period) both layers put after the dash: the core's
 * `Cannot bucket "P" — <reason>`, moost-db's
 * `Bucketing field "P" is not permitted — <reason>.`
 */
export type TBucketSourceVerdict =
  | { ok: true }
  | {
      ok: false;
      code:
        | "encrypted"
        | "jsonDescendant"
        | "notTimestamp"
        | "notFilterable"
        | "notDimension"
        | "noBuckets";
      reason: string;
    };

/**
 * Strict mode: a table declaring dimensions or measures groups only by
 * dimensions (a calendar bucket's source included) and aggregates only
 * measures.
 */
export function isStrictTable(table: Pick<TBucketSourceTable, "dimensions" | "measures">): boolean {
  return table.dimensions.length > 0 || table.measures.length > 0;
}

function rejectSource(
  code: Extract<TBucketSourceVerdict, { ok: false }>["code"],
  reason: string,
): TBucketSourceVerdict {
  return { ok: false, code, reason };
}

/** {@link groupSourceVerdict}'s answer — the `reason` clause has no trailing period. */
export type TGroupSourceVerdict =
  | { ok: true }
  | {
      ok: false;
      code: "encrypted" | "holdsSealed" | "notFilterable" | "notDimension";
      reason: string;
    };

/**
 * Whether the stored leaf `fd` may be a `$groupBy` key — the
 * one rule for the core's strict-table check and moost-db's capability index
 * (`/meta.fields[P].groupable` and the HTTP gate). First failing rule wins:
 *
 * 1. `encrypted` — `@db.encrypted`;
 * 2. `holdsSealed` — a `@db.writeOnly` / `@db.encrypted` field inside the value,
 *    which the group key would return;
 * 3. `notFilterable` — the adapter cannot filter (so cannot group) the storage;
 * 4. `notDimension` — a strict table ({@link isStrictTable}) and the field is
 *    not a dimension.
 *
 * A calendar-bucket alias is not a field: it groups by its source, whose
 * dimension rule is {@link bucketSourceVerdict}'s (callers skip aliases).
 */
export function groupSourceVerdict(
  fd: TDbFieldMeta,
  table: Pick<TBucketSourceTable, "dimensions" | "measures">,
  adapter: Pick<BaseDbAdapter, "canFilterField">,
): TGroupSourceVerdict {
  if (fd.encrypted) return { ok: false, code: "encrypted", reason: ENCRYPTED_REASON };
  if (fd.sealedField !== undefined) {
    return { ok: false, code: "holdsSealed", reason: sealedFieldReason(fd.sealedField) };
  }
  if (!adapter.canFilterField(fd)) {
    return { ok: false, code: "notFilterable", reason: ADAPTER_FILTER_REASON };
  }
  if (isStrictTable(table) && !table.dimensions.includes(fd.path)) {
    return { ok: false, code: "notDimension", reason: NOT_DIMENSION_REASON };
  }
  return { ok: true };
}

/**
 * Whether the stored leaf `fd` may be the source of a calendar bucket
 * — every schema and adapter rule, once, for the core path
 * guard ({@link guardPath} op `bucket`) and moost-db's capability index
 * (`/meta.fields[P].bucketable` and the HTTP gate) alike. First failing rule
 * wins, in this order:
 *
 * 1. `encrypted` — `@db.encrypted` (ciphertext has no calendar);
 * 2. `jsonDescendant` — inside a JSON value (`jsonValueAncestor`):
 *    relational adapters cannot address it and nested-object adapters must
 *    not diverge from them;
 * 3. `notTimestamp` — not a `number.timestamp` leaf;
 * 4. `notFilterable` — the adapter cannot filter (so cannot group) the storage;
 * 5. `notDimension` — a strict table ({@link isStrictTable}) and the field
 *    is not a dimension;
 * 6. `noBuckets` — the adapter reports no `calendarBucketUnits()`.
 *
 * Whether the adapter supports the requested UNIT is a per-query rule, not
 * a field's (the core's `BUCKET_NOT_SUPPORTED`). Caller-specific policy
 * layers on top: moost-db rejects `@db.writeOnly` sources before asking.
 */
export function bucketSourceVerdict(
  fd: TDbFieldMeta,
  table: TBucketSourceTable,
  adapter: Pick<BaseDbAdapter, "canFilterField" | "calendarBucketUnits">,
): TBucketSourceVerdict {
  if (fd.encrypted) return rejectSource("encrypted", ENCRYPTED_REASON);
  const jsonAncestor = jsonValueAncestor(fd.path, table.jsonValueParents);
  if (jsonAncestor !== undefined) {
    return rejectSource("jsonDescendant", `inside JSON-stored column "${jsonAncestor}"`);
  }
  if (!isBucketableField(fd)) {
    return rejectSource("notTimestamp", "not a timestamp field (declare it number.timestamp)");
  }
  if (!adapter.canFilterField(fd)) return rejectSource("notFilterable", ADAPTER_FILTER_REASON);
  if (isStrictTable(table) && !table.dimensions.includes(fd.path)) {
    return rejectSource("notDimension", NOT_DIMENSION_REASON);
  }
  if (adapter.calendarBucketUnits().size === 0) {
    return rejectSource("noBuckets", "adapter has no calendar buckets");
  }
  return { ok: true };
}

// ── Structural path collection ───────────────────────────────────────────────

/** Every logical path a parsed query references, grouped by position. */
export interface TQueryPathRefs {
  /**
   * Filter entries (recursing through `$and` / `$or` / `$not`), one per
   * occurrence, each with its predicate class.
   */
  filter: TFilterRef[];
  sort: string[];
  /**
   * The `$sort` keys among {@link sort} — no `$rowOrder` / `$nulls` key, which
   * need not be result columns ({@link checkSortKeys}). Empty under `$count`,
   * which orders nothing.
   */
  sortKeys: string[];
  select: string[];
  /** Grouped FIELD paths — calendar-bucket aliases are not listed (their sources are in {@link bucket}). */
  groupBy: string[];
  having: string[];
  /** Aggregate `$field`s (`*` excluded). Only populated in aggregate mode. */
  aggregate: string[];
  /** Calendar-bucket source `$field`s. Only populated in aggregate mode. */
  bucket: string[];
  /**
   * `true` in aggregate mode: `$select` computed entries (aggregates, calendar
   * buckets) are collected and their aliases are exempt in `$sort` / `$having`.
   */
  aggregateMode: boolean;
  /**
   * First filter-node `$`-key that is not `$and` / `$or` / `$not`. uniqu's
   * walker would treat it as a field named `$…` — reject instead of 500.
   */
  unsupportedOperator?: string;
  /**
   * A two-level aggregate (`controls.$from` is an object):
   * every list holds the INNER level's paths (with the query filter) — the
   * table paths the query reads. The root controls name inner columns, not
   * table paths; uniqu's `resolveNested` checks them (after the paths here).
   */
  nested?: boolean;
}

function collectFilterKeys(
  filter: unknown,
  push: (key: string, value: unknown) => void,
  skip: ReadonlySet<string> | undefined,
  refs: TQueryPathRefs,
): void {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return;
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (refs.unsupportedOperator) return;
    if (key === "$and" || key === "$or") {
      if (Array.isArray(value)) {
        for (const child of value) collectFilterKeys(child, push, skip, refs);
      }
      continue;
    }
    if (key === "$not") {
      collectFilterKeys(value, push, skip, refs);
      continue;
    }
    if (key.startsWith("$")) {
      refs.unsupportedOperator = key;
      return;
    }
    if (skip?.has(key)) continue;
    push(key, value);
  }
}

/**
 * Walks the PARSED query structure (not the flattened insights map, which
 * cannot tell `$select=assignee.name` from `$with=assignee($select=name)`)
 * and returns the root paths per position. `$with` sub-trees are not
 * visited — they are validated against their target relation separately.
 *
 * Aggregate mode is `aggregate` when given, else the presence of `$groupBy`.
 * In aggregate mode `$select` computed entries are collected by kind — an
 * aggregate's `$field` (a row-level expression's names, a `first` / `last`
 * field) into `aggregate`, a calendar bucket's into `bucket`, a `$rowOrder`
 * key into `sort` — and their aliases (`$as`, else uniqu's `resolveAlias`) are exempted from
 * `$sort` / `$having`; a bucket alias is also dropped from `groupBy`, which
 * lists grouped fields only.
 *
 * Entry shapes are not checked here — see `normalizeComputedSelect`.
 */
export function collectQueryPaths(query: TGuardedQuery, aggregate?: boolean): TQueryPathRefs {
  // A two-level aggregate reads the table through its inner level only: the
  // root controls name inner columns (see `TQueryPathRefs.nested`).
  const stage = (query.controls as { $from?: unknown } | undefined)?.$from;
  if (isPlainObject(stage)) {
    const inner = collectQueryPaths(
      { filter: query.filter, controls: { ...stage, $from: undefined } },
      true,
    );
    inner.nested = true;
    return inner;
  }
  const refs: TQueryPathRefs = {
    filter: [],
    sort: [],
    sortKeys: [],
    select: [],
    groupBy: [],
    having: [],
    aggregate: [],
    bucket: [],
    aggregateMode: false,
  };
  const pushFilterRef = (path: string, value: unknown) => {
    const predicate = filterPredicateOf(value);
    refs.filter.push(
      predicate === "relation"
        ? { path, predicate, relation: relationOpsOf(value) }
        : isNullTest(value)
          ? { path, predicate, nullTest: true, ops: entryOpsOf(value) }
          : { path, predicate, ops: entryOpsOf(value) },
    );
  };
  collectFilterKeys(query.filter, pushFilterRef, undefined, refs);
  const controls = (query.controls ?? {}) as Record<string, unknown>;
  const rawGroupBy = controls.$groupBy;
  const groupBy = Array.isArray(rawGroupBy)
    ? rawGroupBy.filter((f): f is string => typeof f === "string")
    : typeof rawGroupBy === "string"
      ? [rawGroupBy]
      : [];
  refs.aggregateMode = aggregate ?? groupBy.length > 0;

  const aliases = new Set<string>();
  const bucketAliases = new Set<string>();
  const select = controls.$select;
  if (Array.isArray(select)) {
    for (const item of select) {
      if (typeof item === "string") {
        refs.select.push(item);
      } else if (!refs.aggregateMode) {
        continue;
      } else if (isAggregateExpr(item) || isAggregateOfExpr(item)) {
        aliases.add(resolveAlias(item));
        refs.aggregate.push(...entryFields(item));
        // A conditional aggregate's `$where` reads the table like the filter
        // does, so its keys are filter entries (same capability gate).
        if (item.$where !== undefined) {
          collectFilterKeys(item.$where, pushFilterRef, undefined, refs);
        }
      } else if (isSelectArithExpr(item)) {
        aliases.add(item.$as);
      } else if (isBucketExpr(item)) {
        const alias = resolveAlias(item);
        aliases.add(alias);
        bucketAliases.add(alias);
        refs.bucket.push(item.$field);
      }
    }
  } else if (select && typeof select === "object") {
    refs.select.push(...Object.keys(select as Record<string, unknown>));
  }
  refs.groupBy =
    bucketAliases.size > 0 ? groupBy.filter((name) => !bucketAliases.has(name)) : groupBy;

  for (const name of sortFieldNames(controls.$sort)) {
    if (!aliases.has(name)) refs.sort.push(name);
  }
  if (!controls.$count) refs.sortKeys = [...refs.sort];
  // `$rowOrder` keys are columns (never aliases) ordered like `$sort` keys.
  if (refs.aggregateMode) refs.sort.push(...rowOrderKeys(controls.$rowOrder));
  // `$nulls` keys are gated like the `$sort` keys they place.
  const nulls = controls.$nulls;
  if (isPlainObject(nulls)) {
    for (const name of Object.keys(nulls)) {
      if (!aliases.has(name) && !refs.sort.includes(name)) refs.sort.push(name);
    }
  }
  if (refs.aggregateMode) {
    collectFilterKeys(controls.$having, (path) => refs.having.push(path), aliases, refs);
  }
  return refs;
}

// ── Path classification (shared by the core guard and the HTTP gate) ─────────

/** What a logical path is on THIS readable / adapter. */
export type TQueryPathKind =
  /** A navigation relation or anything under one — never a column of this table. */
  | "nav"
  /** A stored leaf (a non-ignored, non-nav descriptor). */
  | "leaf"
  /** A nested-object parent: flattened away on relational adapters, an unlisted descriptor on nested-object ones. */
  | "objectParent"
  /** A descendant of a JSON-stored column that this adapter cannot address (relational adapters). */
  | "jsonDescendant"
  /** A descendant of an `@db.encrypted` field (the ciphertext column covers the subtree). */
  | "encryptedDescendant"
  /** A `@db.compute.host` field: no column — the host fills it after the read. */
  | "host"
  /** Unknown to this table. */
  | "unknown";

/** The lookups {@link classifyQueryPath} needs — `TableMetadata` and moost-db's `FieldCapabilityIndex` both provide them. */
export interface TQueryPathSource {
  navFields: ReadonlySet<string>;
  /** Stored leaves by logical path. */
  leaves: { has(path: string): boolean };
  /** Nested-object parents by logical path. */
  objectParents: { has(path: string): boolean };
  jsonParents: ReadonlySet<string>;
  encryptedFields: ReadonlySet<string>;
  /** `@db.compute.host` fields (absent: none). */
  hostComputed?: { has(path: string): boolean };
}

/**
 * Classifies one logical path. The rules exist once, in this order, for the
 * core backstop ({@link guardPath}) and the HTTP capability gate alike:
 *
 * 1. navigation relations (and anything under them) — `parent` is the nav
 *    head when the path is a descendant;
 * 2. a `@db.compute.host` field (the field itself, top-level);
 * 3. a stored leaf;
 * 4. a nested-object parent;
 * 5. a descendant of a JSON-stored column — `parent` names the column;
 * 6. a descendant of an `@db.encrypted` field — `parent` names the field;
 * 7. unknown.
 */
export function classifyQueryPath(
  source: TQueryPathSource,
  path: string,
): { kind: TQueryPathKind; parent?: string } {
  if (source.navFields.has(path)) {
    return { kind: "nav" };
  }
  const navHead = findAncestorInSet(path, source.navFields);
  if (navHead !== undefined) {
    return { kind: "nav", parent: navHead };
  }
  if (source.hostComputed?.has(path)) {
    return { kind: "host" };
  }
  // (a document adapter lists the fields inside it as leaves)
  const encryptedParent = findAncestorInSet(path, source.encryptedFields);
  if (encryptedParent !== undefined) {
    return { kind: "encryptedDescendant", parent: encryptedParent };
  }
  if (source.leaves.has(path)) {
    return { kind: "leaf" };
  }
  if (source.objectParents.has(path)) {
    return { kind: "objectParent" };
  }
  const jsonParent = findAncestorInSet(path, source.jsonParents);
  if (jsonParent !== undefined) {
    return { kind: "jsonDescendant", parent: jsonParent };
  }
  return { kind: "unknown" };
}

/** `TableMetadata` as a {@link TQueryPathSource} (descriptors are the leaves, flattened parents the object parents). */
function pathSourceOf(meta: TableMetadata): TQueryPathSource {
  return {
    navFields: meta.navFields,
    leaves: meta.descriptorByPath,
    objectParents: meta.flattenedParents,
    jsonParents: meta.jsonParents,
    encryptedFields: meta.encryptedFields,
    hostComputed: meta.hostComputed,
  };
}

/**
 * Validates ONE logical path for ONE query position against this table's
 * metadata and adapter capability — the classification of
 * {@link classifyQueryPath} plus the position's physical requirement:
 *
 * - a leaf → physical capability (`canSortField` for `$sort`; for a filter
 *   entry {@link canFilterLeaf} of its `predicate` class; `canFilterField`
 *   for `$groupBy` / `$having` / aggregate `$field`s; `$select` always passes);
 *   a calendar-bucket source must pass `bucketSourceVerdict` (the rules
 *   moost-db's capability index applies too);
 * - a `@db.compute.host` field → only `$select` (`FIELD_HOST_COMPUTED`
 *   anywhere else: it exists only after the read);
 * - a nested-object parent → only `$select`, and only when it expands to
 *   leaf columns (`selectExpansion`); an object stored whole (nested-object
 *   adapters) is only selected or null-tested as well;
 * - everything else is rejected.
 *
 * `predicate` is a filter entry's class and `ops` its operators (checked
 * against the adapter's `filterOps(fd)` list); other
 * positions leave the defaults.
 *
 * Messages are the short programmatic forms; the HTTP wording (moost-db's
 * `FieldCapabilityIndex`, with `$with` hints and leaf lists) is what clients
 * see and is authoritative — the HTTP gate always answers first.
 */
export function guardPath(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  path: string,
  op: TQueryPathOp,
  predicate: TFilterPredicate = "compare",
  nullTest = false,
  ops?: readonly string[],
): void {
  const verb = OP_VERB[op];
  const { kind, parent } = classifyQueryPath(pathSourceOf(meta), path);
  if (predicate === "relation" && kind !== "nav" && kind !== "unknown") {
    throw pathError(
      path,
      `"$some" / "$none" are only valid on a navigation relation — "${path}" is not one`,
      { code: "NOT_A_RELATION", params: { field: path } },
    );
  }
  // `{ obj: null }` / `$ne: null` / `$exists` on a stored object test its
  // leaves (`rewriteObjectNullTests`)
  if (op === "filter" && nullTest && meta.objectLeaves(path)?.length) return;
  switch (kind) {
    case "nav":
      // A relational predicate sits on the navigation field itself (one hop per level).
      if (op === "filter" && predicate === "relation" && parent === undefined) return;
      throw pathError(
        path,
        navPathMessage(path, verb, op, parent),
        fieldReason("NAVIGATION_PATH", path, op),
      );
    case "leaf": {
      if (op === "select") return;
      const fd = meta.descriptorByPath.get(path)!;
      // A nested-object adapter stores the object whole: grouping by it (or a
      // `max` of it) would answer its write-only and encrypted fields, and
      // those a view leaves out.
      if (op === "groupBy" || op === "aggregate") {
        if (fd.designType === "object") throw nestedObjectError(path, op);
        // … and so would an array or a JSON value
        if (fd.sealedField !== undefined) {
          throw pathError(
            path,
            `Cannot ${verb} "${path}" — ${sealedFieldReason(fd.sealedField)}`,
            fieldReason("FIELD_NOT_PERMITTED", path, op),
          );
        }
      }
      if (op === "bucket") {
        const verdict = bucketSourceVerdict(fd, meta, adapter);
        if (!verdict.ok) {
          // An adapter without calendar buckets keeps its capability code.
          throw pathError(
            path,
            `Cannot bucket "${path}" — ${verdict.reason}`,
            fieldReason("FIELD_NOT_PERMITTED", path, op),
            verdict.code === "noBuckets" ? "BUCKET_NOT_SUPPORTED" : "INVALID_QUERY",
          );
        }
        return;
      }
      // An object stored whole is no comparable value.
      if ((op === "sort" || op === "filter") && fd.designType === "object" && !nullTest) {
        throw nestedObjectError(path, op);
      }
      if (op === "sort") {
        if (!adapter.canSortField(fd)) {
          throw pathError(
            path,
            `Cannot sort by "${path}" — adapter cannot sort on this storage type`,
            fieldReason("FIELD_NOT_PERMITTED", path, op),
          );
        }
        return;
      }
      const entryOps = op === "filter" ? ops : undefined;
      if (entryOps && canFilterLeaf(fd, predicate, adapter)) {
        // The storage accepts the class; the adapter's operator list may not.
        const unlisted = unlistedFilterOp(adapter.filterOps(fd), entryOps);
        if (unlisted !== undefined) {
          throw pathError(
            path,
            `Cannot ${verb} "${path}" — ${unlistedOpReason(unlisted, listedFilterOps(fd, adapter)!)}`,
            fieldReason("FIELD_NOT_PERMITTED", path, op),
          );
        }
        return;
      }
      if (!canFilterLeaf(fd, predicate, adapter)) {
        // Name the narrower predicates that WOULD pass (a JSON column's `$exists`).
        const hint = op === "filter" ? acceptedOperatorsHint(narrowerFilterOps(fd, adapter)) : "";
        throw pathError(
          path,
          `Cannot ${verb} "${path}" — ${ADAPTER_FILTER_REASON}${hint}`,
          fieldReason("FIELD_NOT_PERMITTED", path, op),
        );
      }
      return;
    }
    case "objectParent":
      if (op === "select" && meta.selectExpansion.has(path)) return;
      throw nestedObjectError(path, op);
    case "jsonDescendant":
      throw pathError(
        path,
        `Cannot ${verb} "${path}" — inside JSON-stored column "${parent}"`,
        fieldReason("FIELD_IN_JSON", path, op, { column: parent }),
      );
    case "encryptedDescendant":
      throw pathError(
        path,
        op === "select"
          ? `Cannot select "${path}" — inside encrypted field "${parent}"; select "${parent}" instead`
          : `Cannot ${verb} encrypted field "${path}"`,
        fieldReason("FIELD_ENCRYPTED", path, op),
      );
    case "host":
      // Selected: the read plans its inputs (`planHostSelect`); nothing else
      // can address a value that exists only after the read.
      if (op === "select") return;
      throw pathError(
        path,
        `Cannot ${verb} "${path}" — it is computed by the host after the read`,
        fieldReason("FIELD_HOST_COMPUTED", path, op),
      );
    default:
      throw pathError(path, `Unknown field "${path}"`, {
        code: "UNKNOWN_FIELD",
        params: { field: path },
      });
  }
}

function nestedObjectError(path: string, op: TQueryPathOp): DbError {
  return pathError(
    path,
    `Cannot ${OP_VERB[op]} "${path}" — nested object; use one of its leaf fields`,
    fieldReason("FIELD_NESTED_OBJECT", path, op),
  );
}

/**
 * The rejection of a navigation path in a non-predicate position. A filter
 * names the predicate that expresses it: `ticket.status` →
 * `{ ticket: { $some: { status: … } } }`.
 */
function navPathMessage(
  path: string,
  verb: string,
  op: TQueryPathOp,
  parent: string | undefined,
): string {
  const base = `Cannot ${verb} "${path}" — navigation path`;
  if (op !== "filter") return base;
  const nav = parent ?? path;
  const inner = parent === undefined ? "…" : `{ ${path.slice(parent.length + 1)}: … }`;
  return `${base}; use { ${nav}: { $some: ${inner} } }`;
}

/**
 * A `relation` filter entry: the adapter must render predicates in this
 * mode, the table must be wired to its related tables (a `DbSpace`), and
 * each operand is guarded by the related table (depth / count caps, the
 * related table's own path rules) — see `TRelationFilterHost.guard`.
 */
function guardRelationRef(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  ref: TFilterRef,
  state: TRelGuardState,
): void {
  const path = state.path ? `${state.path}.${ref.path}` : ref.path;
  const mode = state.write ? "write" : "read";
  if (!adapter.supportsRelationFilters(mode)) {
    throw new DbError("REL_FILTER_NOT_SUPPORTED", [
      {
        path,
        message: `Relational predicates ($some / $none) are not supported by this adapter${state.write ? " in mutation filters" : ""}`,
      },
    ]);
  }
  if (!meta.relationFilters) {
    throw new DbError("REL_FILTER_NOT_SUPPORTED", [
      {
        path,
        message: `Relational predicate on "${path}" needs the table to come from a DbSpace (no table resolver)`,
      },
    ]);
  }
  for (const { op, filter } of ref.relation ?? []) {
    meta.relationFilters.guard(ref.path, op, filter, state);
  }
}

/**
 * Core backstop for every read / aggregate / mutation-filter entry point:
 * each referenced path (see {@link collectQueryPaths}) must exist on THIS
 * adapter with the physical capability the position needs (see
 * {@link guardPath}). Adapters may therefore assume every path they receive
 * is physical.
 *
 * Entry shapes are the caller's to normalize first (`normalizeComputedSelect`
 * — {@link guardQuery} / {@link guardAggregate} do).
 *
 * In aggregate mode (`aggregate = true`) `$select` computed entries have
 * their `$field` checked (aggregates as `aggregate`, calendar buckets as
 * `bucket`), `$groupBy` fields are checked, and computed aliases (`$as` or
 * the default) are exempt in `$sort` / `$having`.
 *
 * Then every filter comparison value must be able to denote its field's
 * declared type (`guardFilterValues`) — after the paths, so
 * an unknown or unfilterable field keeps its own rejection.
 *
 * Returns the collected refs so callers can run further structural rules
 * (see {@link checkHavingKeys}) without walking the query again.
 */
export function guardPaths(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  query: TGuardedQuery | undefined,
  aggregate = false,
  state?: TRelGuardState,
): TQueryPathRefs | undefined {
  if (!query) {
    return undefined;
  }
  const refs = collectQueryPaths(query, aggregate);
  if (refs.unsupportedOperator !== undefined) {
    throw pathError(
      refs.unsupportedOperator,
      unsupportedOperatorMessage(refs.unsupportedOperator),
      INVALID,
    );
  }
  let relState = state;
  for (const ref of refs.filter) {
    guardPath(meta, adapter, ref.path, "filter", ref.predicate, ref.nullTest, ref.ops);
    if (ref.predicate === "relation") {
      guardRelationRef(meta, adapter, ref, (relState ??= relGuardState()));
    }
  }
  for (const path of refs.sort) guardPath(meta, adapter, path, "sort");
  const excludes = isExclusionProjection(query.controls?.$select);
  for (const path of refs.select) {
    guardPath(meta, adapter, excludes ? meta.excludedPath(path) : path, "select");
  }
  for (const path of refs.aggregate) guardPath(meta, adapter, path, "aggregate");
  for (const path of refs.bucket) guardPath(meta, adapter, path, "bucket");
  for (const path of refs.groupBy) guardPath(meta, adapter, path, "groupBy");
  for (const path of refs.having) guardPath(meta, adapter, path, "having");
  guardFilterValues(meta, query.filter);
  return refs;
}

/**
 * Shared read-path guard: filter + $sort encryption checks, the `$select`
 * normalizer (a calendar bucket is invalid outside a grouped query), then
 * the path guard.
 */
export function guardQuery(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  query: TGuardedQuery | undefined,
  state?: TRelGuardState,
): void {
  if (!query) {
    return;
  }
  // A two-level aggregate is `aggregate()`'s only: a read that ignored `$from`
  // would run its root controls against the table.
  if (query.controls?.$from !== undefined) {
    throw pathError("$from", "$from is only valid in an aggregate query", INVALID);
  }
  guardPage(query.controls);
  guardWith(query.controls?.$with);
  guardFilter(meta, adapter, query.filter);
  guardSort(meta, query.controls?.$sort);
  resolveComputedSelect(query.controls, meta, false);
  guardPaths(meta, adapter, query, false, state);
}

/**
 * `$having` is a post-aggregation filter, so a key is either a computed
 * alias (aggregate or calendar bucket — already exempt in
 * {@link collectQueryPaths}) or a `$groupBy` field (exact logical-path
 * match: `metadata.clicks` grouped stays valid). Any other key — a real but non-grouped column included — is
 * rejected here, once, for SDK and HTTP callers alike, instead of by the
 * engine (PostgreSQL / MySQL error, SQLite tolerance, Mongo `[]`). Returns
 * the first offending key as an error entry (`path` = the bare key, as the
 * `Unknown field` rejection uses); `undefined` when every key is valid.
 */
export function checkHavingKeys(
  refs: TQueryPathRefs,
): { path: string; message: string } | undefined {
  return ungroupedKey("$having", refs.having, refs.groupBy);
}

/**
 * {@link checkHavingKeys} for the `$sort` of a grouped query: the groups are
 * ordered by a computed alias or a `$groupBy` field — any other column has no
 * one value per group. `undefined` for a query that is not grouped.
 */
export function checkSortKeys(refs: TQueryPathRefs): { path: string; message: string } | undefined {
  return refs.aggregateMode ? ungroupedKey("$sort", refs.sortKeys, refs.groupBy) : undefined;
}

/** The first of `keys` (computed aliases left out) that is not in `groupBy`, as an error entry. */
function ungroupedKey(
  control: "$having" | "$sort",
  keys: readonly string[],
  groupBy: readonly string[],
): { path: string; message: string } | undefined {
  const path = keys.find((key) => !groupBy.includes(key));
  return path === undefined
    ? undefined
    : {
        path,
        message: `${control} key "${path}" must be an aggregate alias or a $groupBy field`,
      };
}

/**
 * Aggregate-path guard: $groupBy / $select / $having encryption refs + filter
 * + $sort, then the path guard, then the adapter's aggregate functions
 * (`AGG_FN_NOT_SUPPORTED`) and calendar-bucket units
 * (`BUCKET_NOT_SUPPORTED`), then the `$having` and `$sort` key rules
 * ({@link checkHavingKeys}, {@link checkSortKeys} — after the path guard so an
 * unknown key still reads `Unknown field`), then the `$having` values (`guardHavingValues`).
 *
 * `resolved` is the query's normalized computed `$select`
 * (`resolveComputedSelect`) when the caller already ran it (resolved here
 * otherwise).
 */
export function guardAggregate(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  query: AggregateQuery,
  resolved?: TComputedSelect,
): void {
  const computed = resolved ?? resolveComputedSelect(query.controls, meta, true);
  const { buckets } = computed;
  const controls = query.controls;
  guardPage(controls);
  guardFilter(meta, adapter, query.filter as FilterExpr | undefined);
  // Capabilities and shapes of conditional aggregates / field lists first:
  // the path guard below then meets only conditions it may gate.
  const wheres = guardAggregateEntries(adapter, controls.$select);
  for (const where of wheres) guardFilter(meta, adapter, where);
  if (meta.encryptedFields.size > 0) {
    for (const field of controls.$groupBy ?? []) {
      if (isEncryptedRef(meta, field)) {
        throw encryptedRefError("ENC_FIELD_AGG", field, "group by");
      }
    }
    if (controls.$select) {
      // Every computed entry (aggregate, first / last, expression or calendar
      // bucket) names its sources: `$field`, or the operands of an expression.
      for (const item of controls.$select as unknown[]) {
        for (const field of entryFields(item)) {
          if (isEncryptedRef(meta, field)) {
            throw encryptedRefError("ENC_FIELD_AGG", field, "aggregate over");
          }
        }
      }
    }
    for (const key of rowOrderKeys(controls.$rowOrder)) {
      if (isEncryptedRef(meta, key)) {
        throw encryptedRefError("ENC_FIELD_SORT", key, "sort by");
      }
    }
    if (controls.$having) {
      guardFilter(meta, adapter, controls.$having, "ENC_FIELD_AGG");
    }
  }
  guardSort(meta, controls.$sort);
  const refs = guardPaths(meta, adapter, query as TGuardedQuery, true);
  for (const where of wheres) guardFilterValues(meta, where);
  guardAggregateFns(adapter, controls.$select, (name) => meta.descriptorByPath.get(name));
  guardAggregateExpressions(adapter, controls.$select);
  checkAggregateExprs(meta, query, computed.exprs, computed.rowOrder);
  guardBucketUnits(adapter, buckets);
  const ungrouped = refs && (checkHavingKeys(refs) ?? checkSortKeys(refs));
  if (ungrouped) {
    throw new DbError("INVALID_QUERY", [ungrouped]);
  }
  guardHavingOperators(controls.$having);
  guardHavingValues(meta, controls);
}

/**
 * The per-entry rules of conditional aggregates (`$where`) and
 * `countDistinct` field lists, before the path guard:
 *
 * - a `$where` needs `supportsConditionalAggregates()` (`AGG_WHERE_NOT_SUPPORTED`),
 *   a field list `supportsDistinctFieldLists()` (`AGG_FIELD_LIST_NOT_SUPPORTED`);
 * - `first` / `last` take no `$where` (`INVALID_QUERY`);
 * - a `$where` holds no relational predicate (`$some` / `$none`) and no
 *   `$geoWithin` (`INVALID_QUERY`) — it is a condition on the row's own
 *   columns.
 *
 * Returns the conditions (`$where` filters) of the `$select`, in order.
 *
 * @internal Also run for the outer level of a two-level aggregate.
 */
export function guardAggregateEntries(adapter: BaseDbAdapter, select: unknown): FilterExpr[] {
  const wheres: FilterExpr[] = [];
  if (!Array.isArray(select)) return wheres;
  for (const item of select as unknown[]) {
    if (!isAggregateExpr(item) && !isAggregateOfExpr(item)) continue;
    const alias = resolveAlias(item);
    if (
      isAggregateExpr(item) &&
      Array.isArray(item.$field) &&
      !adapter.supportsDistinctFieldLists()
    ) {
      throw new DbError("AGG_FIELD_LIST_NOT_SUPPORTED", [
        {
          path: "$select",
          message: `countDistinct over several fields ("${alias}") is not supported by this adapter`,
        },
      ]);
    }
    if (item.$where === undefined) continue;
    if (!adapter.supportsConditionalAggregates()) {
      throw new DbError("AGG_WHERE_NOT_SUPPORTED", [
        {
          path: "$select",
          message: `Conditional aggregates ($where on "${alias}") are not supported by this adapter`,
        },
      ]);
    }
    if (item.$fn === "first" || item.$fn === "last") {
      throw new DbError("INVALID_QUERY", [
        {
          path: "$select",
          message: `${item.$fn}() takes no $where ("${alias}") — narrow the rows with the query filter`,
        },
      ]);
    }
    const unsupported = whereOperatorProblem(item.$where);
    if (unsupported) {
      throw new DbError("INVALID_QUERY", [
        { path: "$select", message: `$where of "${alias}": ${unsupported}` },
      ]);
    }
    wheres.push(item.$where as FilterExpr);
  }
  return wheres;
}

/**
 * The adapter rules of the OUTER level of a two-level aggregate,
 * after uniqu's `resolveNested` resolved it against the inner
 * columns: conditions and field lists ({@link guardAggregateEntries}), the
 * adapter's aggregate functions and arithmetic, its calendar-bucket units,
 * and a `$having` without relational predicates or `$geoWithin` (it names
 * result columns). The conditions take the filter's shape and pattern rules
 * ({@link guardColumnCondition}): a `$where` over the inner `columns`, the
 * `$having` over the outer result columns.
 *
 * @internal
 */
export function guardNestedOuter(
  meta: TableMetadata,
  adapter: BaseDbAdapter,
  controls: { $select?: unknown; $having?: unknown; $limit?: unknown; $skip?: unknown },
  resolution: { outer: { buckets: readonly ResolvedBucket[] } },
  columns: ReadonlyMap<string, TColumnSource>,
): void {
  const wheres = guardAggregateEntries(adapter, controls.$select);
  guardAggregateFns(
    adapter,
    controls.$select as AggregateQuery["controls"]["$select"],
    (name) => columns.get(name)?.fd,
  );
  guardAggregateExpressions(adapter, controls.$select as AggregateQuery["controls"]["$select"]);
  guardPage(controls);
  guardHavingOperators(controls.$having);
  const columnOf = (name: string) => columns.get(name);
  for (const where of wheres) guardColumnCondition(meta, where, columnOf);
  guardColumnCondition(meta, controls.$having, resultColumns(controls.$select, columnOf));
  const buckets = resolution.outer.buckets;
  if (buckets.length > 0 && adapter.calendarBucketUnits().size === 0) {
    throw new DbError("BUCKET_NOT_SUPPORTED", [
      { path: "$select", message: DB_ERROR_MESSAGES.BUCKET_NOT_SUPPORTED },
    ]);
  }
  guardBucketUnits(adapter, buckets);
}

/** A `$having` names result columns: it takes no relational predicate and no `$geoWithin`. */
function guardHavingOperators(having: unknown): void {
  const problem = whereOperatorProblem(having);
  if (problem) throw invalidQuery("$having", problem);
}

/** Why a `$where` cannot run — a relational predicate or `$geoWithin` — or `undefined`. */
function whereOperatorProblem(where: unknown): string | undefined {
  if (!isPlainObject(where)) return undefined;
  for (const [key, value] of Object.entries(where)) {
    if (key === "$and" || key === "$or") {
      if (!Array.isArray(value)) continue;
      for (const child of value) {
        const problem = whereOperatorProblem(child);
        if (problem) return problem;
      }
      continue;
    }
    if (key === "$not") {
      const problem = whereOperatorProblem(value);
      if (problem) return problem;
      continue;
    }
    if (hasRelationOp(value)) {
      return `relational predicates ($some / $none) are not supported in a condition — "${key}"`;
    }
    if (isPlainObject(value) && "$geoWithin" in value) {
      return `$geoWithin is not supported in a condition — "${key}"`;
    }
  }
  return undefined;
}

/**
 * Rejects an arithmetic `$select` entry (`{ $expr }`, `{ $fn, $expr }`) on an
 * adapter whose `supportsAggregateExpressions()` is false with
 * `AGG_EXPR_NOT_SUPPORTED`, before anything is translated.
 */
function guardAggregateExpressions(
  adapter: BaseDbAdapter,
  select: AggregateQuery["controls"]["$select"],
) {
  if (!Array.isArray(select) || adapter.supportsAggregateExpressions()) return;
  for (const item of select as unknown[]) {
    if (isAggregateOfExpr(item) || isSelectArithExpr(item)) {
      throw aggregateExpressionsNotSupported();
    }
  }
}

/**
 * Rejects an aggregate whose (known — the normalizer checked the name)
 * function this adapter does not render (`aggregateFns()`) with
 * `AGG_FN_NOT_SUPPORTED`, before anything is translated — an adapter written
 * before a function existed never receives it. A `sum` / `avg` of a
 * `@db.mongo.timeseries` table's time (`fdOf` names a source's field) is an
 * `INVALID_QUERY`.
 */
function guardAggregateFns(
  adapter: BaseDbAdapter,
  select: AggregateQuery["controls"]["$select"],
  fdOf: (name: string) => TDbFieldMeta | undefined,
) {
  if (!select) return;
  const fns = adapter.aggregateFns();
  for (const item of select) {
    if (
      isAggregateExpr(item) &&
      (item.$fn === "sum" || item.$fn === "avg") &&
      holdsSeriesTime(fdOf(item.$field as string))
    ) {
      throw invalidQuery("$select", seriesTimeSumMessage(item.$fn, item.$field as string));
    }
    if (isAggregateExpr(item) && !fns.has(item.$fn)) {
      throw new DbError("AGG_FN_NOT_SUPPORTED", [
        {
          path: "$select",
          message: `Aggregate function "${item.$fn}" is not supported by this adapter`,
        },
      ]);
    }
  }
}

/**
 * Rejects a calendar bucket whose unit this adapter cannot group by
 * (`calendarBucketUnits()`; an adapter with none was already answered per
 * source by `bucketSourceVerdict`) with `BUCKET_NOT_SUPPORTED`,
 * before anything is translated — third-party adapters get a clean 400,
 * never an engine error or a silent fallback.
 */
function guardBucketUnits(adapter: BaseDbAdapter, buckets: readonly ResolvedBucket[]): void {
  const units = adapter.calendarBucketUnits();
  for (const b of buckets) {
    if (!units.has(b.unit)) {
      throw new DbError("BUCKET_NOT_SUPPORTED", [
        {
          path: "$select",
          message: `Calendar bucket "${b.unit}" is not supported by this adapter`,
        },
      ]);
    }
  }
}

import {
  resolveBuckets,
  type ResolvedBucket,
  type ResolvedRowOrderKey,
  type ResolvedSelectExpr,
} from "@uniqu/core";

import { DbError } from "../db-error";
import { SUPPORTED_AGGREGATE_FNS } from "./aggregate-fns";
import type { TDbFieldMeta } from "../types";

/**
 * A calendar bucket as adapters receive it (`controls.$select.buckets`): the
 * normalized uniqu bucket (canonical zone, week start, alias) whose `field` is
 * the PHYSICAL column / document path, plus the source field's descriptor —
 * dialects read the storage kind from `fd` (since 0.1.132).
 */
export type TResolvedBucket = ResolvedBucket & {
  /** Physical column (relational) or document path (nested-object adapters). */
  field: string;
  /** Descriptor of the source field (a `number.timestamp` leaf). */
  fd: TDbFieldMeta;
};

/**
 * The names a bucket alias must not shadow: `TableMetadata` provides them, and
 * moost-db's HTTP gate assembles the same set from its readable and capability
 * index, so both layers resolve against the same names.
 */
export interface TBucketFieldSource {
  /** Every logical path of the table type (nested parents and navigation fields included). */
  flatMap: ReadonlyMap<string, unknown>;
  /** Every field descriptor's `physicalName` — reserved too. */
  physicalNames: ReadonlySet<string>;
  navFields: ReadonlySet<string>;
}

/**
 * The one normalizer of `$select` computed entries — uniqu's
 * `resolveBuckets` (entry shapes, unit, time zone canonicalization, week
 * start, alias syntax and uniqueness, "grouped queries only", "must also
 * appear in $groupBy", string `$groupBy` entries) with the table's names as
 * the collision set: a bucket alias may not equal a logical path, a physical
 * column or a navigation field, so a label is never reverse-mapped as a
 * column. Aggregate entries are checked against `SUPPORTED_AGGREGATE_FNS`
 * (and `'*'` is `count`'s only); whether the adapter renders a function is
 * `guardAggregate`'s (`aggregateFns()` → `AGG_FN_NOT_SUPPORTED`).
 *
 * Which layer validates what:
 * - **Shapes** (this normalizer) run FIRST at every entry point — the core's
 *   read path (`guardQuery`), its aggregate path (`AtscriptDbReadable.aggregate`,
 *   which hands the result on to `guardAggregate` and the field mapper), and
 *   moost-db's HTTP gate — so both layers answer with the same wording.
 *   Everything downstream (`collectQueryPaths`, the field mappers,
 *   `UniquSelect`, adapters) assumes normalized input and does not re-check.
 * - **The source field** (encryption, JSON ancestor, timestamp type,
 *   physical filterability, strict-mode dimension, an adapter with calendar
 *   buckets) is `bucketSourceVerdict` — ONE function, called by the path
 *   guard (`guardPath` op `bucket`) and by moost-db's capability index, so
 *   `/meta.fields[P].bucketable` and the core cannot disagree.
 * - **The unit** (`calendarBucketUnits()` lacks it) is `guardAggregate`'s
 *   (`BUCKET_NOT_SUPPORTED`); SQL builders only re-assert the inlined
 *   literals (defense in depth).
 *
 * `aggregate` defaults to "`$groupBy` is non-empty".
 *
 * @throws DbError `INVALID_QUERY` carrying every issue (`path` `$select` / `$groupBy`).
 */
export function normalizeComputedSelect(
  controls: { $select?: unknown; $groupBy?: unknown; $rowOrder?: unknown } | undefined,
  fields: TBucketFieldSource,
  aggregate?: boolean,
): ResolvedBucket[] {
  return resolveComputedSelect(controls, fields, aggregate).buckets;
}

/**
 * Everything {@link normalizeComputedSelect} resolves: the calendar buckets,
 * the arithmetic entries (`exprs`: row-level first, then group-level in
 * dependency order — logical names) and the `$rowOrder` keys of `first()` /
 * `last()` (`rowOrder`, as given — the primary key is appended by the
 * mapper). The same normalizer, also covering uniqu's expression and
 * `$rowOrder` rules.
 *
 * @throws DbError `INVALID_QUERY` carrying every issue (`path` `$select` / `$groupBy` / `$rowOrder`).
 * @since 0.1.148
 */
export function resolveComputedSelect(
  controls: { $select?: unknown; $groupBy?: unknown; $rowOrder?: unknown } | undefined,
  fields: TBucketFieldSource,
  aggregate?: boolean,
): TComputedSelect {
  // Nothing to resolve (every plain read): uniqu would answer exactly this.
  if (!hasComputedSelect(controls)) return { buckets: [], exprs: [], rowOrder: undefined };
  // `_id` is the document id of grouped output on document stores (MongoDB's
  // `$group` key): every adapter rejects it as a computed alias, so they agree.
  const select = controls?.$select;
  const idIssues: Array<{ path: string; message: string }> = [];
  if (Array.isArray(select)) {
    for (const entry of select) {
      if (entry && typeof entry === "object" && (entry as { $as?: unknown }).$as === "_id") {
        idIssues.push({
          path: "$select",
          message: 'Alias "_id" is reserved — pick another alias for this $select entry',
        });
      }
    }
  }
  const res = resolveBuckets(controls, {
    aggregate,
    fns: SUPPORTED_AGGREGATE_FNS,
    isField: tableNamePredicate(fields),
  });
  if (!res.ok || idIssues.length > 0) {
    throw new DbError("INVALID_QUERY", [...idIssues, ...(res.ok ? [] : res.issues)]);
  }
  return { buckets: res.buckets, exprs: res.exprs, rowOrder: res.rowOrder };
}

/**
 * Whether `controls` hold anything {@link resolveComputedSelect} resolves or
 * refuses: a `$select` entry that is not a field name, a `$groupBy` or a
 * `$rowOrder`. Without one, uniqu's resolver reports no issue (field names
 * only collect; `$nulls` without `$rowOrder` is not judged) and resolves no
 * bucket, expression or row order — whatever `aggregate` says.
 */
export function hasComputedSelect(
  controls: { $select?: unknown; $groupBy?: unknown; $rowOrder?: unknown } | undefined,
): boolean {
  if (!controls) return false;
  if (controls.$groupBy !== undefined || controls.$rowOrder !== undefined) return true;
  const select = controls.$select;
  if (!Array.isArray(select)) return false;
  // An index loop, not `some`: a hole (sparse array) is no field name either.
  for (let i = 0; i < select.length; i++) {
    if (typeof select[i] !== "string") return true;
  }
  return false;
}

/** The names a computed alias may not shadow on this table (uniqu's `isField`). */
export function tableNamePredicate(fields: TBucketFieldSource): (name: string) => boolean {
  return (name) =>
    fields.flatMap.has(name) || fields.navFields.has(name) || fields.physicalNames.has(name);
}

/** The normalized computed `$select` entries of a grouped query — see {@link resolveComputedSelect}. */
export interface TComputedSelect {
  buckets: ResolvedBucket[];
  exprs: ResolvedSelectExpr[];
  rowOrder?: ResolvedRowOrderKey[];
}

/**
 * @deprecated since 0.1.136 — renamed {@link normalizeComputedSelect} (it
 * normalizes every computed `$select` entry, aggregates included).
 */
export const resolveCalendarBuckets = normalizeComputedSelect;

/**
 * Whether a field's TYPE allows it to be the source of a calendar bucket: a
 * `number` / `integer` leaf carrying the `timestamp` tag
 * (`number.timestamp`, `.created`, `.updated`) that is not
 * `@db.encrypted`. The type is the declaration — no annotation opts a field
 * in.
 *
 * @deprecated since 0.1.133 — the type rule alone; use `bucketSourceVerdict`,
 * the full bucket-source rule the core and moost-db apply.
 */
export function isBucketableField(fd: TDbFieldMeta): boolean {
  if (fd.encrypted) return false;
  if (fd.designType !== "number" && fd.designType !== "integer") return false;
  const tags = (fd.type?.type as { tags?: ReadonlySet<string> } | undefined)?.tags;
  return tags?.has("timestamp") === true;
}

/**
 * Whether a field holds a JSON value — a `@db.json` object / JSON-stored
 * column or an array. The members of `TableMetadata.jsonValueParents` (and
 * moost-db's equivalent set) — see {@link jsonValueAncestor}.
 */
export function isJsonValueField(fd: TDbFieldMeta): boolean {
  return fd.storage === "json" || fd.designType === "json" || fd.designType === "array";
}

/**
 * The outermost ancestor of `path` in `jsonValueParents` (the paths of the
 * {@link isJsonValueField} descriptors), or `undefined`. A timestamp inside a
 * JSON value is never a bucket source — relational adapters cannot address
 * it and nested-object adapters (which can) must not diverge from them.
 */
export function jsonValueAncestor(
  path: string,
  jsonValueParents: ReadonlySet<string>,
): string | undefined {
  if (jsonValueParents.size === 0) return undefined;
  let pos = path.indexOf(".");
  while (pos !== -1) {
    const ancestor = path.slice(0, pos);
    if (jsonValueParents.has(ancestor)) return ancestor;
    pos = path.indexOf(".", pos + 1);
  }
  return undefined;
}

import type {
  FilterExpr,
  FilterVisitor,
  RelationOp,
  ResolvedRelationFilter,
  TDbCollation,
} from "@atscript/db";
import {
  andFilters,
  containsRelationFilter,
  DbError,
  INTEGER_REGEX_OP,
  isResolvedRelationFilter,
  walkFilter,
} from "@atscript/db";
import { BSONRegExp, type Document, type Filter } from "mongodb";

import { correlate } from "./lookup-join";
import {
  collatedValue,
  holdsPattern,
  type TMongoComparison,
  type TMongoFieldCollation,
} from "./mongo-collation";
import { fieldCompareExpr, integerRegexExpr, parseRegexString } from "./mongo-view-expr";

/**
 * Earth radius in meters used by MongoDB's `$centerSphere` radians conversion
 * (Mongo documents dividing by 6378.1 km).
 */
const EARTH_RADIUS_M = 6_378_100;

/** A filter no document matches; the server answers it without a scan. */
const NO_ROWS: Filter<any> = { _id: { $in: [] } };

/** The stage cutting a pipeline to `limit` rows (MongoDB refuses `{ $limit: 0 }`). */
export function limitStage(limit: number): Document {
  return limit === 0 ? { $match: NO_ROWS } : { $limit: limit };
}

/** Operators that order the field against their operand. */
const RANGE_OPS = new Set(["$gt", "$gte", "$lt", "$lte"]);

const mongoVisitor: FilterVisitor<Filter<any>> = {
  comparison(field: string, op: string, value: unknown): Filter<any> {
    // (a client with `ignoreUndefined` would drop the condition)
    if (value === undefined) value = null;
    if (op === "$eq") {
      return { [field]: value };
    }
    if (RANGE_OPS.has(op) && value === null) {
      // Nothing orders against null, as in SQL — natively `$gte` / `$lte: null` match null / missing
      return NO_ROWS;
    }
    if (op === "$exists") {
      // `$exists` = "holds a value" (a stored null counts as absent, as in SQL) —
      // native `$exists` is key presence. See docs/api/queries.md.
      return value ? { [field]: { $ne: null } } : { [field]: null };
    }
    if (op === "$regex") {
      const { pattern, flags } = parseRegexString(value);
      return flags
        ? { [field]: { $regex: pattern, $options: flags } }
        : { [field]: { $regex: pattern } };
    }
    if (op === INTEGER_REGEX_OP) {
      // A pattern over the DECIMAL TEXT of an integer field.
      return { $expr: integerRegexExpr(`$${field}`, value) };
    }
    if (op === "$geoWithin") {
      // Circle predicate (core-validated shape: { center: [lng, lat], radius: meters }).
      // $centerSphere takes radians — meters / earth radius. Works without an index.
      const { center, radius } = value as { center: [number, number]; radius: number };
      return { [field]: { $geoWithin: { $centerSphere: [center, radius / EARTH_RADIUS_M] } } };
    }
    return { [field]: { [op]: value } };
  },
  and(children: Array<Filter<any>>): Filter<any> {
    if (children.length === 0) {
      return {};
    }
    if (children.length === 1) {
      return children[0];
    }
    return { $and: children };
  },
  or(children: Array<Filter<any>>): Filter<any> {
    if (children.length === 0) {
      return { _impossible: true };
    }
    if (children.length === 1) {
      return children[0];
    }
    return { $or: children };
  },
  not(child: Filter<any>): Document {
    return { $nor: [child] };
  },
  relation(field: string, op: RelationOp): Filter<any> {
    // A predicate needs `$lookup` stages — only `buildMongoQuery` renders it.
    throw new DbError("REL_FILTER_NOT_SUPPORTED", [
      {
        path: field,
        message: `Relational predicate "${op}" on "${field}" reached a plain MongoDB filter — it needs an aggregation pipeline (buildMongoQuery)`,
      },
    ]);
  },
};

/** A `{ $field: path }` comparison operand (a field-to-field comparison). */
function isFieldOperand(value: unknown): value is { $field: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { $field?: unknown }).$field === "string"
  );
}

/**
 * `visitor` plus field-to-field comparisons (`{ $field }` operands →
 * `$expr`), null-guarded like SQL ({@link fieldCompareExpr}). `operand` renders
 * a field of such a comparison.
 */
function fieldOperandVisitor(
  visitor: FilterVisitor<Filter<any>>,
  operand: (path: string) => unknown,
): FilterVisitor<Filter<any>> {
  return {
    ...visitor,
    comparison(field, op, value) {
      return isFieldOperand(value)
        ? { $expr: fieldCompareExpr(op, operand(field), operand(value.$field)) }
        : visitor.comparison(field, op, value);
    },
  };
}

/**
 * Translates a generic {@link FilterExpr} into a MongoDB-compatible
 * {@link Filter} document.
 *
 * MongoDB's query language is nearly identical to the `FilterExpr` structure,
 * so this is largely a structural pass-through via the `walkFilter` visitor.
 * `fieldOperands` (view predicates only — `translateQueryTree` output) turns
 * `{ $field: path }` operands into field-to-field `$expr` comparisons, each
 * field rendered by it; a request filter never gets that reading.
 *
 * Predicate-free filters only: a relational predicate (`$some` / `$none`)
 * throws `REL_FILTER_NOT_SUPPORTED` — render those with
 * {@link buildMongoQuery} / {@link mongoFilterStages}.
 */
export function buildMongoFilter(
  filter: FilterExpr,
  {
    fieldOperands,
    collation,
    operation,
  }: { fieldOperands?: (path: string) => unknown } & TMongoFilterOptions = {},
): Filter<any> {
  if (!filter || Object.keys(filter).length === 0) {
    return {};
  }
  // (a refused range of a view predicate would fail the sync, after the old view is dropped)
  const exactRanges = fieldOperands !== undefined;
  const visitor = collation ? collatedVisitor({ collation, operation, exactRanges }) : mongoVisitor;
  return (
    walkFilter(filter, fieldOperands ? fieldOperandVisitor(visitor, fieldOperands) : visitor) ?? {}
  );
}

// ── Per-field collation, rendered explicitly ────────────────────────────────

export type { TMongoFieldCollation } from "./mongo-collation";

/** Options of {@link buildMongoQuery} / {@link mongoFilterStages}. */
export interface TMongoFilterOptions {
  /**
   * The source's per-field collation, for an operation that runs WITHOUT an
   * operation-wide `collation`: a pipeline with relational predicates (it
   * would govern every `$lookup` too — join keys and the related table's
   * fields), a grouped query (it would merge the group keys), a read of a view
   * (the server refuses one). A `'nocase'` field's comparisons are rendered
   * explicitly instead: `$eq` / `$ne` / `$in` / `$nin` on string values become
   * anchored, escaped case-insensitive regular expressions. Range operators on
   * a string value and every string comparison on a `'unicode'` field cannot be
   * rendered faithfully and throw ({@link collatedValue}).
   *
   * Omitted: the source's own fields compare as the operation does. Predicate
   * operands always use the RELATED table's collation (read from its adapter).
   */
  collation?: TMongoFieldCollation;
  /**
   * The collation the operation DOES run with, for a predicate-free filter: it
   * compares every string of the filter, so an equality on a field that
   * ignores less (a byte-wise one beside a `'nocase'` one, a `'nocase'` one
   * beside a `'unicode'` one) gets the field's own, exact pattern next to the
   * value. A string range on such a field orders by the operation's collation.
   */
  operation?: TDbCollation;
}

/** {@link mongoVisitor} comparing each field by its own collation ({@link collatedValue}). */
function collatedVisitor(
  comparison: TMongoComparison,
  relational = false,
): FilterVisitor<Filter<any>> {
  return {
    ...mongoVisitor,
    comparison(field, op, value) {
      const own = collatedValue({ field, op, value }, comparison, relational);
      if (!own) return mongoVisitor.comparison(field, op, value);
      if (!own.narrows) {
        // (`$eq` and `$ne` would compare with the pattern itself)
        if (op === "$eq") return { [field]: own.value };
        return { [field]: { [op === "$ne" ? "$not" : op]: own.value } };
      }
      const list = op === "$in" || op === "$nin";
      // (the plain value beside its pattern: an index is searched by it)
      const exact = {
        $and: [
          mongoVisitor.comparison(field, list ? "$in" : "$eq", value),
          list ? among(field, own.value as unknown[]) : equals(field, own.value),
        ],
      };
      return op === "$ne" || op === "$nin" ? { $nor: [exact] } : exact;
    },
  };
}

/** `field` equals `value`, whose strings are patterns — a value stored whole part by part. */
function equals(field: string, value: unknown): Filter<any> {
  if (value instanceof BSONRegExp || !holdsPattern(value)) return { [field]: value };
  const parts = Object.entries(value as object);
  return { $and: parts.map(([key, part]) => equals(`${field}.${key}`, part)) };
}

/** `field` equals one of `values` ({@link equals}). */
function among(field: string, values: readonly unknown[]): Filter<any> {
  const inParts = values.filter((v) => !(v instanceof BSONRegExp) && holdsPattern(v));
  // (negated twice, which the planner does not take index bounds from: as `$in`, the long pattern
  // would be a reason to walk the whole index of the field, testing it on every key)
  const whole = { $nor: [{ [field]: { $nin: values.filter((v) => !inParts.includes(v)) } }] };
  return inParts.length === 0 ? whole : { $or: [whole, ...inParts.map((v) => equals(field, v))] };
}

/**
 * The per-field collation of a table, read from its (Mongo) adapter's
 * `fieldCollation` — what a relational-predicate pipeline renders `'nocase'`
 * fields with ({@link TMongoFilterOptions.collation}).
 */
export function collationOfAdapter(adapter: unknown): TMongoFieldCollation | undefined {
  const source = adapter as {
    fieldCollation?(field: string): TDbCollation | undefined;
    collatedPath?(field: string): string;
  };
  if (typeof source?.fieldCollation !== "function") return undefined;
  return Object.assign((field: string) => source.fieldCollation!(field), {
    logicalPath: (field: string) => source.collatedPath?.(field) ?? field,
  });
}

// ── Relational predicates ($some / $none) ─────────────────────────────────────

/**
 * Prefix of the temporary fields predicate lookups write (`<prefix><n>`) —
 * long and specific so it cannot plausibly collide with a stored field; the
 * fields are dropped with `$unset` before any row leaves the pipeline.
 */
export const REL_FILTER_TEMP_PREFIX = "__atscript_rf_";

/**
 * A filter rendered for an aggregation pipeline — what
 * {@link buildMongoQuery} returns. Stage order: `$match: pre` (when set),
 * the `lookups`, `$match: match` (when non-empty), `$unset: temp`
 * ({@link mongoFilterStages} assembles them).
 */
export interface TMongoFilterPlan {
  /** The predicate-free top-level conjuncts — matched BEFORE the lookups, so they run only for surviving documents. */
  pre?: Filter<any>;
  /** One `$lookup` per relational predicate, each writing a temporary array field (at most one element). */
  lookups: Document[];
  /** The rest of the filter, predicates read as `{ <temp>: { $ne: [] } }` (`$some`) / `{ <temp>: { $size: 0 } }` (`$none`). */
  match: Filter<any>;
  /** The temporary fields the lookups add ({@link REL_FILTER_TEMP_PREFIX}`<n>`, dropped with `$unset`). */
  temp: string[];
}

/** Splits a filter's top-level conjuncts (keys, `$and` members) by whether they hold a predicate. */
function splitConjuncts(filter: FilterExpr, pre: FilterExpr[], post: FilterExpr[]): void {
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" && Array.isArray(value)) {
      for (const child of value as FilterExpr[]) splitConjuncts(child, pre, post);
      continue;
    }
    const part = { [key]: value } as FilterExpr;
    (containsRelationFilter(part) ? post : pre).push(part);
  }
}

function isEmptyFilter(filter: Filter<any> | undefined): boolean {
  return !filter || Object.keys(filter).length === 0;
}

function malformed(field: string, message: string): DbError {
  return new DbError("REL_FILTER_NOT_SUPPORTED", [{ path: field, message }]);
}

/** A per-query renderer: one temp-field / variable counter shared by every nesting level. */
function createPredicateRenderer() {
  let seq = 0;

  /**
   * `collation`: the per-field collation of the table `filter` reads;
   * `relational`: it holds a predicate, or is one's operand.
   */
  const level = (
    filter: FilterExpr | undefined,
    collation: TMongoFieldCollation | undefined,
    relational = true,
  ): TMongoFilterPlan => {
    const preParts: FilterExpr[] = [];
    const postParts: FilterExpr[] = [];
    if (filter) splitConjuncts(filter, preParts, postParts);
    const lookups: Document[] = [];
    const temp: string[] = [];
    const base = collation ? collatedVisitor({ collation }, relational) : mongoVisitor;
    const visitor: FilterVisitor<Filter<any>> = {
      ...base,
      relation(field, op, operand) {
        if (!isResolvedRelationFilter(operand)) {
          throw malformed(
            field,
            `Relational predicate "${op}" on "${field}" was not resolved by the table — query through the table API`,
          );
        }
        const n = seq++;
        const as = `${REL_FILTER_TEMP_PREFIX}${n}`;
        lookups.push(lookupOf(operand, field, as, `rf${n}`));
        temp.push(as);
        return op === "$some" ? { [as]: { $ne: [] } } : { [as]: { $size: 0 } };
      },
    };
    const pre = preParts.length > 0 ? walkFilter(andFilters(...preParts), base) : undefined;
    const match = postParts.length > 0 ? (walkFilter(andFilters(...postParts), visitor) ?? {}) : {};
    return { pre: isEmptyFilter(pre) ? undefined : pre, lookups, match, temp };
  };

  /**
   * Stages narrowing a lookup's documents to `filter` (nested predicates
   * included), compared with the looked-up table's own collation. No
   * `$unset`: the lookup projects `_id` only.
   */
  const filterStages = (filter: FilterExpr | undefined, adapter: unknown): Document[] =>
    stagesOf(level(filter, collationOfAdapter(adapter)), false);

  const lookupOf = (
    node: ResolvedRelationFilter,
    field: string,
    as: string,
    vars: string,
  ): Document => {
    const exists = [{ $limit: 1 }, { $project: { _id: 1 } }];
    if (node.kind === "via") {
      return viaLookupOf(node, field, as, vars, exists);
    }
    if (node.kind === "store" || node.pairs.length === 0) {
      // An empty correlation would relate every target document (a
      // `@db.rel.store` relation has none: refused at table build here).
      throw malformed(field, `Relational predicate on "${field}" has no join key pairs`);
    }
    const join = correlate(
      vars,
      node.pairs.map((p) => ({ outer: p.source, inner: p.target })),
    );
    return {
      $lookup: {
        from: node.target.name,
        let: join.let,
        pipeline: [...join.stages, ...filterStages(node.filter, node.target.adapter), ...exists],
        as,
      },
    };
  };

  // via: ∃ junction row J (correlated with the source, junction part of
  // @db.rel.filter) with ∃ target row T (correlated with J, inner filter).
  // oxlint-disable-next-line max-params -- internal helper of lookupOf
  const viaLookupOf = (
    node: ResolvedRelationFilter,
    field: string,
    as: string,
    vars: string,
    exists: Document[],
  ): Document => {
    const junction = node.junction;
    if (!junction || junction.toSource.length === 0 || junction.toTarget.length === 0) {
      throw malformed(
        field,
        `Relational predicate on the via relation "${field}" has no junction correlation`,
      );
    }
    const n = seq++;
    const targetAs = `${REL_FILTER_TEMP_PREFIX}${n}`;
    const toSource = correlate(
      vars,
      junction.toSource.map((p) => ({ outer: p.source, inner: p.junction })),
    );
    const toTarget = correlate(
      `rf${n}`,
      junction.toTarget.map((p) => ({ outer: p.junction, inner: p.target })),
    );
    return {
      $lookup: {
        from: junction.name,
        let: toSource.let,
        pipeline: [
          ...toSource.stages,
          ...filterStages(junction.filter, junction.adapter),
          {
            $lookup: {
              from: node.target.name,
              let: toTarget.let,
              pipeline: [
                ...toTarget.stages,
                ...filterStages(node.filter, node.target.adapter),
                ...exists,
              ],
              as: targetAs,
            },
          },
          { $match: { [targetAs]: { $ne: [] } } },
          ...exists,
        ],
        as,
      },
    };
  };

  return level;
}

/**
 * Renders a translated filter that may hold relational predicates
 * (`{ nav: { $some | $none: ResolvedRelationFilter } }`) for an aggregation
 * pipeline. Each predicate becomes a correlated `$lookup` into the related
 * collection (`let` = the source key fields; a bare `$expr` `$eq` per key
 * part — index-friendly — then a `{ <key>: { $ne: null } }` guard; the
 * inner filter — nested predicates as lookups inside it — then
 * `$limit: 1`); `via` looks up the junction, and inside it the target. The
 * predicate itself reads the lookup's temporary array field
 * ({@link REL_FILTER_TEMP_PREFIX}`<n>`). Top-level conjuncts without
 * predicates go to `pre` so the lookups run only for documents that survive
 * them.
 *
 * Run the pipeline WITHOUT an operation-wide `collation`: it would apply to
 * the join keys and the related tables' fields too. Each related table's
 * `'nocase'` fields are compared case-insensitively explicitly (see
 * {@link TMongoFilterOptions.collation}, which does the same for the source).
 *
 * A predicate-free filter yields `{ pre, lookups: [], match: {}, temp: [] }`.
 */
export function buildMongoQuery(
  filter: FilterExpr | undefined,
  options: TMongoFilterOptions = {},
): TMongoFilterPlan {
  return createPredicateRenderer()(filter, options.collation, containsRelationFilter(filter));
}

/**
 * The pipeline stages that apply `filter`: `[{ $match }]` for a
 * predicate-free filter, else `$match(pre)` → predicate `$lookup`s → `$match` →
 * `$unset` of the temporary fields ({@link buildMongoQuery}).
 */
export function mongoFilterStages(
  filter: FilterExpr | undefined,
  options: TMongoFilterOptions = {},
): Document[] {
  if (!containsRelationFilter(filter)) {
    return [{ $match: buildMongoFilter(filter as FilterExpr, options) }];
  }
  return planStages(buildMongoQuery(filter, options));
}

/**
 * The stages of a {@link TMongoFilterPlan}, in order: `$match(pre)`, the
 * lookups, `$match(match)`, `$unset` of the temporary fields.
 */
export function planStages(plan: TMongoFilterPlan): Document[] {
  return stagesOf(plan, true);
}

function stagesOf(plan: TMongoFilterPlan, unset: boolean): Document[] {
  const stages: Document[] = [];
  if (plan.pre) stages.push({ $match: plan.pre });
  stages.push(...plan.lookups);
  if (!isEmptyFilter(plan.match)) stages.push({ $match: plan.match });
  if (unset && plan.temp.length > 0) stages.push({ $unset: plan.temp });
  return stages;
}

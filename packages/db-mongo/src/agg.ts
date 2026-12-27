/**
 * MongoDB aggregation pipeline builder.
 * Dynamically imported by MongoAdapter.aggregate() on first call.
 *
 * Constructs MongoDB aggregation pipelines from translated DbQuery objects
 * containing $groupBy, $select (with AggregateExpr), $having, $sort, etc.
 */

import {
  DbError,
  aggregateColumns,
  evaluateExpr,
  exactKindOf,
  holdsSeriesTime,
  type DbControls,
  type DbQuery,
  type FilterExpr,
  type TResolvedBucket,
} from "@atscript/db";
import {
  type AggregateExpr,
  type BucketUnit,
  assertAggregateFn,
  resolveAlias,
} from "@atscript/db/agg";
import { BUCKET_MAX_INSTANT, BUCKET_MIN_INSTANT } from "@uniqu/core";
import type { Document } from "mongodb";
import {
  asDecimal,
  buildAccumulator,
  distinctCountExpr,
  nullWhenEmpty,
} from "./lib/mongo-accumulator";
import {
  buildMongoFilter,
  limitStage,
  mongoFilterStages,
  type TMongoFilterOptions,
} from "./lib/mongo-filter";
import { rowOrderStages, sortStages } from "./lib/mongo-sort";
import { smallLetters, SPELLING_PREFIX, type TMongoFieldCollation } from "./lib/mongo-collation";
import { exprToMongo, orNull, whereToExpr } from "./lib/mongo-view-expr";

/**
 * The condition of a conditional aggregate as an aggregation expression, or
 * `undefined`. Its comparands arrive in storage form: a decimal / long
 * field's a `Decimal128` / `Long` (the field's formatter), an exact inner
 * column's at the outer level of a two-level aggregate a `Decimal128` (the
 * core's `exactComparand`).
 */
function conditionOf(
  where: unknown,
  collation: TMongoFieldCollation | undefined,
): Document | undefined {
  return where === undefined ? undefined : whereToExpr(where as FilterExpr, collation);
}

/**
 * The collation of a grouped level's output columns, by the one of its source
 * rows: a group key, a `min` / `max` and a `first` / `last` hold a value of
 * their field; no other column holds a string.
 */
function outputCollation(
  { $groupBy, $select }: DbControls,
  collation: TMongoFieldCollation | undefined,
): TMongoFieldCollation | undefined {
  if (!collation) return undefined;
  const fields = new Map<string, string>();
  for (const key of ($groupBy ?? []) as string[]) {
    if (!$select?.bucketByAlias(key)) fields.set(key, key);
  }
  for (const expr of $select?.aggregates ?? []) {
    if ((expr.$fn === "min" || expr.$fn === "max") && typeof expr.$field === "string") {
      fields.set(resolveAlias(expr), expr.$field);
    }
  }
  for (const fl of $select?.firstLast ?? []) fields.set(fl.alias, fl.column);
  const own: TMongoFieldCollation = (name) => {
    const field = fields.get(name);
    return field === undefined ? undefined : collation(field);
  };
  // (an alias is its own name, a group key its field's)
  own.logicalPath = (name) =>
    fields.get(name) === name ? (collation.logicalPath?.(name) ?? name) : name;
  return own;
}

/**
 * Maps an AggregateExpr to its MongoDB `$group` accumulator (see
 * `buildAccumulator`), restricted to the rows `where` matches. A field list
 * is `countDistinct`'s only, which counts texts as they group (`collation`).
 */
function toAccumulator(
  expr: AggregateExpr,
  where: Document | undefined,
  select: DbControls["$select"],
  collation: TMongoFieldCollation | undefined,
): Document {
  const distinct = (field: string) =>
    collation?.(field) === "nocase" ? smallLetters(`$${field}`) : `$${field}`;
  if (typeof expr.$field === "string") {
    const source =
      expr.$fn === "countDistinct" ? distinct(expr.$field) : sourceOperand(expr, select);
    return buildAccumulator(expr.$fn, source, where);
  }
  assertAggregateFn(expr.$fn);
  if (expr.$fn !== "countDistinct") {
    throw new DbError("INVALID_QUERY", [
      {
        path: "$select",
        message: `${expr.$fn}() takes one field — only countDistinct takes a list`,
      },
    ]);
  }
  return buildAccumulator(expr.$fn, aggregateColumns(expr).map(distinct), where);
}

/** An operand of query-time arithmetic: the field as a double (IEEE, like the SQL adapters). */
const asDouble = (path: string): Document => ({ $toDouble: `$${path}` });

/**
 * The operand a single-field aggregate reads: `"*"` for `count(*)`, the field
 * path — for a `sum` / `avg` of a `decimal` or `long` field read as a
 * `Decimal128` ({@link asDecimal}): exact. A `min` /
 * `max` / `first` / `last` reads the stored `Decimal128` / `Long`, ordered by
 * value. The core reads the result back as the alias kind's text.
 */
function sourceOperand(expr: AggregateExpr, select: DbControls["$select"]): unknown {
  const field = expr.$field as string;
  if (field === "*") return "*";
  const exact =
    (expr.$fn === "sum" || expr.$fn === "avg") &&
    exactKindOf(select?.sources.get(field)?.designType) !== undefined;
  return exact ? asDecimal(`$${field}`) : `$${field}`;
}

// ── Calendar buckets ─────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const ISO_DATE = "%Y-%m-%d";

/** Units `$dateToString` labels straight from the instant in the zone (literal `01` for day / month). */
const LOCAL_LABEL_FORMATS: Partial<Record<BucketUnit, string>> = {
  hour: "%Y-%m-%dT%H:00",
  day: ISO_DATE,
  month: "%Y-%m-01",
  year: "%Y-01-01",
};

/**
 * The first day of a quarter / week bucket as a NAIVE date (UTC midnight of
 * the local calendar date), from the local parts `$$p` (`$dateToParts` in
 * the zone). Pure calendar arithmetic: nothing converts local time back to an
 * instant, so a zone whose DST switch skips midnight cannot shift a label.
 */
function naiveFirstDay(b: TResolvedBucket): Document {
  if (b.unit === "quarter") {
    // month − ((month − 1) mod 3): 1..3 → 1, 4..6 → 4, …
    const month = { $subtract: ["$$p.month", { $mod: [{ $subtract: ["$$p.month", 1] }, 3] }] };
    return { $dateFromParts: { year: "$$p.year", month, day: 1 } };
  }
  // week: local day − ((isoDow − weekStartIso + 7) mod 7) days. The naive
  // date's UTC weekday IS the local weekday.
  const back = {
    $mod: [{ $add: [{ $subtract: [{ $isoDayOfWeek: "$$n" }, b.weekStartIso] }, 7] }, 7],
  };
  return {
    $let: {
      vars: { n: { $dateFromParts: { year: "$$p.year", month: "$$p.month", day: "$$p.day" } } },
      in: { $subtract: ["$$n", { $multiply: [back, DAY_MS] }] },
    },
  };
}

/**
 * The `$group._id` expression of a calendar bucket: the ISO local date
 * `YYYY-MM-DD` of the bucket's first day in `b.tz` (for `hour`, the local
 * `YYYY-MM-DDTHH:00`), or `null`.
 *
 * The only zone-aware step is instant → local date (`timezone` on
 * `$dateToString` / `$dateToParts`, never ambiguous). `$dateTrunc` is
 * deliberately not used — it returns the bucket start as an INSTANT, which
 * reintroduces the midnight-gap ambiguity.
 *
 * The source is an epoch-ms number of any BSON numeric type. The `$cond`
 * range guard `[BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT)` labels an
 * out-of-range source `null`, like every other adapter, and also folds null,
 * missing and non-numeric sources (BSON orders null/missing below numbers and
 * strings/objects above them) into ONE null group — a bare field path would
 * group a missing source under `_id: {}`, apart from `_id: { k: null }`.
 *
 * `seriesTime`: the source is the time of a time series, a date in storage —
 * read as its milliseconds first, as a date never falls between two numbers.
 */
export function bucketExpression(b: TResolvedBucket, seriesTime = false): Document {
  const source = seriesTime ? { $toLong: `$${b.field}` } : `$${b.field}`;
  // `$toDate` rejects a 32-bit int — how drivers store an epoch-ms before
  // 1970-01-25 — so the (guarded, hence numeric) source goes through `$toLong`.
  const date = { $toDate: { $toLong: source } };
  const format = LOCAL_LABEL_FORMATS[b.unit];
  const label: Document = format
    ? { $dateToString: { date, format, timezone: b.tz } }
    : {
        $let: {
          vars: { p: { $dateToParts: { date, timezone: b.tz } } },
          in: { $dateToString: { date: naiveFirstDay(b), format: ISO_DATE } },
        },
      };
  return {
    $cond: [
      { $and: [{ $gte: [source, BUCKET_MIN_INSTANT] }, { $lt: [source, BUCKET_MAX_INSTANT] }] },
      label,
      null,
    ],
  };
}

// ── Pipeline ─────────────────────────────────────────────────────────────────

/**
 * The stages yielding the rows a grouped level aggregates: `[search →]
 * $match(filter)` — or, for a two-level aggregate (`controls.$from`), those
 * followed by the INNER level's grouped stages, whose
 * projected documents (every inner column: `$groupBy` keys at their paths,
 * computed aliases at the top) are the outer level's rows.
 *
 * `searchStage` is the resolved text-search stage (classic `$text` `$match`, or
 * an Atlas `$search`). Both MUST be the pipeline's FIRST stage, hence its
 * position in front of the filter `$match`. Resolving it needs adapter state,
 * so the caller passes it in and this module stays a pure translation.
 */
function sourceStages(
  query: DbQuery,
  searchStage: Document | undefined,
  filterOptions: TMongoFilterOptions | undefined,
): Document[] {
  // Relational predicates add their `$lookup`s here, before `$group`. Collated
  // fields compare one by one: a collation would merge the group keys.
  const filterStages = mongoFilterStages(query.filter, filterOptions);
  const rows = searchStage ? [searchStage, ...filterStages] : filterStages;
  const inner = query.controls?.$from;
  return inner ? buildGroupedStages(inner, rows, true, filterOptions?.collation) : rows;
}

/** The collation of the rows {@link sourceStages} yields. */
function sourceCollation(
  query: DbQuery,
  filterOptions: TMongoFilterOptions | undefined,
): TMongoFieldCollation | undefined {
  const inner = query.controls?.$from;
  const collation = filterOptions?.collation;
  return inner ? outputCollation(inner, collation) : collation;
}

/** Whether a computed column of this level reads the time of a time series, a date in storage. */
function readsSeriesTime(controls: DbControls, column: string): boolean {
  return holdsSeriesTime(controls.$select?.sources.get(column));
}

/**
 * The `$group._id` of a level from its `$groupBy`. `groupKeys` maps each
 * `$groupBy` key (a field path or a calendar-bucket alias) to its `_id`
 * sub-key.
 *
 * Every key is stored positionally inside `_id` (`k0`, `k1`, …) — internal
 * names that never collide — and projected back under its own name:
 * `$group` output names may not contain `.`, while `$project` accepts dotted
 * output keys and nests them, which is the row shape a dotted `$select`
 * yields on find (`{ metadata: { clicks } }`).
 *
 * A field key is grouped as `{ $ifNull: ['$f', null] }` so a missing and a
 * null value form ONE null group (SQL semantics) that projects back as
 * `f: null` — a bare `'$f'` would split them into `_id: {}` and
 * `_id: { f: null }`. A bucket alias is grouped by {@link bucketExpression},
 * a `'nocase'` field by its {@link smallLetters}: `spellings` accumulates, by
 * hidden field, the stored spelling that is shown for the group.
 */
function groupIdOf(
  controls: DbControls,
  collation: TMongoFieldCollation | undefined,
): {
  groupId: Document;
  /** Each key and where its value is after `$group`. */
  groupKeys: Array<[path: string, value: string]>;
  spellings: Document;
} {
  const groupBy = (controls.$groupBy ?? []) as string[];
  const groupId: Document = {};
  const groupKeys: Array<[string, string]> = [];
  const spellings: Document = {};
  for (const [index, key] of groupBy.entries()) {
    const idKey = `k${index}`;
    const bucket = controls.$select?.bucketByAlias(key);
    if (!bucket && collation?.(key) === "nocase") {
      groupId[idKey] = smallLetters(`$${key}`);
      // (the smallest: the same one for the same rows, in whatever order they are read)
      spellings[SPELLING_PREFIX + idKey] = { $min: orNull(`$${key}`) };
      groupKeys.push([key, `$${SPELLING_PREFIX}${idKey}`]);
      continue;
    }
    groupId[idKey] = bucket
      ? bucketExpression(bucket, readsSeriesTime(controls, bucket.field))
      : orNull(`$${key}`);
    groupKeys.push([key, `$_id.${idKey}`]);
  }
  return { groupId, groupKeys, spellings };
}

/**
 * The stages of one grouped level, appended to `pipeline` — a fresh array of
 * its source rows' stages ({@link sourceStages}), returned:
 * `$group` (dimensions + accumulators) → `$project` (flatten `_id`, keep
 * aliases) → `$match($having)`. The row pipeline appends sort/skip/limit, the
 * count pipeline appends `$count`, so both see exactly the same group set —
 * including the same `$search` narrowing, which is why the stage is threaded
 * through this single seam instead of being appended by each caller. The
 * inner level of a two-level aggregate is built here too.
 *
 * With `accumulators: false` only the `$group._id` dimensions are emitted
 * (no accumulators, no `$project`, no `$having`) — the cheapest shape for a
 * plain group count, where no alias has to be resolvable.
 *
 * `$where` and `$having` compare the source rows' collated fields
 * (`collation`) like the query filter, and the groups are made alike.
 */
function buildGroupedStages(
  controls: DbControls,
  pipeline: Document[],
  accumulators: boolean,
  collation: TMongoFieldCollation | undefined,
): Document[] {
  const { groupId, groupKeys, spellings } = groupIdOf(controls, collation);

  if (!accumulators) {
    pipeline.push({ $group: { _id: groupId } });
    return pipeline;
  }
  const groupStage: Document = { _id: groupId, ...spellings };

  // `first` / `last`: order the rows BEFORE grouping (`$sort`, then
  // `$first` / `$last`); BSON order puts null / missing first,
  // like the SQL adapters, unless a key places NULL (`nulls` — `$last` reads
  // the same forward order). The key list ends with the primary key.
  const firstLast = controls.$select?.firstLast ?? [];
  const rowOrder = controls.$select?.rowOrder ?? [];
  if (firstLast.length > 0 && rowOrder.length > 0) {
    pipeline.push(...rowOrderStages(rowOrder));
  }

  // A `min` / `max` / `first` / `last` of a series' time is a number from here
  // on, like every other alias (`$having`, expressions, an outer level)
  const aliasValue = (alias: string, column: unknown): unknown =>
    readsSeriesTime(controls, column as string) ? asDouble(alias) : 1;

  // Build $group accumulators and $project in a single pass over groupBy + aggregates
  const project: Document = { _id: 0 };
  for (const [field, value] of groupKeys) project[field] = value;
  // A sum over no (non-null) value is null, as in SQL (`nullWhenEmpty`); a
  // conditional sum counts only the values of the rows its condition matches.
  for (const expr of controls.$select?.aggregates ?? []) {
    const alias = resolveAlias(expr);
    const where = conditionOf(expr.$where, collation);
    groupStage[alias] = toAccumulator(expr, where, controls.$select, collation);
    // countDistinct accumulates a set — `$project` turns it into its size, so
    // `$having` and `$sort` (which run after it) compare a number.
    project[alias] =
      expr.$fn === "countDistinct"
        ? distinctCountExpr(`$${alias}`)
        : expr.$fn === "sum"
          ? nullWhenEmpty(groupStage, alias, sourceOperand(expr, controls.$select), where)
          : expr.$fn === "count"
            ? 1
            : aliasValue(alias, expr.$field);
  }
  for (const e of controls.$select?.exprAggregates ?? []) {
    // sum / avg / min / max over a per-row expression: IEEE double, NULL / ÷0 → null
    const value = exprToMongo(e.expr, asDouble);
    const where = conditionOf(e.where, collation);
    groupStage[e.alias] = buildAccumulator(e.fn, value, where);
    project[e.alias] = e.fn === "sum" ? nullWhenEmpty(groupStage, e.alias, value, where) : 1;
  }
  for (const fl of firstLast) {
    groupStage[fl.alias] = { [`$${fl.fn}`]: orNull(`$${fl.column}`) };
    project[fl.alias] = aliasValue(fl.alias, fl.column);
  }
  pipeline.push({ $group: groupStage });
  pipeline.push({ $project: project });

  // Group-level expressions, in dependency order: leaves are the projected
  // aliases or group keys, as doubles.
  // One `$addFields` per expression: a later one reads the field an earlier one wrote.
  for (const e of controls.$select?.exprs ?? []) {
    pipeline.push({ $addFields: { [e.alias]: exprToMongo(e.expr, asDouble) } });
  }

  // $having (post-aggregation filter, aliases are top-level after $project; an
  // exact-kind alias's comparands are `Decimal128`s — the core's `exactComparand`)
  if (controls.$having) {
    const having = { collation: outputCollation(controls, collation) };
    pipeline.push({ $match: buildMongoFilter(controls.$having, having) });
  }

  return pipeline;
}

/**
 * Builds a full MongoDB aggregation pipeline for GROUP BY queries.
 *
 * Pipeline: [search →] $match → $group → $project → $match(having) → $sort →
 * $skip → $limit [→ $project of the selected names, when a group key is not
 * among them]. A two-level aggregate (`controls.$from`)
 * runs the inner level's `$group` → `$project` → `$match(having)` first; the
 * outer stages group its documents (no filter, no search of their own).
 *
 * `searchStage` is the resolved `$search` / `$text` stage (see
 * `buildAggregateSearchStage`); unlike the leaf runner this path adds no
 * relevance `$sort` and no default `$limit`. `filterOptions` carries the
 * per-field collation of the source (`TMongoFilterOptions`).
 */
export function buildAggregatePipeline(
  query: DbQuery,
  searchStage?: Document,
  filterOptions?: TMongoFilterOptions,
): Document[] {
  const controls = query.controls ?? {};
  const pipeline = buildGroupedStages(
    controls,
    sourceStages(query, searchStage, filterOptions),
    true,
    sourceCollation(query, filterOptions),
  );

  // Group keys / aliases are top-level after `$project`; `$nulls` places NULL among them.
  const { stages, cleanup } = sortStages(controls);
  pipeline.push(...stages);
  if (controls.$skip) {
    pipeline.push({ $skip: controls.$skip });
  }
  if (typeof controls.$limit === "number") {
    pipeline.push(limitStage(controls.$limit));
  }
  const selection = selectionStage(controls) ?? cleanup;
  if (selection) pipeline.push(selection);

  return pipeline;
}

/**
 * The stage leaving only what `$select` names, when it leaves out a group key
 * (`$having` and `$sort` may read one that is not selected) — as an
 * inclusion, so nothing of a nested key's parent object stays either.
 */
function selectionStage(controls: DbControls): Document | undefined {
  const select = controls.$select;
  if (!select) return undefined;
  const names = [...(select.asArray ?? []), ...(select.buckets ?? []).map((b) => b.alias)];
  const selected = new Set(names);
  if (((controls.$groupBy ?? []) as string[]).every((key) => selected.has(key))) return undefined;
  // (an inclusion keeps `_id` unless told otherwise)
  const project: Document = { _id: 0 };
  for (const name of [...names, ...select.computedAliases]) project[name] = 1;
  return { $project: project };
}

/**
 * The row an UNGROUPED aggregate yields over no input rows: a pipeline's
 * `$group` emits nothing there, while SQL (and the memory adapter) always
 * yield the one group — counts 0, every other aggregate, `first` / `last` and
 * the expressions over them `null`. `undefined` when the query is grouped or
 * neither computes anything nor counts its groups. The row is BEFORE `$having` / `$skip` — see
 * {@link emptyGroupStages}.
 */
export function emptyGroupRow(query: DbQuery): Document | undefined {
  const controls = query.controls;
  const select = controls?.$select;
  if (!controls || (controls.$groupBy as string[] | undefined)?.length) return undefined;
  if (!select?.computedAliases.length && !controls.$count) return undefined;
  const row: Document = {};
  for (const expr of select?.aggregates ?? []) {
    row[resolveAlias(expr)] = expr.$fn === "count" || expr.$fn === "countDistinct" ? 0 : null;
  }
  for (const e of select?.exprAggregates ?? []) row[e.alias] = null;
  for (const fl of select?.firstLast ?? []) row[fl.alias] = null;
  for (const e of select?.exprs ?? []) {
    row[e.alias] = evaluateExpr(e.expr, (name) => row[name]);
  }
  return row;
}

/**
 * A pipeline yielding at most one document iff ANY input row matches the
 * query's filter (and search) — the probe that tells "no rows matched" (the
 * one empty group exists) from "the real group was removed by `$having`".
 */
export function buildMatchedProbe(
  query: DbQuery,
  searchStage?: Document,
  filterOptions?: TMongoFilterOptions,
): Document[] {
  // (a two-level aggregate: any INNER row — its `$having` applied)
  return [
    ...sourceStages(query, searchStage, filterOptions),
    { $limit: 1 },
    { $project: { _id: 1 } },
  ];
}

/**
 * The pipeline that applies the query's `$having` (and, for the row query, `$skip`
 * and `$limit`) to the {@link emptyGroupRow} — over a single synthetic document
 * (a `$facet` emits exactly one document, even from an empty input), so the
 * server evaluates `$having` exactly as it does for a real group. `undefined`
 * when there is nothing to apply (the row stands). Its result is empty when the
 * row is filtered out.
 */
export function emptyGroupStages(
  query: DbQuery,
  row: Document,
  forCount: boolean,
): Document[] | undefined {
  const controls = query.controls;
  const having = controls?.$having;
  const skip = forCount ? 0 : (controls?.$skip ?? 0);
  const limit = forCount ? 0 : (controls?.$limit ?? 0);
  if (!having && !skip && !limit) return undefined;
  const stages: Document[] = [
    { $match: { _id: { $in: [] } } },
    { $facet: { one: [] } },
    { $replaceRoot: { newRoot: { $literal: row } } },
  ];
  if (having) stages.push({ $match: buildMongoFilter(having) });
  if (skip) stages.push({ $skip: skip });
  if (limit) stages.push({ $limit: limit });
  return stages;
}

/**
 * `allowDiskUse` for a pipeline that sorts before it groups (`first` / `last`
 * order every matching row by `$rowOrder` first, which may exceed the
 * in-memory sort limit), and for a two-level aggregate (two `$group` stages:
 * the outer one groups every inner group); `undefined`
 * otherwise.
 */
export function aggregateOptions(pipeline: Document[]): { allowDiskUse: true } | undefined {
  const group = pipeline.findIndex((stage) => "$group" in stage);
  const twoLevel = pipeline.findLastIndex((stage) => "$group" in stage) > group;
  return twoLevel || pipeline.slice(0, group < 0 ? 0 : group).some((stage) => "$sort" in stage)
    ? { allowDiskUse: true }
    : undefined;
}

/**
 * Builds a count-only pipeline: the number of groups that survive `$having`
 * (all groups when there is none). With `$having` it runs the same grouped
 * stages as the row pipeline — the accumulators must run so an alias
 * `$having` has a value to match; without it only the `$group._id`
 * dimensions are needed.
 *
 * Pipeline: [search →] $match → $group → [$project → $match(having)] → $count
 *
 * `searchStage` must be the SAME stage handed to `buildAggregatePipeline` for
 * the same query — the counted groups are exactly the rows the search matched.
 */
export function buildCountPipeline(
  query: DbQuery,
  searchStage?: Document,
  filterOptions?: TMongoFilterOptions,
): Document[] {
  const controls = query.controls ?? {};
  const pipeline = buildGroupedStages(
    controls,
    sourceStages(query, searchStage, filterOptions),
    Boolean(controls.$having),
    sourceCollation(query, filterOptions),
  );
  pipeline.push({ $count: "count" });
  return pipeline;
}

import { ObjectId, type Collection, type Document } from "mongodb";
import {
  andFilters,
  clipSnippet,
  containsRelationFilter,
  DbError,
  geoIndexNotFoundMessage,
  isPlainObject,
  searchIndexNotFound,
  searchTermFlat,
  searchTermGroups,
  searchTermPhrase,
  searchTermInteger,
  searchTermIntegerRanges,
  SNIPPET_HIT_END,
  SNIPPET_HIT_START,
  vectorIndexNotFound,
} from "@atscript/db";
import type {
  DbControls,
  DbQuery,
  FilterExpr,
  TDbCollation,
  TDbIndex,
  TDbIndexField,
  TDbIntegerRange,
  TResolvedSnippet,
  TSearchIndexInfo,
} from "@atscript/db";
import { resolveAggregateSearch } from "@atscript/db/agg";
import { DEFAULT_INDEX_NAME, boundedBatch } from "./mongo-types";
import type { TMongoIndex, TSearchFieldMapping, TSearchIndex } from "./mongo-types";
import {
  buildMongoFilter,
  buildMongoQuery,
  collationOfAdapter,
  limitStage,
  mongoFilterStages,
  planStages,
  type TMongoFilterOptions,
} from "./mongo-filter";
import { dedupeProjection } from "./projection-dedupe";
import { sortStages, type TSortStages } from "./mongo-sort";
import { wrapInvalidQuery } from "./mongo-errors";
import { joinPath } from "./path-utils";

// ── Host interface ───────────────────────────────────────────────────────────

export interface TMongoSearchHost {
  readonly collection: Collection<any>;
  readonly _table: { indexes: Map<string, TDbIndex> };
  _indexLogicalPaths(index: TDbIndex): string[];
  getMongoSearchIndex(name?: string): TMongoIndex | undefined;
  getMongoSearchIndexes(): Map<string, TMongoIndex>;
  /**
   * The integer members of the given search index (`name` is the stored
   * path) — matched by number next to the text match.
   */
  getIntegerSearchMembers(index: TMongoIndex): readonly TDbIndexField[];
  getVectorThreshold(indexName?: string): number | undefined;
  fieldCollation(field: string): TDbCollation | undefined;
  _getSessionOpts(): Record<string, unknown>;
  /**
   * The operation options of a read with this filter, a plain `find`'s: the
   * collation of the `@db.column.collate` fields it compares (none beside a
   * relational predicate) and the session. Every search aggregation runs with
   * them, so its filter, sort and count compare like the read without a search.
   */
  _readOpts(query: DbQuery): Record<string, unknown>;
  _log(...args: unknown[]): void;
}

/** Whether the host runs inside a transaction (a session runs one operation at a time). */
function inSession(host: TMongoSearchHost): boolean {
  return "session" in host._getSessionOpts();
}

/** Host interface for geo search — needs the table's generic index map. */
export interface TMongoGeoHost {
  readonly collection: Collection<any>;
  readonly _table: { indexes: Map<string, TDbIndex>; tableName: string };
  fieldCollation(field: string): TDbCollation | undefined;
  /** See {@link TMongoSearchHost._readOpts}. */
  _readOpts(query: DbQuery): Record<string, unknown>;
  _log(...args: unknown[]): void;
}

/** Renders a host's filter with relational predicates — its 'nocase' fields per field. */
function filterOptionsOf(host: TMongoSearchHost | TMongoGeoHost): TMongoFilterOptions {
  return { collation: collationOfAdapter(host) };
}

// ── Exported functions ───────────────────────────────────────────────────────

/**
 * Returns available search indexes as generic metadata for UI. Each index is
 * listed once, by its declared name; the text default (the index `search()`
 * answers with when none is named) carries `isDefault` and lists `DEFAULT` —
 * which also resolves — as an alias. Only an index without a
 * name of its own (a dynamic Atlas mapping) is listed as `DEFAULT`. The vector
 * default is the first vector index.
 */
export function getSearchIndexesImpl(host: TMongoSearchHost): TSearchIndexInfo[] {
  const result: TSearchIndexInfo[] = [];
  const indexes = host.getMongoSearchIndexes();
  const textDefault = indexes.get(DEFAULT_INDEX_NAME);
  // The text default is also listed by a name of its own — its DEFAULT entry is then an alias.
  let defaultListedByName = false;
  for (const [name, index] of indexes) {
    if (index === textDefault && name !== DEFAULT_INDEX_NAME) defaultListedByName = true;
  }
  let firstVector = true;
  for (const [name, index] of indexes) {
    const isVector = index.type === "vector";
    const aliased = !isVector && index === textDefault && name !== DEFAULT_INDEX_NAME;
    if (name === DEFAULT_INDEX_NAME && defaultListedByName) continue;
    result.push({
      name,
      ...(aliased ? { aliases: [DEFAULT_INDEX_NAME] } : {}),
      description: `${index.type} index`,
      type: isVector ? ("vector" as const) : ("text" as const),
      fields: searchIndexPaths(host, index),
      isDefault: isVector ? firstVector : index === textDefault,
    });
    if (isVector) firstVector = false;
  }
  return result;
}

/**
 * LOGICAL paths an index reads: a classic text index by its `@db.index.fulltext`
 * definition, an Atlas index by the paths it maps; `undefined` (every field)
 * for a dynamic mapping or an index whose fields cannot be told.
 */
function searchIndexPaths(host: TMongoSearchHost, index: TMongoIndex): string[] | undefined {
  if (index.type === "text") {
    const source = host._table.indexes.get(index.key);
    return source ? host._indexLogicalPaths(source) : undefined;
  }
  return "paths" in index && index.paths ? [...index.paths] : undefined;
}

/** Checks if any vector search index is available. */
export function isVectorSearchableImpl(host: TMongoSearchHost): boolean {
  return findVectorIndex(host) !== undefined;
}

/** The vector index a search answers with: the one named `indexName`, else the first one. */
export function findVectorIndex(
  host: Pick<TMongoSearchHost, "getMongoSearchIndexes">,
  indexName?: string,
): TSearchIndex | undefined {
  const indexes = host.getMongoSearchIndexes();
  if (indexName) {
    const named = indexes.get(indexName);
    return named?.type === "vector" ? (named as TSearchIndex) : undefined;
  }
  for (const index of indexes.values()) {
    if (index.type === "vector") return index as TSearchIndex;
  }
  return undefined;
}

/**
 * Resolves the leading stage for a text search, or throws when no index
 * answers to `indexName` (the default index when it is omitted).
 */
function requireSearchStage(
  host: TMongoSearchHost,
  text: string,
  indexName: string | undefined,
  controls: DbControls | undefined,
): TSearchPlan {
  const plan = buildSearchStage(host, text, indexName, controls);
  if (!plan) {
    throw searchIndexNotFound(indexName);
  }
  return plan;
}

/**
 * Resolves the leading search stage for a GROUPED aggregate query, or
 * `undefined` when the query carries no `$search` term (the plain grouped
 * path). `$index` picks the search index by the same rules as `search()`, and
 * an unresolvable one throws exactly as the leaf path does.
 *
 * The plan's `relevance` order is deliberately dropped: it only orders the
 * leaf runner's rows, and no per-document score survives `$group`. See
 * `resolveAggregateSearch` in `@atscript/db/agg` for
 * the normative cross-adapter contract.
 */
export function buildAggregateSearchStage(
  host: TMongoSearchHost,
  controls: DbControls | undefined,
): Document | undefined {
  const search = resolveAggregateSearch(controls);
  if (!search) {
    return undefined;
  }
  return requireSearchStage(host, search.text, search.indexName, controls).stage;
}

/** Text search via $search aggregation stage. */
export async function searchImpl(
  host: TMongoSearchHost,
  text: string,
  query: DbQuery,
  indexName?: string,
): Promise<Array<Record<string, unknown>>> {
  const plan = requireSearchStage(host, text, indexName, query.controls);
  const rows = await runSearchPipeline(
    host,
    plan.stage,
    query,
    "search",
    textRunOptions(plan, query),
  );
  return withSnippets(rows, query.controls?.$snippet);
}

/** Text search with faceted count. */
export async function searchWithCountImpl(
  host: TMongoSearchHost,
  text: string,
  query: DbQuery,
  indexName?: string,
): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
  const plan = requireSearchStage(host, text, indexName, query.controls);
  const result = await runSearchWithCountPipeline(
    host,
    plan.stage,
    query,
    "searchWithCount",
    textRunOptions(plan, query),
  );
  return { data: withSnippets(result.data, query.controls?.$snippet), count: result.count };
}

/** The leading stage of a text search and the order of its rows without a `$sort`. */
interface TSearchPlan {
  stage: Document;
  /** The relevance order of a classic `$text` match; none keeps the stage's own order. */
  relevance?: TSortStages;
}

/**
 * The runner options of a text search: the plan's relevance order — none
 * under `$rank: false`, which orders by `_id` instead (an
 * Atlas `$search` included).
 */
function textRunOptions(plan: TSearchPlan, query: DbQuery): TSearchRunOptions {
  if (query.controls?.$rank === false) return { defaultOrder: UNRANKED_ORDER };
  return { defaultOrder: plan.relevance };
}

// ── $snippet (Atlas Search highlighting) ─────────────────────────────────────

/** Field a page row carries its Atlas Search highlights in (dropped from the rows). */
const SNIPPET_HIGHLIGHTS = "__atscript_snippet";

/** Field a page row carries the `$snippet` field's text in (dropped from the rows). */
const SNIPPET_TEXT = "__atscript_snippet_text";

/**
 * The `$search` stage asking Atlas Search to highlight the `$snippet` field:
 * its best passage (`maxNumPassages: 1`).
 */
function withHighlight(stage: Document, snippet: TResolvedSnippet): Document {
  return {
    $search: {
      ...(stage.$search as Document),
      highlight: { path: snippet.field, maxNumPassages: 1 },
    },
  };
}

/**
 * The stage reading a page row's highlights and the field's text, after
 * `$skip` / `$limit` — the highlight is the search stage's work; it is read
 * for the returned rows only.
 */
function snippetStage(snippet: TResolvedSnippet): Document {
  return {
    $addFields: {
      [SNIPPET_HIGHLIGHTS]: { $meta: "searchHighlights" },
      [SNIPPET_TEXT]: `$${snippet.field}`,
    },
  };
}

/** The rows of a `$snippet` search with `$snippet` set ({@link atlasSnippet}) and the helper fields dropped. */
function withSnippets(
  rows: Array<Record<string, unknown>>,
  snippet: TResolvedSnippet | undefined,
): Array<Record<string, unknown>> {
  if (!snippet) return rows;
  for (const row of rows) {
    row.$snippet = atlasSnippet(row[SNIPPET_HIGHLIGHTS], row[SNIPPET_TEXT], snippet.size);
    delete row[SNIPPET_HIGHLIGHTS];
    delete row[SNIPPET_TEXT];
  }
  return rows;
}

/** One Atlas Search highlight: a passage of a field, its hits marked. */
interface TAtlasHighlight {
  score?: number;
  texts?: Array<{ value?: unknown; type?: unknown }>;
}

/**
 * The `$snippet` excerpt of a row from its Atlas Search highlights: the
 * best-scoring passage (Atlas's own analyzer marked its hits), clipped to
 * `size` words around its hits ({@link clipSnippet}) — cut also where the
 * passage's place in `text` (the field's value) leaves words of the field out.
 * None without a highlight (no hit in the field) or a text value.
 */
function atlasSnippet(highlights: unknown, text: unknown, size: number): string | undefined {
  if (!Array.isArray(highlights) || typeof text !== "string") return undefined;
  let best: TAtlasHighlight | undefined;
  for (const highlight of highlights as TAtlasHighlight[]) {
    if (!Array.isArray(highlight?.texts)) continue;
    if (!best || (highlight.score ?? 0) > (best.score ?? 0)) best = highlight;
  }
  if (!best) return undefined;
  let marked = "";
  let plain = "";
  for (const part of best.texts!) {
    const value = typeof part.value === "string" ? part.value : "";
    plain += value;
    marked += part.type === "hit" ? SNIPPET_HIT_START + value + SNIPPET_HIT_END : value;
  }
  const at = text.indexOf(plain);
  const wordIn = (piece: string) => /[\p{L}\p{N}]/u.test(piece);
  return clipSnippet(marked, size, {
    start: at < 0 || wordIn(text.slice(0, at)),
    end: at < 0 || wordIn(text.slice(at + plain.length)),
  });
}

/**
 * Field a search score rides in through the pipeline: the `vectorSearchScore`
 * (renamed to the public `$score` after fetch — a field name cannot start
 * with `$`) or the score of a relevance order (dropped from the rows).
 */
const SCORE_FIELD = "__atscript_score";

/**
 * The integer arms of a search: each range `searchTermIntegerRanges` gives an
 * integer member for `text` (the exact number, or the decimal prefix of a
 * member with `prefix`), with the member's stored path.
 */
function integerArms(
  members: readonly TDbIndexField[],
  text: string,
): Array<TDbIntegerRange & { path: string }> {
  const arms: Array<TDbIntegerRange & { path: string }> = [];
  for (const member of members) {
    for (const range of searchTermIntegerRanges(text, member.prefix)) {
      arms.push({ path: member.name, ...range });
    }
  }
  return arms;
}

/**
 * Classic `$text` relevance order: the rows an integer arm matched first
 * (`integer`: one expression per arm, as the SQL adapters order them), then
 * `textScore` descending, `_id` breaking ties. The score is dropped after
 * `$skip` / `$limit`, so a row carries no score field.
 */
function relevanceOrder(integer: Document[]): TSortStages {
  const text = { $meta: "textScore" };
  return {
    stages:
      integer.length === 0
        ? [{ $addFields: { [SCORE_FIELD]: text } }, { $sort: { [SCORE_FIELD]: -1, _id: 1 } }]
        : [
            { $addFields: { [SCORE_FIELD]: { integer: { $or: integer }, text } } },
            { $sort: { [`${SCORE_FIELD}.integer`]: -1, [`${SCORE_FIELD}.text`]: -1, _id: 1 } },
          ],
    cleanup: { $project: { [SCORE_FIELD]: 0 } },
  };
}
/**
 * The order of a search without a text rank (`$rank: false`, or an
 * integer-only index): the primary key.
 */
const UNRANKED_ORDER: TSortStages = { stages: [{ $sort: { _id: 1 } }] };

/** Vector search via $vectorSearch aggregation stage. */
export async function vectorSearchImpl(
  host: TMongoSearchHost,
  vector: number[],
  query: DbQuery,
  indexName?: string,
): Promise<Array<Record<string, unknown>>> {
  const controls = query.controls || {};
  const plan = buildVectorSearchPlan(host, vector, query, indexName);
  const threshold = resolveThreshold(host, controls, indexName);
  const rows = await runSearchPipeline(host, plan.stage, query, "vectorSearch", {
    vector: { threshold },
    filterStages: plan.filterStages,
  });
  return rows.map((row) => renameComputed(row, SCORE_FIELD, "$score"));
}

/** Vector search with faceted count. */
export async function vectorSearchWithCountImpl(
  host: TMongoSearchHost,
  vector: number[],
  query: DbQuery,
  indexName?: string,
): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
  const controls = query.controls || {};
  const plan = buildVectorSearchPlan(host, vector, query, indexName);
  const threshold = resolveThreshold(host, controls, indexName);
  const result = await runSearchWithCountPipeline(
    host,
    plan.stage,
    query,
    "vectorSearchWithCount",
    { vector: { threshold }, filterStages: plan.filterStages },
  );
  return {
    data: result.data.map((row) => renameComputed(row, SCORE_FIELD, "$score")),
    count: result.count,
  };
}

/**
 * The stages right after `$vectorSearch`: its score into {@link SCORE_FIELD}
 * (the `$meta` is read here, ahead of any `$facet`) and, with a threshold,
 * the `$match` on it.
 */
function vectorScoreStages(threshold: number | undefined): Document[] {
  const stages: Document[] = [{ $addFields: { [SCORE_FIELD]: { $meta: "vectorSearchScore" } } }];
  if (threshold !== undefined) {
    stages.push({ $match: { [SCORE_FIELD]: { $gte: threshold } } });
  }
  return stages;
}

// ── Geo search ($geoNear) ────────────────────────────────────────────────────

/**
 * Field name `$geoNear` writes the computed distance into. Renamed to the
 * public `$distance` pseudo-field after fetch — Mongo field paths cannot
 * start with `$`, so the public name can't be used as `distanceField`.
 */
const DISTANCE_FIELD = "__atscript_distance";

/** Distance-ranked geo search via a leading `$geoNear` aggregation stage. */
export async function geoSearchImpl(
  host: TMongoGeoHost,
  point: [number, number],
  query: DbQuery,
  indexName?: string,
): Promise<Array<Record<string, unknown>>> {
  const controls = (query.controls || {}) as Record<string, unknown>;
  // $geoNear MUST be the first pipeline stage (hard MongoDB requirement) —
  // it absorbs the filter via its `query` option (predicates follow it).
  const pipeline: Document[] = buildGeoNearStages(host, point, query, indexName);
  if (controls.$skip) {
    pipeline.push({ $skip: controls.$skip });
  }
  const limit = (controls.$limit as number | undefined) ?? 1000;
  if (limit === 0) return [];
  pipeline.push({ $limit: limit });
  pushProjection(pipeline, query.controls, [DISTANCE_FIELD]);

  host._log("aggregate (geoSearch)", pipeline);
  const rows = await wrapInvalidQuery(() =>
    host.collection
      .aggregate(pipeline, { ...boundedBatch(limit), ...host._readOpts(query) })
      .toArray(),
  );
  return rows.map((row) => renameComputed(row, DISTANCE_FIELD, "$distance"));
}

/** Geo search with faceted count (rows within the distance window). */
export async function geoSearchWithCountImpl(
  host: TMongoGeoHost,
  point: [number, number],
  query: DbQuery,
  indexName?: string,
): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
  const controls = (query.controls || {}) as Record<string, unknown>;
  const dataStages: Document[] = [];
  if (controls.$skip) {
    dataStages.push({ $skip: controls.$skip });
  }
  if (typeof controls.$limit === "number") {
    dataStages.push(limitStage(controls.$limit));
  }
  pushProjection(dataStages, query.controls, [DISTANCE_FIELD]);

  const pipeline: Document[] = [
    ...buildGeoNearStages(host, point, query, indexName),
    { $facet: { data: dataStages, meta: [{ $count: "count" }] } },
  ];

  host._log("aggregate (geoSearchWithCount)", pipeline);
  const result = await wrapInvalidQuery(() =>
    host.collection.aggregate(pipeline, host._readOpts(query)).toArray(),
  );
  return {
    data: ((result[0]?.data as Array<Record<string, unknown>>) || []).map((row) =>
      renameComputed(row, DISTANCE_FIELD, "$distance"),
    ),
    count: (result[0]?.meta?.[0]?.count as number) || 0,
  };
}

/**
 * Builds the leading `$geoNear` stage; the filter rides in its `query`
 * option. A filter with relational predicates keeps its predicate-free
 * conjuncts there and applies the rest (predicate `$lookup`s + `$match`)
 * right after — exact, since `$geoNear` has no result cut-off of its own.
 */
function buildGeoNearStages(
  host: TMongoGeoHost,
  point: [number, number],
  query: DbQuery,
  indexName?: string,
): Document[] {
  const controls = (query.controls || {}) as Record<string, unknown>;
  const plan = containsRelationFilter(query.filter)
    ? buildMongoQuery(query.filter, filterOptionsOf(host))
    : undefined;
  const geoNear: Document = {
    near: { type: "Point", coordinates: point },
    distanceField: DISTANCE_FIELD,
    spherical: true,
    // `key` pins the 2dsphere index — required when several geo indexes exist.
    key: resolveGeoKeyPath(host, indexName),
    query: plan ? (plan.pre ?? {}) : buildMongoFilter(query.filter),
  };
  if (typeof controls.$maxDistance === "number") {
    geoNear.maxDistance = controls.$maxDistance;
  }
  if (typeof controls.$minDistance === "number") {
    geoNear.minDistance = controls.$minDistance;
  }
  return plan
    ? [{ $geoNear: geoNear }, ...planStages({ ...plan, pre: undefined })]
    : [{ $geoNear: geoNear }];
}

/** Resolves the physical field path of the targeted geo index. */
function resolveGeoKeyPath(host: TMongoGeoHost, indexName?: string): string {
  const geoIndexes = [...host._table.indexes.values()].filter((index) => index.type === "geo");
  const index = indexName
    ? geoIndexes.find((candidate) => candidate.name === indexName)
    : geoIndexes[0];
  const field = index?.fields[0]?.name;
  if (!field) {
    // The core layer guards this before delegating; defensive for direct adapter use.
    throw new DbError("GEO_INDEX_MISSING", [
      {
        path: indexName ?? "",
        message: geoIndexNotFoundMessage(host._table.tableName, indexName),
      },
    ]);
  }
  return field;
}

/**
 * Appends the `$select` `$project` stage, keeping the computed fields `keep`
 * (the geo distance, the vector score, a snippet's helper fields) in
 * inclusion mode. Those keys go on a
 * COPY: `asProjection` (and `dedupeProjection`) hand back the caller's own
 * `$select` map when nothing needs rewriting — an object the caller may share
 * across queries (moost-db memoizes, and in dev / test deep-freezes, the
 * projection of a read without `$select`).
 */
function pushProjection(
  stages: Document[],
  controls: DbControls | undefined,
  keep: readonly string[],
): void {
  const projection = controls?.$select?.asProjection;
  if (!projection) {
    return;
  }
  const deduped = dedupeProjection(projection) as Record<string, 0 | 1>;
  const isInclusion = keep.length > 0 && Object.values(deduped).some((v) => v === 1);
  if (!isInclusion) {
    stages.push({ $project: deduped });
    return;
  }
  const kept: Record<string, 0 | 1> = { ...deduped };
  for (const key of keep) kept[key] = 1;
  stages.push({ $project: kept });
}

/** Renames an internal computed field to its public `$`-prefixed name (in place). */
function renameComputed(
  row: Record<string, unknown>,
  field: string,
  name: "$distance" | "$score",
): Record<string, unknown> {
  if (field in row) {
    row[name] = row[field];
    delete row[field];
  }
  return row;
}

/** Resolves the effective threshold: query-time $threshold > schema-level @db.search.vector.threshold. */
function resolveThreshold(
  host: TMongoSearchHost,
  controls: DbControls,
  indexName?: string,
): number | undefined {
  const queryThreshold = (controls as Record<string, unknown>).$threshold as number | undefined;
  if (queryThreshold !== undefined) {
    return queryThreshold;
  }
  return host.getVectorThreshold(indexName);
}

// ── Stage builders ───────────────────────────────────────────────────────────

/**
 * Builds the first pipeline stage for a text search and the order of its rows
 * without a `$sort` (a classic index; an Atlas `$search` keeps its own).
 *
 * Two distinct execution paths share the `search()` API:
 *  - **Classic text** (`@db.index.fulltext`, or an adapter-scanned `text`
 *    index): served by the collection's MongoDB text index via `$match $text`.
 *    Works on community MongoDB and Atlas alike.
 *  - **Atlas Search** (`search_text` / `dynamic_text`): served by `mongot` via
 *    `$search`, which can ONLY resolve Atlas Search indexes.
 *
 * Routing a classic index through `$search` (as this used to) is guaranteed to
 * fail at runtime — `$search` can't see a classic text index, and on community
 * MongoDB the stage is unsupported entirely — even though the table reports
 * `searchable: true`. The discriminator is the resolved index's `type`.
 */
function buildSearchStage(
  host: TMongoSearchHost,
  text: string,
  indexName?: string,
  controls?: DbControls,
): TSearchPlan | undefined {
  const index = host.getMongoSearchIndex(indexName);
  if (!index) {
    return undefined;
  }
  if (index.type === "vector") {
    throw new Error("Vector indexes cannot be used with text search. Use vectorSearch() instead.");
  }
  if (index.type === "text") {
    // Classic text index — relevance via { $meta: 'textScore' }. `$text` must be
    // the first pipeline stage, which the runners guarantee.
    const arms = integerArms(host.getIntegerSearchMembers(index), text);
    const hasText = Object.keys(index.fields).length > 0;
    // `$type` keeps each branch usable by the partial unique index of an
    // optional member; every `$or` branch next to `$text` must be index-backed
    // (an equality or a range on the member's index).
    const branches = arms.map(({ path, min, max }) => ({
      [path]:
        min === max ? { $eq: min, $type: "number" } : { $gte: min, $lte: max, $type: "number" },
    }));
    if (!hasText) {
      // Integer members only: no `$text` (so no textScore — rows come in `_id`
      // order); a term that gives no integer arm matches nothing.
      const match =
        branches.length === 0
          ? { _id: { $in: [] } }
          : branches.length === 1
            ? branches[0]!
            : { $or: branches };
      return { stage: { $match: match }, relevance: UNRANKED_ORDER };
    }
    const textMatch = {
      $text: {
        $search:
          index.match === "all" ? mongoRequireEveryTerm(text, index.name) : searchTermFlat(text),
      },
    };
    return {
      stage: { $match: branches.length > 0 ? { $or: [textMatch, ...branches] } : textMatch },
      relevance: relevanceOrder(
        arms.map(({ path, min, max }) =>
          min === max
            ? { $eq: [`$${path}`, min] }
            : { $and: [{ $gte: [`$${path}`, min] }, { $lte: [`$${path}`, max] }] },
        ),
      ),
    };
  }
  // Atlas Search (search_text / dynamic_text). The index's declared `strategy`
  // locks the query shape — there is no query-time mode switching.
  const searchIndex = index as TSearchIndex;
  const integerMembers = host.getIntegerSearchMembers(index);
  const fuzzy = resolveSearchFuzzy(
    searchIndex,
    controls,
    integerMembers.length > 0 && searchTermInteger(text) !== undefined,
  );
  const strategy = searchIndex.strategy ?? "compound";
  const paths = collectSearchPathsCached(searchIndex);

  const fuzzyOpt = fuzzy ? { fuzzy } : {};
  const query = searchTermFlat(text);
  // Shared operator payloads so the flat and `embeddedDocument`-wrapped variants
  // can't drift if the payload shape changes. `text` accepts a single path, an
  // array of paths, or a wildcard; `autocomplete` takes one path.
  const textOp = (path: string | string[] | { wildcard: string }): Document => ({
    text: { query, path, ...fuzzyOpt },
  });
  const autocompleteOp = (path: string): Document => ({
    autocomplete: { query, path, ...fuzzyOpt },
  });
  // Wildcard word match — reaches top-level and `document`-nested string fields,
  // but NOT `embeddedDocuments` (array-of-object) fields.
  const textClause = (): Document => textOp({ wildcard: "*" });
  // Array-of-object fields are only reachable through the `embeddedDocument`
  // operator. `wrapEmbedded` nests one operator per array level on the path
  // (outermost last, so `a` wraps `a.b`); the innermost operator uses the full
  // dotted path.
  const wrapEmbedded = (chain: string[], operator: Document): Document => {
    let wrapped = operator;
    for (let i = chain.length - 1; i >= 0; i--) {
      wrapped = { embeddedDocument: { path: chain[i], operator: wrapped } };
    }
    return wrapped;
  };
  const embeddedTextClause = (chain: string[], leaves: string[]): Document =>
    wrapEmbedded(chain, textOp(leaves.length === 1 ? leaves[0] : leaves));
  const embeddedAutocompleteClause = (chain: string[], leaf: string): Document =>
    wrapEmbedded(chain, autocompleteOp(leaf));

  const wantWord = strategy === "text" || strategy === "compound";
  const wantAutocomplete = strategy === "autocomplete" || strategy === "compound";

  const clauses: Document[] = [];
  if (wantWord) {
    clauses.push(textClause());
    for (const group of paths.arrayGroups) {
      if (group.textLeaves.length > 0) {
        clauses.push(embeddedTextClause(group.chain, group.textLeaves));
      }
    }
  }
  if (wantAutocomplete) {
    for (const path of paths.autocompleteOutside) {
      clauses.push(autocompleteOp(path));
    }
    for (const group of paths.arrayGroups) {
      for (const leaf of group.autocompleteLeaves) {
        clauses.push(embeddedAutocompleteClause(group.chain, leaf));
      }
    }
  }

  // The integer arms next to the text match: `equals` for the exact number,
  // `range` for a prefix range, on the number-mapped member path.
  for (const { path, min, max } of integerArms(integerMembers, text)) {
    clauses.push(
      min === max ? { equals: { path, value: min } } : { range: { path, gte: min, lte: max } },
    );
  }
  let body: Document;
  // Collapse a lone clause (e.g. a `text`-strategy index, or a `compound` index
  // that maps no autocomplete/array field) so it degrades to the prior shape.
  if (clauses.length <= 1) {
    body = clauses[0] ?? textClause();
  } else {
    body = { compound: { should: clauses, minimumShouldMatch: 1 } };
  }
  return { stage: { $search: { index: index.key, ...body } } };
}

/**
 * Resolves query-time fuzzy (typo tolerance) of the text and autocomplete
 * clauses: the `$fuzzy` request control overrides the schema-declared
 * `@db.mongo.search.*` fuzzy. A `numberTerm` (the whole term is a number and
 * the index has integer members) runs without the declared fuzzy — a number
 * term is a number search, and edit-distance matches on text are noise
 * (`180` ≈ `10`); a request `$fuzzy` still applies. Only an edit distance of
 * 1 or 2 is emitted (Atlas rejects 0) — anything else means "no fuzzy".
 */
function resolveSearchFuzzy(
  index: TSearchIndex,
  controls: DbControls | undefined,
  numberTerm: boolean,
): { maxEdits: number } | undefined {
  const override = (controls as Record<string, unknown> | undefined)?.$fuzzy;
  const declared = numberTerm ? undefined : index.fuzzy?.maxEdits;
  const maxEdits = override === undefined ? declared : Number(override);
  return maxEdits === 1 || maxEdits === 2 ? { maxEdits } : undefined;
}

/**
 * Searchable leaves sharing one chain of `embeddedDocuments` array ancestors
 * (outermost → innermost). A leaf `a.b.c` where both `a` and `a.b` are arrays has
 * `chain: ["a", "a.b"]`; a leaf under a single array `x.y` has `chain: ["x"]`.
 * Each chain entry becomes one nested `embeddedDocument` wrapper at query time.
 */
interface TArrayLeafGroup {
  chain: string[];
  textLeaves: string[];
  autocompleteLeaves: string[];
}

interface TCollectedSearchPaths {
  /** Autocomplete leaf paths NOT inside any array (top-level or `document`-nested). */
  autocompleteOutside: string[];
  /** Searchable leaves under `embeddedDocuments` arrays, grouped by array chain. */
  arrayGroups: TArrayLeafGroup[];
}

/**
 * An index's mapping tree is immutable once schema sync builds it, and the index
 * object is cached for the adapter's lifetime — so the walk runs once per index,
 * not once per query (`buildSearchStage` is on the search hot path).
 */
const searchPathsCache = new WeakMap<TSearchIndex, TCollectedSearchPaths>();

function collectSearchPathsCached(index: TSearchIndex): TCollectedSearchPaths {
  let cached = searchPathsCache.get(index);
  if (!cached) {
    cached = collectSearchPaths(index.definition.mappings?.fields);
    searchPathsCache.set(index, cached);
  }
  return cached;
}

/**
 * Walks an index's nested mapping tree, classifying each searchable leaf by how
 * it must be queried: a plain dotted path (top-level / `document`-nested) vs.
 * scoped under an `embeddedDocuments` array root (queried via `embeddedDocument`).
 * Word-matching for non-array fields rides the wildcard `text` clause, so only
 * autocomplete leaves are tracked outside arrays.
 */
function collectSearchPaths(
  fields: Record<string, TSearchFieldMapping | TSearchFieldMapping[]> | undefined,
): TCollectedSearchPaths {
  const out: TCollectedSearchPaths = { autocompleteOutside: [], arrayGroups: [] };
  const byChain = new Map<string, TArrayLeafGroup>();
  const walk = (
    map: Record<string, TSearchFieldMapping | TSearchFieldMapping[]> | undefined,
    prefix: string,
    chain: string[],
  ): void => {
    if (!map) return;
    for (const [key, mapping] of Object.entries(map)) {
      const path = joinPath(prefix, key);
      const list = Array.isArray(mapping) ? mapping : [mapping];
      const embedded = list.find((m) => m.type === "embeddedDocuments");
      const document = list.find((m) => m.type === "document");
      if (embedded?.fields) {
        // Crossing an array boundary — append this array root so a deeper leaf
        // gets one `embeddedDocument` wrapper per array level on its path.
        walk(embedded.fields, path, [...chain, path]);
      } else if (document?.fields) {
        // Single object — same array scope, chain unchanged.
        walk(document.fields, path, chain);
      } else {
        const isAutocomplete = list.some((m) => m.type === "autocomplete");
        const isText = list.some((m) => m.type === "string");
        if (chain.length > 0) {
          const chainKey = chain.join(">");
          let group = byChain.get(chainKey);
          if (!group) {
            group = { chain, textLeaves: [], autocompleteLeaves: [] };
            byChain.set(chainKey, group);
            out.arrayGroups.push(group);
          }
          if (isText) group.textLeaves.push(path);
          if (isAutocomplete) group.autocompleteLeaves.push(path);
        } else if (isAutocomplete) {
          out.autocompleteOutside.push(path);
        }
      }
    }
  };
  walk(fields, "", []);
  return out;
}

/**
 * The `$vectorSearch` stage of a vector search and the filter stages that
 * follow it.
 *
 * Pre-filtering: the request filter's top-level conjuncts (keys, `$and`
 * members) on the index's `@db.search.filter` fields move into the stage's
 * `filter`, so the top-k is taken among matching documents and a page comes
 * back full. A conjunct moves only when `$vectorSearch.filter` evaluates it
 * as a `$match` would: a string / number / boolean / `Date` / `ObjectId`
 * value under `$eq` (or a bare value), `$ne`, `$gt`, `$gte`, `$lt`, `$lte`,
 * `$in`, `$nin` (non-empty lists of such values). Every other conjunct —
 * other fields, `null`, `$regex`, `$or`, relational predicates — still
 * filters AFTER the top-k cut, so such a filter can return a short page. So
 * does one on a `@db.column.collate` field: the stage compares strings
 * exactly, and would drop rows the condition matches.
 *
 * The stage's `limit` covers `$skip` too (the page is cut from its results).
 */
function buildVectorSearchPlan(
  host: TMongoSearchHost,
  vector: number[],
  query: DbQuery,
  indexName?: string,
): { stage: Document; filterStages: Document[] } {
  const controls = query.controls || {};
  const { stage, index } = buildVectorSearchStage(
    host,
    vector,
    indexName,
    controls.$limit as number | undefined,
    controls.$skip as number | undefined,
  );
  const filterPaths = new Set(
    (index.definition.fields ?? [])
      .filter((f) => f.type === "filter" && host.fieldCollation(f.path) === undefined)
      .map((f) => f.path),
  );
  const { pre, rest } = splitVectorPreFilter(query.filter, filterPaths);
  if (pre) {
    (stage.$vectorSearch as Document).filter = pre;
  }
  return { stage, filterStages: mongoFilterStages(rest, filterOptionsOf(host)) };
}

/** Comparison operators `$vectorSearch.filter` evaluates like `$match`. */
const VECTOR_FILTER_OPS = new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin"]);

/**
 * A value `$vectorSearch.filter` compares like `$match` (no `null`, arrays,
 * regexes): a `long`'s Int64 included; a `decimal`'s
 * `Decimal128` is no type the vector index filters on — such a condition
 * runs after the search.
 */
function isVectorFilterValue(value: unknown): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      return (
        (value instanceof Date && !Number.isNaN(value.getTime())) ||
        value instanceof ObjectId ||
        (value as { _bsontype?: unknown } | null)?._bsontype === "Long"
      );
    default:
      return false;
  }
}

/** The `$vectorSearch.filter` form of one field condition, or `undefined` when it cannot move. */
function vectorFilterCondition(value: unknown): Document | undefined {
  if (!isPlainObject(value)) {
    return isVectorFilterValue(value) ? { $eq: value } : undefined;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return undefined;
  for (const [op, operand] of entries) {
    if (!VECTOR_FILTER_OPS.has(op)) return undefined;
    const ok =
      op === "$in" || op === "$nin"
        ? Array.isArray(operand) && operand.length > 0 && operand.every(isVectorFilterValue)
        : isVectorFilterValue(operand);
    if (!ok) return undefined;
  }
  return value;
}

/**
 * Splits a (predicate-free part of a) filter into the conjuncts that become
 * the `$vectorSearch` pre-filter (on `filterPaths`) and the rest. Exported
 * for tests.
 *
 * @internal
 */
export function splitVectorPreFilter(
  filter: FilterExpr | undefined,
  filterPaths: ReadonlySet<string>,
): { pre?: Document; rest: FilterExpr } {
  if (!filter || filterPaths.size === 0) {
    return { rest: filter ?? {} };
  }
  const pre: Document[] = [];
  const rest: FilterExpr[] = [];
  const visit = (node: FilterExpr) => {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "$and" && Array.isArray(value)) {
        for (const child of value as FilterExpr[]) visit(child);
        continue;
      }
      const part = { [key]: value } as FilterExpr;
      const condition =
        !key.startsWith("$") && filterPaths.has(key) && !containsRelationFilter(part)
          ? vectorFilterCondition(value)
          : undefined;
      if (condition) {
        pre.push({ [key]: condition });
      } else {
        rest.push(part);
      }
    }
  };
  visit(filter);
  if (pre.length === 0) {
    return { rest: filter };
  }
  return { pre: pre.length === 1 ? pre[0] : { $and: pre }, rest: andFilters(...rest) };
}

/** Builds a $vectorSearch aggregation stage from a pre-computed vector. */
// oxlint-disable-next-line max-params
function buildVectorSearchStage(
  host: TMongoSearchHost,
  vector: number[],
  indexName?: string,
  limit?: number,
  skip?: number,
): { stage: Document; index: TSearchIndex } {
  const index = findVectorIndex(host, indexName);
  if (!index) {
    throw vectorIndexNotFound(indexName);
  }

  let vectorField: { path: string } | undefined;
  if (index.definition.fields) {
    for (const f of index.definition.fields) {
      if (f.type === "vector") {
        vectorField = f;
        break;
      }
    }
  }
  if (!vectorField) {
    throw new Error(`Vector index "${index.name}" has no vector field`);
  }

  // The page is `$skip` + `$limit` into the top-k, so the top-k must cover both.
  // Atlas caps `numCandidates` at 10000 (and it must be >= `limit`).
  const topK = (skip || 0) + (limit || 20);
  return {
    stage: {
      $vectorSearch: {
        index: index.key,
        path: vectorField.path,
        queryVector: vector,
        numCandidates: Math.max(topK, Math.min(Math.max(topK * 10, 100), 10_000)),
        limit: topK,
      },
    },
    index,
  };
}

// ── Shared pipeline runners ──────────────────────────────────────────────────

/** How a search runner treats the leading stage's results. */
interface TSearchRunOptions {
  /**
   * A `$vectorSearch`: its score rides in {@link SCORE_FIELD} (the caller
   * renames it to `$score`); `threshold` keeps the rows whose score reaches it.
   */
  vector?: { threshold?: number };
  /**
   * The order without a `$sort`: relevance for a classic `$text` match, `_id`
   * under `$rank: false`; none keeps the leading stage's order.
   */
  defaultOrder?: TSortStages;
  /** The filter stages after the leading stage (default: the whole request filter). */
  filterStages?: Document[];
}

/**
 * The computed fields a page's `$select` keeps: the vector score, or a
 * `$snippet`'s helper fields ({@link withSnippets} turns them into `$snippet`).
 */
function keptFields(vector: boolean, snippet: TResolvedSnippet | undefined): string[] {
  if (vector) return [SCORE_FIELD];
  return snippet ? [SNIPPET_HIGHLIGHTS, SNIPPET_TEXT] : [];
}

/** The order of a search: an explicit `$sort` (with its `$nulls` placement flags) replaces the default. */
function searchOrder(controls: DbControls, defaultOrder: TSortStages | undefined): TSortStages {
  const explicit = sortStages(controls);
  return explicit.stages.length > 0 || !defaultOrder ? explicit : defaultOrder;
}

/** Runs a search/vector pipeline and returns results. Shared by search + vectorSearch. */
async function runSearchPipeline(
  host: TMongoSearchHost,
  stage: Document,
  query: DbQuery,
  label: string,
  { vector, defaultOrder, filterStages }: TSearchRunOptions = {},
): Promise<Array<Record<string, unknown>>> {
  const controls = query.controls || {};
  const snippet = controls.$snippet;
  const pipeline: Document[] = [snippet ? withHighlight(stage, snippet) : stage];
  if (vector) {
    pipeline.push(...vectorScoreStages(vector.threshold));
  }
  pipeline.push(...(filterStages ?? mongoFilterStages(query.filter, filterOptionsOf(host))));
  const { stages: sorted, cleanup } = searchOrder(controls, defaultOrder);
  pipeline.push(...sorted);
  if (controls.$skip) {
    pipeline.push({ $skip: controls.$skip });
  }
  const limit = controls.$limit ?? 1000;
  if (limit === 0) return [];
  pipeline.push({ $limit: limit });
  if (cleanup) pipeline.push(cleanup);
  if (snippet) pipeline.push(snippetStage(snippet));
  pushProjection(pipeline, controls, keptFields(!!vector, snippet));

  host._log(`aggregate (${label})`, pipeline);
  return wrapInvalidQuery(() =>
    host.collection
      .aggregate(pipeline, { ...boundedBatch(limit), ...host._readOpts(query) })
      .toArray(),
  );
}

/**
 * Runs a search/vector pipeline with its total count. Shared by searchWithCount + vectorSearchWithCount.
 *
 * The rows and the count come from one `$facet` over the filtered results —
 * except for an Atlas `$search` with no filter after it: the page is read
 * directly (cut by `$skip` / `$limit` instead of fetching every hit into a
 * `$facet`) and the total comes from the search metadata (`$searchMeta`,
 * `count: total` — the same counts `$$SEARCH_META` reports), concurrently
 * outside a transaction. A `$snippet` search with a filter reads the page and
 * the count apart too: its search stage highlights, and a `$facet` holds every
 * matching document.
 */
async function runSearchWithCountPipeline(
  host: TMongoSearchHost,
  stage: Document,
  query: DbQuery,
  label: string,
  { vector, defaultOrder, filterStages }: TSearchRunOptions = {},
): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
  const controls = query.controls || {};
  const snippet = controls.$snippet;

  const preStages = vector ? vectorScoreStages(vector.threshold) : [];

  const { stages: sorted, cleanup } = searchOrder(controls, defaultOrder);
  const dataStages: Document[] = [...sorted];
  if (controls.$skip) {
    dataStages.push({ $skip: controls.$skip });
  }
  if (typeof controls.$limit === "number") {
    dataStages.push(limitStage(controls.$limit));
  }
  if (cleanup) dataStages.push(cleanup);
  if (snippet) dataStages.push(snippetStage(snippet));
  pushProjection(dataStages, controls, keptFields(!!vector, snippet));

  const stages = filterStages ?? mongoFilterStages(query.filter, filterOptionsOf(host));
  const head = snippet ? withHighlight(stage, snippet) : stage;
  const page = controls.$limit === 0 ? undefined : [head, ...stages, ...dataStages];
  if ("$search" in stage && preStages.length === 0 && stages.every(isNoopMatch)) {
    return runSearchWithMeta(host, stage, query, page && [head, ...dataStages], label);
  }
  if (snippet) {
    const { data, counted } = await runTwo(host, query, label, page, [
      stage,
      ...stages,
      { $count: "count" },
    ]);
    return { data, count: (counted[0]?.count as number | undefined) ?? 0 };
  }

  const pipeline: Document[] = [
    stage,
    ...preStages,
    ...stages,
    {
      $facet: {
        data: dataStages,
        meta: [{ $count: "count" }],
      },
    },
  ];

  host._log(`aggregate (${label})`, pipeline);
  const result = await wrapInvalidQuery(() =>
    host.collection.aggregate(pipeline, host._readOpts(query)).toArray(),
  );
  return {
    data: result[0]?.data || [],
    count: result[0]?.meta[0]?.count || 0,
  };
}

/** A `{ $match: {} }` stage (what an empty filter renders as). */
function isNoopMatch(stage: Document): boolean {
  const match = (stage as { $match?: Document }).$match;
  return match !== undefined && Object.keys(stage).length === 1 && Object.keys(match).length === 0;
}

/** Search-with-count of an unfiltered Atlas `$search` (`stage`): the page `pipeline` plus `$searchMeta`'s total. */
// oxlint-disable-next-line max-params -- internal helper of runSearchWithCountPipeline
async function runSearchWithMeta(
  host: TMongoSearchHost,
  stage: Document,
  query: DbQuery,
  pipeline: Document[] | undefined,
  label: string,
): Promise<{ data: Array<Record<string, unknown>>; count: number }> {
  const meta: Document[] = [
    { $searchMeta: { ...(stage.$search as Document), count: { type: "total" } } },
  ];
  const { data, counted } = await runTwo(host, query, label, pipeline, meta);
  const total = (counted[0]?.count as { total?: unknown } | undefined)?.total;
  return { data, count: Number(total ?? 0) };
}

/**
 * Two aggregations of one read — concurrently, or one after the other in a
 * transaction (a session runs one operation at a time). No `pipeline`
 * (`$limit: 0`): only the count runs.
 */
// oxlint-disable-next-line max-params -- internal helper of the counting runners
async function runTwo(
  host: TMongoSearchHost,
  query: DbQuery,
  label: string,
  pipeline: Document[] | undefined,
  counting: Document[],
): Promise<{ data: Document[]; counted: Document[] }> {
  host._log(`aggregate (${label})`, pipeline, counting);
  const run = (p: Document[]) =>
    wrapInvalidQuery(() => host.collection.aggregate(p, host._readOpts(query)).toArray());
  if (!pipeline) return { data: [], counted: await run(counting) };
  if (inSession(host)) {
    const data = await run(pipeline);
    return { data, counted: await run(counting) };
  }
  const [data, counted] = await Promise.all([run(pipeline), run(counting)]);
  return { data, counted };
}

/**
 * A `$text` search with every word required (`@db.index.fulltext.match
 * "all"`): each word becomes a phrase — MongoDB AND-s phrases,
 * matching them as written (no stemming). A `"quoted phrase"` stays one phrase;
 * a word is split on non-letter, non-digit characters first.
 *
 * A group of alternatives (`a|b`, {@link searchTermGroups}) cannot be
 * expressed — one `$text` has no OR among its required words — and is
 * refused with `NOT_SUPPORTED` (path `$search`; moost-db: 400), naming the
 * index `indexName`.
 */
export function mongoRequireEveryTerm(text: string, indexName: string): string {
  const parts: string[] = [];
  for (const group of searchTermGroups(text)) {
    if (group.length > 1) {
      throw new DbError("NOT_SUPPORTED", [
        {
          path: "$search",
          message: `Search index "${indexName}" requires every word (@db.index.fulltext.match "all"): MongoDB's $text cannot search the alternatives "${group.join("|")}"`,
        },
      ]);
    }
    const token = group[0]!;
    const phrase = searchTermPhrase(token);
    if (phrase !== undefined) {
      const words = phrase.replace(/["\\]/g, " ").trim();
      if (words) parts.push(`"${words}"`);
      continue;
    }
    // A word is split on everything but letters and digits (`e-mail`, `quok*`,
    // `-dog`): each piece becomes its own required phrase.
    for (const piece of token.split(/[^\p{L}\p{N}]+/u)) {
      if (piece) parts.push(`"${piece}"`);
    }
  }
  return parts.join(" ");
}

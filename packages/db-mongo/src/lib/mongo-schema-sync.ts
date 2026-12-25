import {
  ObjectId,
  type Collection,
  type CreateIndexesOptions,
  type Db,
  type Document,
} from "mongodb";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import {
  isAtscriptDbView,
  createFailureCollector,
  parseDefaultLiteral,
  createChangeRecorder,
  type AtscriptDbView,
  type TColumnDiff,
  type TSyncColumnResult,
  type TDbCollation,
  type TDbFieldMeta,
  type TDbObjectKind,
  type TExistingTableOption,
  type TSyncIndexesOptions,
  type TIndexChange,
  type TGenericLogger,
} from "@atscript/db";
import {
  INDEX_PREFIX,
  isPlainIndex,
  mongoCollationOf,
  mongoIndexKey,
  type TMongoCollation,
  type TMongoIndex,
  type TPlainIndex,
  type TMongoSearchIndexDefinition,
  type TSearchFieldMapping,
} from "./mongo-types";
import { isSearchUnavailable } from "./mongo-errors";
import { hasAncestorIn, isArrayPath, joinPath } from "./path-utils";
import { buildViewPipeline } from "./mongo-view-pipeline";
import {
  isLiveSeries,
  liveSeriesOptions,
  rowsCollection,
  dropSeriesCopy,
  recreateSeries,
  type TSeriesHost,
} from "./timeseries";

// ── Host interface ───────────────────────────────────────────────────────────

export interface TMongoSchemaSyncHost {
  readonly db: Db;
  readonly collection: Collection<any>;
  readonly _table: {
    readonly tableName: string;
    readonly indexes: ReadonlyMap<
      string,
      {
        key: string;
        name: string;
        type: string;
        fields: ReadonlyArray<{
          name: string;
          sort: "asc" | "desc";
          weight?: number;
          optional?: boolean;
          designType?: string;
          integer?: boolean;
        }>;
        language?: string;
      }
    >;
    readonly flatMap: ReadonlyMap<string, TAtscriptAnnotatedType>;
    readonly isExternal?: boolean;
    getMetadata(): {
      documentPath(path: string): string;
      /** Per-column write formatters (physical name → fn) — a default is backfilled in its storage form. */
      readonly toStorageFormatters?: ReadonlyMap<string, (value: unknown) => unknown>;
    };
  };
  readonly _mongoIndexes: ReadonlyMap<string, TMongoIndex>;
  /** A field's `@db.column.collate` (physical or logical path); see {@link indexCollation}. */
  fieldCollation?(field: string): TDbCollation | undefined;
  _getSessionOpts(): Record<string, unknown>;
  _log(...args: unknown[]): void;
  readonly logger: Pick<TGenericLogger, "warn">;
  resolveTableName(includeSchema?: boolean): string;
  collectionExists(): Promise<boolean>;
  ensureCollectionExists(): Promise<void>;
  collectionCreateOptions(): Record<string, unknown>;
  clearCollectionCache(): void;
  readonly seriesHost: TSeriesHost;
}

// ── Constants ────────────────────────────────────────────────────────────────

export const DESTRUCTIVE_OPTION_KEYS: ReadonlySet<string> = new Set([
  "capped",
  "capped.size",
  "capped.max",
]);

// ── Private types ────────────────────────────────────────────────────────────

interface TRemoteMongoIndex {
  v: number;
  key: { _fts: "text"; _ftsx: 1 } | Record<string, number>;
  name: string;
  weights?: Record<string, number>;
  default_language?: string;
  textIndexVersion: number;
  /** Surfaced from listIndexes() so reconciliation can detect option drift. */
  unique?: boolean;
  /** Surfaced from listIndexes() so a plain→present-only change is migrated. */
  partialFilterExpression?: Record<string, unknown>;
  /** Surfaced from listIndexes() so a collation change is migrated. */
  collation?: { locale?: string; strength?: number };
}

interface TRemoteMongoSearchIndex {
  id: string;
  name: string;
  type: "search" | "vectorSearch";
  status: string;
  queryable: boolean;
  latestDefinition: TMongoSearchIndexDefinition;
}

// ── Table existence ──────────────────────────────────────────────────────────

export async function tableExistsImpl(host: TMongoSchemaSyncHost): Promise<boolean> {
  const { series, db, tableName } = host.seriesHost;
  // (schema sync finishes a recreate that stopped: no table to create)
  return series ? (await rowsCollection(db, tableName)) !== undefined : host.collectionExists();
}

// ── Table options ────────────────────────────────────────────────────────────

export function getDesiredTableOptionsImpl(cappedOptions?: {
  size: number;
  max?: number;
}): TExistingTableOption[] {
  if (!cappedOptions) {
    return [];
  }
  const opts: TExistingTableOption[] = [
    { key: "capped", value: "true" },
    { key: "capped.size", value: String(cappedOptions.size) },
  ];
  if (cappedOptions.max !== undefined) {
    opts.push({ key: "capped.max", value: String(cappedOptions.max) });
  }
  return opts;
}

export async function getExistingTableOptionsImpl(
  host: TMongoSchemaSyncHost,
  tableName?: string,
): Promise<TExistingTableOption[]> {
  if (host.seriesHost.series) {
    return liveSeriesOptions(host.db, tableName ?? host._table.tableName);
  }
  const cols = await host.db
    .listCollections({ name: tableName ?? host._table.tableName }, { nameOnly: false })
    .toArray();
  if (cols.length === 0) {
    return [];
  }
  const collOpts = cols[0].options;
  if (!collOpts?.capped) {
    return [];
  }
  const opts: TExistingTableOption[] = [{ key: "capped", value: "true" }];
  if (collOpts.size !== undefined) {
    opts.push({ key: "capped.size", value: String(collOpts.size) });
  }
  if (collOpts.max !== undefined) {
    opts.push({ key: "capped.max", value: String(collOpts.max) });
  }
  return opts;
}

// ── Table / view creation ────────────────────────────────────────────────────

export async function ensureTableImpl(host: TMongoSchemaSyncHost, table: any): Promise<void> {
  // Structural check (never `instanceof`): a bundle may carry two copies of
  // @atscript/db, and a false `instanceof` would create a plain collection here.
  if (isAtscriptDbView(table) && !table.isExternal) {
    return ensureView(host, table as AtscriptDbView);
  }
  return host.ensureCollectionExists();
}

/** Whether the collection has at least one document (exact — `findOne`, not the estimated count). */
export async function hasRowsImpl(
  host: TMongoSchemaSyncHost,
  tableName?: string,
): Promise<boolean> {
  const doc = await host.db
    .collection(tableName ?? host.resolveTableName(false))
    .findOne({}, { projection: { _id: 1 }, ...host._getSessionOpts() });
  return doc !== null;
}

/**
 * Documents `fields` cannot identify (see `BaseDbAdapter.countKeyViolations`):
 * those missing one of them or holding `null`, plus every document sharing
 * its values with another — one `$facet` aggregation.
 */
export async function countKeyViolationsImpl(
  host: TMongoSchemaSyncHost,
  fields: readonly string[],
  tableName?: string,
): Promise<number> {
  // (a table that gives up its key asks nothing of the rows)
  if (fields.length === 0) return 0;
  const key = Object.fromEntries(fields.map((f, i) => [`k${i}`, `$${f}`]));
  const [result] = await host.db
    .collection(tableName ?? host.resolveTableName(false))
    .aggregate<{ nulls: Array<{ n: number }>; dups: Array<{ n: number }> }>(
      [
        {
          $facet: {
            nulls: [{ $match: { $or: fields.map((f) => ({ [f]: null })) } }, { $count: "n" }],
            dups: [
              { $match: { $and: fields.map((f) => ({ [f]: { $ne: null } })) } },
              { $group: { _id: key, n: { $sum: 1 } } },
              { $match: { n: { $gt: 1 } } },
              { $group: { _id: null, n: { $sum: "$n" } } },
            ],
          },
        },
      ],
      host._getSessionOpts(),
    )
    .toArray();
  return (result?.nulls[0]?.n ?? 0) + (result?.dups[0]?.n ?? 0);
}

/** Kind of the object stored under `name` (`listCollections` reports views as `"view"`). */
export async function getObjectKindImpl(
  host: TMongoSchemaSyncHost,
  name: string,
): Promise<TDbObjectKind | undefined> {
  const cols = await host.db.listCollections({ name }, { nameOnly: true }).toArray();
  const type = (cols[0] as { type?: string } | undefined)?.type;
  if (type === undefined) {
    return undefined;
  }
  return type === "view" ? "view" : "table";
}

/** Creates a MongoDB view from the AtscriptDbView's view plan (pipeline: {@link buildViewPipeline}). */
async function ensureView(host: TMongoSchemaSyncHost, view: AtscriptDbView): Promise<void> {
  const exists = await host.collectionExists();
  if (exists) {
    return;
  }

  const plan = view.viewPlan;
  const pipeline = buildViewPipeline(view);

  host._log("createView", host._table.tableName, plan.entryTable, pipeline);
  await host.db.createCollection(host._table.tableName, {
    viewOn: plan.entryTable,
    pipeline,
  });
}

// ── Drop / rename / recreate ─────────────────────────────────────────────────

export async function dropTableImpl(host: TMongoSchemaSyncHost): Promise<void> {
  await dropSeriesCopy(host.db, host._table.tableName);
  host._log("drop", host._table.tableName);
  await host.collection.drop();
  host.clearCollectionCache();
}

export async function dropViewByNameImpl(
  host: TMongoSchemaSyncHost,
  viewName: string,
): Promise<void> {
  host._log("dropView", viewName);
  try {
    await host.db.collection(viewName).drop();
  } catch {
    // View may not exist — ignore
  }
}

export async function dropTableByNameImpl(
  host: TMongoSchemaSyncHost,
  tableName: string,
): Promise<void> {
  host._log("dropByName", tableName);
  await dropSeriesCopy(host.db, tableName);
  try {
    await host.db.collection(tableName).drop();
  } catch {
    // Collection may not exist — ignore
  }
}

export async function recreateTableImpl(host: TMongoSchemaSyncHost): Promise<void> {
  if (host.seriesHost.series) {
    await recreateSeries(host.seriesHost);
    return;
  }
  const tableName = host._table.tableName;
  host._log("recreateTable", tableName);
  const tempName = `${tableName}__tmp_${Date.now()}`;

  // Build the new collection under the temp name with the current options
  // (e.g. new capped size/max), copy the documents into it server-side, then
  // swap it in with one atomic rename. The original is untouched until the
  // swap, so a failed step only drops the temp collection.
  await host.db.createCollection(tempName, host.collectionCreateOptions());
  try {
    await host.db
      .collection(tableName)
      .aggregate([{ $merge: { into: tempName } }])
      .toArray();
    await host.db.renameCollection(tempName, tableName, { dropTarget: true });
  } catch (error) {
    await dropTableByNameImpl(host, tempName);
    throw error;
  }
}

export async function renameTableImpl(host: TMongoSchemaSyncHost, oldName: string): Promise<void> {
  const newName = host.resolveTableName(false);
  // Already renamed by an earlier run that stopped before recording it.
  if (!(await getObjectKindImpl(host, oldName)) && (await getObjectKindImpl(host, newName))) return;
  host._log("renameTable", oldName, "→", newName);
  await host.db.renameCollection(oldName, newName);
  host.clearCollectionCache();
}

// ── Column sync ──────────────────────────────────────────────────────────────

export async function syncColumnsImpl(
  host: TMongoSchemaSyncHost,
  diff: TColumnDiff,
): Promise<TSyncColumnResult> {
  const renamed: string[] = [];
  const added: string[] = [];

  // Renames — use $rename operator. $rename does not support array-positional
  // operators; fields crossing an array boundary need a separate aggregation-
  // pipeline update. Fall back to a flat $rename for non-array paths and skip
  // (with a log) anything that would cross an array — Mongo would reject it.
  // In order: schema sync repeats the renames of an unfinished run first.
  const renames: Array<[from: string, to: string]> = [];
  for (const r of diff.renamed) {
    if (pathCrossesArray(host._table.flatMap, r.field.path)) {
      host._log(
        "syncColumns: skipping $rename for array-element field",
        r.oldName,
        "→",
        r.field.physicalName,
        "(Mongo $rename cannot traverse arrays)",
      );
      continue;
    }
    renames.push([r.oldName, r.field.physicalName]);
    renamed.push(r.field.physicalName);
  }
  const backfills = diff.added
    .map((field) => ({ field, value: resolveSyncDefault(host, field) }))
    .filter(({ value }) => value !== undefined);
  if ((renamed.length > 0 || backfills.length > 0) && (await isLiveSeries(host.seriesHost))) {
    // The rows of a series are changed in a copy only. Each stage leaves a row
    // it has nothing to do for as it is: rows may have the new names already
    // (new code wrote them, or an earlier run stopped after the copy).
    const orElse = (path: string, value: unknown, other: unknown) => ({
      $cond: [{ $eq: [{ $type: `$${path}` }, "missing"] }, other, value],
    });
    const stages: Document[] = renames.flatMap(([from, to]) => [
      { $set: { [to]: orElse(from, `$${from}`, `$${to}`) } },
      { $unset: from },
    ]);
    for (const { field, value } of backfills) {
      const path = host._table.getMetadata().documentPath(field.path);
      stages.push({ $set: { [path]: orElse(path, `$${path}`, { $literal: value }) } });
    }
    await recreateSeries(host.seriesHost, stages);
    return { added: diff.added.map((f) => f.physicalName), renamed };
  }
  if (renamed.length > 0) {
    // Without the indexes over the old names (`syncIndexes` builds the new
    // ones): a unique one refuses the second row that no longer has the field.
    await dropIndexesForColumnsImpl(
      host,
      renames.map(([from]) => from),
    );
    for (const spec of renameSteps(renames)) {
      await host.collection.updateMany({}, { $rename: spec }, host._getSessionOpts());
    }
  }

  // Adds — see defaultBackfill. (A derived field never appears here: it
  // stores nothing on a document adapter and schema sync leaves it out of
  // the diff — `TableMetadata.columnDescriptors`.)
  for (const { field, value } of backfills) {
    await defaultBackfill(host, field.path, value);
  }
  for (const field of diff.added) added.push(field.physicalName);

  return { added, renamed };
}

/** `$rename` documents to run one after the other: one names a field only once. */
function renameSteps(renames: ReadonlyArray<[from: string, to: string]>): Record<string, string>[] {
  const steps: Record<string, string>[] = [];
  let names = new Set<string>();
  for (const [from, to] of renames) {
    if (steps.length === 0 || names.has(from) || names.has(to)) {
      steps.push({});
      names = new Set();
    }
    steps.at(-1)![from] = to;
    names.add(from).add(to);
  }
  return steps;
}

/**
 * Backfills an added field's `@db.default` literal where the field is
 * missing — a stored value is never overwritten. Optional fields without a
 * default get no backfill (absent = "optional" in Mongo). A path crossing an
 * array narrows the innermost `$[]` to an `arrayFilters` element missing the
 * sub-path; outer arrays keep `$[]`, so empty arrays are a no-op (a bare
 * dotted path into an empty array is rejected with code 28).
 */
async function defaultBackfill(
  host: TMongoSchemaSyncHost,
  logicalPath: string,
  value: unknown,
): Promise<void> {
  const segments = positionalSegments(host, logicalPath);
  const inner = segments.lastIndexOf("$[]");
  const opts = host._getSessionOpts();
  if (inner === -1) {
    const path = segments.join(".");
    await host.collection.updateMany(
      { [path]: { $exists: false } },
      { $set: { [path]: value } },
      opts,
    );
    return;
  }
  segments[inner] = "$[backfill]";
  const rest = segments.slice(inner + 1).join(".");
  await host.collection.updateMany(
    {},
    { $set: { [segments.join(".")]: value } },
    { ...opts, arrayFilters: [{ [`backfill.${rest}`]: { $exists: false } }] },
  );
}

export async function dropColumnsImpl(
  host: TMongoSchemaSyncHost,
  columns: string[],
): Promise<void> {
  if (columns.length === 0) {
    return;
  }
  // When an embedded object (or array-of-objects) is removed wholesale, flatMap
  // tracks both the container path and its descendant leaves, so all of them
  // arrive here (e.g. `groupContact` plus `groupContact.email`). Mongo rejects an
  // update that touches a path and its descendant together ("would create a
  // conflict", code 40), so keep only the shallowest dropped paths — unsetting a
  // parent already removes its whole subtree. Array-leaf drops whose parent array
  // stays are untouched (the parent isn't in the set), so $[] handling still applies.
  const dropped = new Set(columns);
  const minimal = columns.filter((col) => !hasAncestorIn(col, dropped));
  if (await isLiveSeries(host.seriesHost)) {
    await recreateSeries(host.seriesHost, [{ $unset: minimal }]);
    return;
  }
  const unsetSpec: Record<string, ""> = {};
  for (const col of minimal) {
    // The dropped leaf is gone from flatMap, but its array ancestors usually
    // remain (we're dropping a sub-field, not the parent array). The stored
    // path is probed as-is and never renamed — an old logical path under a
    // renamed parent must unset nothing, not the live renamed data.
    unsetSpec[positionalSegments(host, col, col).join(".")] = "";
  }
  await host.collection.updateMany({}, { $unset: unsetSpec }, host._getSessionOpts());
}

/**
 * Drops the managed indexes over any of `columns` (or a path under one).
 * Schema sync calls it before {@link dropColumnsImpl}: a unique index on a
 * required field indexes a `$unset` document as `null`, so the second one
 * collides (E11000) — e.g. the old key field's `__pk` index when a `@meta.id`
 * move removes that field. `syncIndexesImpl` then builds what the model wants.
 */
export async function dropIndexesForColumnsImpl(
  host: TMongoSchemaSyncHost,
  columns: string[],
): Promise<void> {
  const dropped = new Set(columns);
  let existing: TRemoteMongoIndex[];
  try {
    existing = (await host.collection.listIndexes().toArray()) as TRemoteMongoIndex[];
  } catch (error) {
    // NamespaceNotFound — no collection, no indexes
    if ((error as { code?: number }).code === 26) return;
    throw error;
  }
  for (const remote of existing) {
    if (remote.name.startsWith(INDEX_PREFIX) && coversAny(remote.key, remote.weights, dropped)) {
      host._log("dropIndex", remote.name);
      await host.collection.dropIndex(remote.name);
    }
  }
}

/**
 * The segments of a field's physical document path with `$[]` after every
 * segment whose logical prefix is an array in the flatMap — Mongo's
 * all-positional operator walks every element. `physicalPath` defaults to
 * the logical path's document path (same segment count).
 */
function positionalSegments(
  host: TMongoSchemaSyncHost,
  logicalPath: string,
  physicalPath = host._table.getMetadata().documentPath(logicalPath),
): string[] {
  const logical = logicalPath.split(".");
  const physical = physicalPath.split(".");
  const out: string[] = [];
  let prefix = "";
  for (let i = 0; i < logical.length; i++) {
    out.push(physical[i]!);
    prefix = joinPath(prefix, logical[i]!);
    if (i < logical.length - 1 && isArrayPath(host._table.flatMap, prefix)) {
      out.push("$[]");
    }
  }
  return out;
}

/** Returns true if any non-leaf segment of the path is typed as an array. */
export function pathCrossesArray(
  flatMap: TMongoSchemaSyncHost["_table"]["flatMap"],
  logicalPath: string,
): boolean {
  const segments = logicalPath.split(".");
  if (segments.length < 2) {
    return false;
  }
  let prefix = "";
  for (let i = 0; i < segments.length - 1; i++) {
    prefix = joinPath(prefix, segments[i]!);
    if (isArrayPath(flatMap, prefix)) {
      return true;
    }
  }
  return false;
}

/** Resolves a field's default value for bulk $set during column sync. */
function resolveSyncDefault(host: TMongoSchemaSyncHost, field: TDbFieldMeta): unknown {
  if (!field.defaultValue) {
    // No @db.default.* — leave existing docs alone. For optional fields this
    // matches Mongo's "missing = absent" semantics; for required fields the
    // missing value will be caught by validation on next write rather than
    // silently backfilled with null.
    return undefined;
  }
  if (field.defaultValue.kind === "value") {
    // The insert path's coercion and storage form, so backfilled values match
    // what new inserts store (a decimal a `Decimal128`, a long an Int64).
    const value = parseDefaultLiteral(field.designType, field.defaultValue.value);
    const toStorage = host._table.getMetadata().toStorageFormatters?.get(field.physicalName);
    return toStorage ? toStorage(value) : value;
  }
  // Function defaults (increment, uuid, now) can't be bulk-applied retroactively
  return undefined;
}

/**
 * Whether an index's fields include one of `paths` or a path under one —
 * a text index lists its fields in `weights` (its key is `_fts` / `_ftsx`).
 */
function coversAny(
  key: Record<string, unknown>,
  weights: Record<string, number> | undefined,
  paths: ReadonlySet<string>,
): boolean {
  return [...Object.keys(key), ...Object.keys(weights ?? {})].some(
    (f) => paths.has(f) || hasAncestorIn(f, paths),
  );
}

// ── Index sync ───────────────────────────────────────────────────────────────

/** The `__pk` unique index of non-`_id` `@meta.id` fields. */
const PK_INDEX = mongoIndexKey("unique", "__pk");

/**
 * Reconciles the managed indexes with the model. `opts` (schema sync, safe
 * mode) names the indexes that stay as they are — neither dropped, replaced
 * nor created — because the change they depend on was skipped: the `__pk`
 * index of a skipped key rebuild, the indexes over a column whose type change
 * is pending (its present-only filter is typed).
 */
export async function syncIndexesImpl(
  host: TMongoSchemaSyncHost,
  opts?: TSyncIndexesOptions,
  dryRun = false,
): Promise<TIndexChange[]> {
  /** Indexes dropped because their definition drifted — their re-creation is a rebuild. */
  const replaced = new Set<string>();
  if (dryRun) {
    const exists = await host.db
      .listCollections({ name: host.collection.collectionName }, { nameOnly: true })
      .hasNext();
    if (!exists) {
      return [];
    }
  } else {
    await host.ensureCollectionExists();
  }

  // Merge generic indexes with MongoDB-specific indexes
  const allIndexes = new Map<string, TMongoIndex>();

  // Convert generic table indexes to MongoDB format
  for (const [key, index] of host._table.indexes.entries()) {
    const fields: TPlainIndex["fields"] = {};
    const weights: Record<string, number> = {};
    let mongoType: TPlainIndex["type"];
    if (index.type === "fulltext") {
      mongoType = "text";
      // Integer members are matched by number, never part of the text
      // index; an index of integer members only has no physical artifact.
      const textFields = index.fields.filter((f) => !f.integer);
      if (textFields.length === 0) continue;
      for (const f of textFields) {
        fields[f.name] = "text";
        // Default every field's weight to 1 (MongoDB's implicit default). This
        // keeps re-sync idempotent: listIndexes() reports unweighted fields as
        // weight 1, so omitting them here would make objMatch() churn the index
        // on every sync.
        weights[f.name] = f.weight ?? 1;
      }
    } else if (index.type === "geo") {
      // @db.index.geo → 2dsphere over the GeoJSON-stored field.
      mongoType = "2dsphere";
      for (const f of index.fields) {
        fields[f.name] = "2dsphere";
      }
    } else {
      mongoType = index.type as "plain" | "unique";
      // The field's declared direction (`@db.index.plain 'name', 'desc'`): it
      // decides which mixed-direction compound sorts the index serves.
      for (const f of index.fields) {
        fields[f.name] = f.sort === "desc" ? -1 : 1;
      }
    }
    // A unique index on optional field(s) becomes a *partial* unique index so
    // many value-less rows coexist (matching SQL's NULLS DISTINCT default);
    // present values stay unique. Plain unique indexes (all fields required)
    // and non-unique indexes get no filter.
    const partialFilterExpression =
      index.type === "unique" ? buildPresentOnlyFilter(index.fields) : undefined;
    allIndexes.set(key, {
      key,
      name: index.name,
      type: mongoType,
      fields,
      weights,
      ...(partialFilterExpression ? { partialFilterExpression } : {}),
      ...(index.type === "fulltext" && index.language ? { defaultLanguage: index.language } : {}),
    });
  }

  // Add MongoDB-specific indexes (search, vector, text from adapter scanning)
  for (const [key, index] of host._mongoIndexes.entries()) {
    if (index.type === "text") {
      // Merge adapter-scanned text indexes into any existing generic fulltext
      const existing = allIndexes.get(key);
      if (existing && existing.type === "text") {
        Object.assign(existing.fields, index.fields);
        Object.assign(existing.weights, index.weights);
      } else {
        allIndexes.set(key, index);
      }
    } else {
      allIndexes.set(key, index);
    }
  }

  // ── Sync regular indexes ─────────────────────────────────────────
  const existingIndexes = (await host.collection.listIndexes().toArray()) as TRemoteMongoIndex[];

  const indexesToCreate = new Map(allIndexes);

  const keepColumns = new Set(opts?.keepColumns ?? []);
  const isKept = (name: string, key: Record<string, unknown>, weights?: Record<string, number>) =>
    (opts?.keepPrimaryKey === true && name === PK_INDEX) || coversAny(key, weights, keepColumns);
  const kept = new Set<string>();
  for (const index of allIndexes.values()) {
    if (isPlainIndex(index) && isKept(index.key, index.fields, index.weights)) {
      kept.add(index.key);
    }
  }
  for (const remote of existingIndexes) {
    if (isKept(remote.name, remote.key, remote.weights)) {
      kept.add(remote.name);
    }
  }
  for (const name of kept) {
    indexesToCreate.delete(name);
  }

  // Per-index error isolation: a failing createIndex/dropIndex (e.g. a unique
  // index over duplicate data) must not abort the remaining index maintenance
  // for this collection.
  const { attempt, throwIfAny } = createFailureCollector("index sync");
  const { changes, apply } = createChangeRecorder<TIndexChange>(dryRun, attempt);

  // The collection's default collation (read once, only when an index
  // reports a collation a byte-wise index should not have): an index built
  // without one inherits it, so it counts as byte-wise there.
  let defaultCollation: TRemoteMongoIndex["collation"] | null | undefined;
  const collectionDefaultCollation = async () => {
    if (defaultCollation === undefined) {
      const info = (await host.db
        .listCollections({ name: host.collection.collectionName })
        .next()) as { options?: { collation?: TRemoteMongoIndex["collation"] } } | null;
      defaultCollation = info?.options?.collation ?? null;
    }
    return defaultCollation ?? undefined;
  };

  for (const remote of existingIndexes) {
    if (!remote.name.startsWith(INDEX_PREFIX) || kept.has(remote.name)) {
      continue;
    }
    if (indexesToCreate.has(remote.name)) {
      const local = indexesToCreate.get(remote.name)!;
      if (isPlainIndex(local)) {
        const fieldsMatch = local.type === "text" || objMatch(local.fields, remote.key);
        const weightsMatch = objMatch(local.weights || {}, remote.weights || {});
        // A matching key is NOT sufficient for plain/unique indexes: a change
        // to the unique flag or the present-only partial filter (same fields,
        // different options) must drop + recreate. Without this, an existing
        // plain unique index would never migrate to a partial unique index —
        // listIndexes() reports the same { field: 1 } key, so the old index
        // would be silently kept and the new options never applied.
        const wantedCollation = indexCollation(host, local);
        // A text index: its language (`@db.index.fulltext.language`)
        const optionsMatch =
          local.type === "text"
            ? textLanguage(local.defaultLanguage) === textLanguage(remote.default_language)
            : (local.type === "unique") === (remote.unique === true) &&
              partialFilterEqual(local.partialFilterExpression, remote.partialFilterExpression) &&
              (sameCollation(wantedCollation, remote.collation) ||
                (!wantedCollation &&
                  sameCollation(remote.collation, await collectionDefaultCollation())));
        // Replacing a unique index with one the current data violates (e.g.
        // values that differ only by case under a new 'nocase' collation)
        // would drop the constraint and fail the rebuild: keep it, report.
        const violation =
          fieldsMatch && weightsMatch && optionsMatch
            ? undefined
            : local.type === "unique" && remote.unique === true
              ? await findUniqueViolation(host, local, wantedCollation)
              : undefined;
        if (fieldsMatch && weightsMatch && optionsMatch) {
          indexesToCreate.delete(remote.name);
        } else if (violation !== undefined) {
          indexesToCreate.delete(remote.name);
          // The run reports this as an error, not as index work
          if (dryRun) continue;
          await attempt(`replace unique index "${remote.name}"`, () =>
            Promise.reject(
              new Error(
                `existing documents violate the new index (duplicate key ${JSON.stringify(violation)}); the current index is kept`,
              ),
            ),
          );
        } else if (dryRun) {
          replaced.add(remote.name);
        } else {
          host._log("dropIndex", remote.name);
          if (
            await attempt(`drop index "${remote.name}"`, () =>
              host.collection.dropIndex(remote.name),
            )
          ) {
            replaced.add(remote.name);
          }
        }
      }
    } else {
      await apply({ name: remote.name, action: "drop" }, `drop index "${remote.name}"`, () => {
        host._log("dropIndex", remote.name);
        return host.collection.dropIndex(remote.name);
      });
    }
  }

  // ── Create / update regular indexes ─────────────────────────────
  for (const [key, value] of allIndexes.entries()) {
    if (!isPlainIndex(value) || !indexesToCreate.has(key)) {
      continue;
    }
    let label: string;
    let indexOptions: CreateIndexesOptions;
    const collation = indexCollation(host, value);
    switch (value.type) {
      case "plain": {
        host._log("createIndex", key, value.fields, collation);
        label = `create index "${key}"`;
        indexOptions = { name: key, ...(collation ? { collation } : {}) };
        break;
      }
      case "unique": {
        host._log(
          "createIndex (unique)",
          key,
          value.fields,
          value.partialFilterExpression,
          collation,
        );
        label = `create unique index "${key}"`;
        indexOptions = {
          name: key,
          unique: true,
          ...(value.partialFilterExpression
            ? { partialFilterExpression: value.partialFilterExpression }
            : {}),
          ...(collation ? { collation } : {}),
        };
        break;
      }
      case "text": {
        host._log("createIndex (text)", key, value.fields);
        label = `create text index "${key}"`;
        indexOptions = {
          weights: value.weights,
          name: key,
          ...(value.defaultLanguage ? { default_language: value.defaultLanguage } : {}),
        };
        break;
      }
      case "2dsphere": {
        host._log("createIndex (2dsphere)", key, value.fields);
        label = `create 2dsphere index "${key}"`;
        indexOptions = { name: key };
        break;
      }
    }
    await apply({ name: key, action: replaced.has(key) ? "rebuild" : "add" }, label, () =>
      host.collection.createIndex(value.fields, indexOptions),
    );
  }

  // ── Sync search indexes (Atlas-only) ──
  // Only an unavailable search API is skipped: once listing works, a search
  // index Atlas refuses (an unknown analyzer, …) fails the sync like any
  // other index.
  let existingSearchIndexes: TRemoteMongoSearchIndex[] | undefined;
  try {
    existingSearchIndexes = (await host.collection
      .listSearchIndexes()
      .toArray()) as TRemoteMongoSearchIndex[];
  } catch (error) {
    const skipped = [...allIndexes.values()]
      .filter(({ type }) => type === "dynamic_text" || type === "search_text" || type === "vector")
      .map(({ name }) => `"${name}"`);
    if (skipped.length > 0 && !dryRun) {
      const reason = isSearchUnavailable(error)
        ? "this server has no Atlas Search"
        : `they cannot be listed (${String(error)})`;
      host.logger.warn(
        `[atscript-db-mongo] "${host._table.tableName}": the search indexes ${skipped.join(", ")} are skipped, ${reason}`,
      );
    }
  }
  if (existingSearchIndexes) {
    const toUpdate = new Set<string>();

    for (const remote of existingSearchIndexes) {
      if (!remote.name.startsWith(INDEX_PREFIX)) {
        continue;
      }
      if (indexesToCreate.has(remote.name)) {
        const local = indexesToCreate.get(remote.name)!;
        const right = remote.latestDefinition;
        switch (local.type) {
          case "dynamic_text":
          case "search_text": {
            const left = local.definition;
            if (
              left.analyzer === right.analyzer &&
              fieldsMatch(left.mappings!.fields || {}, right.mappings!.fields || {})
            ) {
              indexesToCreate.delete(remote.name);
            } else {
              toUpdate.add(remote.name);
            }
            break;
          }
          case "vector": {
            if (vectorFieldsMatch(local.definition.fields || [], right.fields || [])) {
              indexesToCreate.delete(remote.name);
            } else {
              toUpdate.add(remote.name);
            }
            break;
          }
          default:
        }
      } else {
        if (remote.status !== "DELETING") {
          await apply({ name: remote.name, action: "drop" }, remote.name, () => {
            host._log("dropSearchIndex", remote.name);
            return host.collection.dropSearchIndex(remote.name);
          });
        }
      }
    }

    for (const [key, value] of indexesToCreate.entries()) {
      switch (value.type) {
        case "dynamic_text":
        case "search_text":
        case "vector": {
          const update = toUpdate.has(key);
          await apply({ name: key, action: update ? "rebuild" : "add" }, key, async () => {
            if (update) {
              host._log("updateSearchIndex", key, value.definition);
              try {
                return await host.collection.updateSearchIndex(key, value.definition);
              } catch (error) {
                // A server outside hosted Atlas may update text indexes only: it asks a vector
                // definition for the `mappings` of a text one. There the index is replaced.
                if (value.type !== "vector" || !/"mappings" is required/.test(String(error))) {
                  throw error;
                }
                host._log("dropSearchIndex", key);
                await host.collection.dropSearchIndex(key);
              }
            }
            host._log("createSearchIndex", key, value.type);
            return host.collection.createSearchIndex({
              name: key,
              type: value.type === "vector" ? "vectorSearch" : "search",
              definition: value.definition,
            });
          });
          break;
        }
        default:
      }
    }
  }

  throwIfAny();
  return changes;
}

// ── Index comparison helpers ─────────────────────────────────────────────────

/**
 * The collation a plain / unique index is built with: the
 * one a query filtering its fields runs with (`mongoCollationOf` over the
 * fields' `@db.column.collate`), so collated queries can use it — `undefined`
 * (byte-wise) when no field is collated. A collated UNIQUE index enforces
 * uniqueness under that collation (`'nocase'`: `"A"` and `"a"` collide).
 * Text and 2dsphere indexes stay byte-wise.
 */
function indexCollation(
  host: TMongoSchemaSyncHost,
  index: TPlainIndex,
): TMongoCollation | undefined {
  if ((index.type !== "plain" && index.type !== "unique") || !host.fieldCollation) {
    return undefined;
  }
  return mongoCollationOf(Object.keys(index.fields).map((field) => host.fieldCollation!(field)));
}

/** Whether two collations are the same (locale + strength; `simple` / none = byte-wise). */
function sameCollation(
  a: TRemoteMongoIndex["collation"] | TMongoCollation,
  b: TRemoteMongoIndex["collation"],
): boolean {
  const la = a?.locale === "simple" ? undefined : a?.locale;
  const lb = b?.locale === "simple" ? undefined : b?.locale;
  return la === lb && (la === undefined || a?.strength === b?.strength);
}

/**
 * One key the unique index `index` would reject in the current data (under
 * `collation`, within its partial filter), or `undefined`. Missing and `null`
 * values collide, as in a unique index.
 */
async function findUniqueViolation(
  host: TMongoSchemaSyncHost,
  index: TPlainIndex,
  collation: TMongoCollation | undefined,
): Promise<unknown> {
  const id: Record<string, unknown> = {};
  for (const field of Object.keys(index.fields)) {
    id[field.replace(/\./g, "__")] = { $ifNull: [`$${field}`, null] };
  }
  const pipeline: Document[] = [
    ...(index.partialFilterExpression ? [{ $match: index.partialFilterExpression }] : []),
    { $group: { _id: id, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $limit: 1 },
  ];
  const [hit] = await host.collection
    .aggregate(pipeline, { allowDiskUse: true, ...(collation ? { collation } : {}) })
    .toArray();
  return hit?._id;
}

/** The smallest `ObjectId`. */
const MIN_OBJECT_ID = new ObjectId("0".repeat(24));

/**
 * The condition "holds a present value" of an index field, by its design
 * type. It excludes BOTH absent and explicit-null values, so a row whose
 * optional field was written as `null` — e.g. by a replace-strategy patch —
 * is still tolerated by the unique constraint.
 *
 * A range from the type's smallest value (a range matches its operand's type
 * only): the server serves `$eq` / `$in` from a partial index only when it can
 * tell that every match is inside the filter, which it cannot for `$type`.
 */
function presentValue({ name, designType }: { name: string; designType?: string }): Document {
  switch (designType) {
    case "string":
      return { $gte: "" };
    case "number":
    case "decimal":
    case "long":
      // Every number: a decimal is a Decimal128, a long an Int64
      return { $gte: -Infinity };
    case "boolean":
      return { $gte: false };
    case "objectId":
      // The adapter stores a top-level one as an ObjectId, a nested one as its hex text
      return name.includes(".") ? { $type: ["objectId", "string"] } : { $gte: MIN_OBJECT_ID };
    default:
      // Unknown / union / object / array: match any present non-null BSON type.
      return {
        $type: [
          "double",
          "string",
          "object",
          "array",
          "binData",
          "objectId",
          "bool",
          "date",
          "regex",
          "int",
          "timestamp",
          "long",
          "decimal",
        ],
      };
  }
}

/**
 * Builds a `partialFilterExpression` restricting a unique index to rows where
 * every OPTIONAL field is present. Returns undefined when no field is optional
 * (a plain unique index — no nulls possible — needs no filter).
 *
 * Filtering on the optional fields (not the required ones) matches SQL's NULLS
 * DISTINCT: a composite unique row is exempt as soon as any nullable column is
 * null, so many value-less rows coexist while fully populated rows stay unique.
 */
function buildPresentOnlyFilter(
  indexFields: ReadonlyArray<{ name: string; optional?: boolean; designType?: string }>,
): Record<string, unknown> | undefined {
  const optional = indexFields.filter((f) => f.optional);
  if (optional.length === 0) {
    return undefined;
  }
  // Sort clauses by field name so a pure field-order change in the model does
  // not alter the stored filter and trigger a needless drop+recreate on sync.
  const clauses = optional
    .map((f) => ({ name: f.name, clause: { [f.name]: presentValue(f) } }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((c) => c.clause);
  return clauses.length === 1 ? clauses[0]! : { $and: clauses };
}

/** By shape: the server's reply is parsed by the driver of the app's client. */
function isObjectId(value: object): value is { toHexString(): string } {
  return (value as { _bsontype?: unknown })._bsontype === "ObjectId";
}

/**
 * Deep structural equality for `partialFilterExpression` objects, used to detect
 * when a unique index's present-only filter has changed. Object keys compare
 * order-insensitively; arrays (`$and`, `$type` lists) are order-sensitive,
 * matching this module's deterministic emission. A missing filter (undefined)
 * and an explicit `null` both mean "no filter" and compare equal.
 */
function partialFilterEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (a == null || b == null) {
    return a == null && b == null;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, i) => partialFilterEqual(item, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    if (isObjectId(a) || isObjectId(b)) {
      return isObjectId(a) && isObjectId(b) && a.toHexString() === b.toHexString();
    }
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) {
      return false;
    }
    return ka.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        partialFilterEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

function objMatch(
  o1: Record<string, number | string>,
  o2: Record<string, number | string>,
): boolean {
  const keys1 = Object.keys(o1);
  const keys2 = Object.keys(o2);
  if (keys1.length !== keys2.length) {
    return false;
  }
  for (const key of keys1) {
    if (o1[key] !== o2[key]) {
      return false;
    }
  }
  return true;
}

function fieldsMatch(
  left: Record<string, TSearchFieldMapping | TSearchFieldMapping[]> | undefined,
  right: Record<string, TSearchFieldMapping | TSearchFieldMapping[]> | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (!(key in right)) {
      return false;
    }
    if (!fieldMappingEqual(left[key], right[key])) {
      return false;
    }
  }
  return true;
}

/** Order-independent structural compare of a field's Atlas type mapping(s). */
function fieldMappingEqual(
  a: TSearchFieldMapping | TSearchFieldMapping[],
  b: TSearchFieldMapping | TSearchFieldMapping[],
): boolean {
  const am = mappingsByType(a);
  const bm = mappingsByType(b);
  if (am.size !== bm.size) {
    return false;
  }
  for (const [type, av] of am) {
    const bv = bm.get(type);
    if (
      !bv ||
      av.analyzer !== bv.analyzer ||
      av.tokenization !== bv.tokenization ||
      av.minGrams !== bv.minGrams ||
      av.maxGrams !== bv.maxGrams ||
      av.foldDiacritics !== bv.foldDiacritics
    ) {
      return false;
    }
    // Recurse into `document` / `embeddedDocuments` container nodes so drift on a
    // nested leaf (or a changed container shape) is detected. `fieldsMatch`
    // treats both-absent as equal and absent-vs-present as drift.
    if (!fieldsMatch(av.fields, bv.fields)) {
      return false;
    }
  }
  return true;
}

function mappingsByType(
  m: TSearchFieldMapping | TSearchFieldMapping[],
): Map<string, TSearchFieldMapping> {
  const map = new Map<string, TSearchFieldMapping>();
  for (const x of Array.isArray(m) ? m : [m]) {
    map.set(x.type, x);
  }
  return map;
}

function vectorFieldsMatch(
  left: Required<TMongoSearchIndexDefinition>["fields"],
  right: Required<TMongoSearchIndexDefinition>["fields"],
): boolean {
  if (left.length !== (right || []).length) {
    return false;
  }
  const rightMap = new Map<string, (typeof right)[number]>();
  for (const f of right || []) {
    rightMap.set(f.path, f);
  }
  for (const l of left) {
    const r = rightMap.get(l.path);
    if (!r) {
      return false;
    }
    if (
      l.type !== r.type ||
      l.path !== r.path ||
      l.similarity !== r.similarity ||
      l.numDimensions !== r.numDimensions
    ) {
      return false;
    }
  }
  return true;
}

/** A text index's language as MongoDB applies it: `english` when none is set. */
function textLanguage(language: string | undefined): string {
  return language ?? "english";
}

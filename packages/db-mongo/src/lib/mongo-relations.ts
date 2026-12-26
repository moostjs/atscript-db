import type { Collection, Document } from "mongodb";
import {
  andFilters,
  computeInsights,
  containsRelationFilter,
  unknownWithRelation,
  relationStaticFilter,
  tableNameOf,
  type BaseDbAdapter,
  type DbQuery,
  type FilterExpr,
  type TableMetadata,
  type TDbRelation,
  type TDbForeignKey,
  type TTableResolver,
  type Uniquery,
  type UniqueryControls,
  type WithRelation,
} from "@atscript/db";
import { correlate } from "./lookup-join";
import {
  buildMongoFilter,
  collationOfAdapter,
  limitStage,
  mongoFilterStages,
} from "./mongo-filter";
import { readProjection } from "./projection-dedupe";
import { sortStages } from "./mongo-sort";
import { boundedBatch, mongoCollationOf } from "./mongo-types";

// ── Host interface ───────────────────────────────────────────────────────────

/**
 * The readable surface native `$with` loading needs from each table taking
 * part (`AtscriptDbReadable`): its metadata for physical join fields, the
 * query translation (renames, value formatters, relational predicates), and
 * the plan and the finishing of a related read — the same two steps the
 * generic loader's reads take.
 */
export interface TMongoRelationReadable {
  /**
   * The name other tables' foreign keys give this readable's rows — a view's
   * is its entry table's (`AtscriptDbReadable.relationTableName`).
   */
  readonly relationTableName: string;
  readonly primaryKeys: readonly string[];
  readonly foreignKeys: ReadonlyMap<string, TDbForeignKey>;
  getMetadata(): TableMetadata;
  /** The adapter itself: a relation is read by the store (`AtscriptDbReadable._store`). */
  readonly _store: BaseDbAdapter;
  _translateForAdapter(query: Uniquery): DbQuery;
  _planRelationRead(query: Uniquery, joinFields: readonly string[]): TRelationRead;
  _finishRelationRead(
    rows: Array<Record<string, unknown>>,
    read: TRelationRead,
  ): Promise<Array<Record<string, unknown>>>;
  _loadRelationsByReads(
    rows: Array<Record<string, unknown>>,
    withRelations: WithRelation[],
  ): Promise<void>;
}

/** A related read as its table planned it (`AtscriptDbReadable._planRelationRead`). */
interface TRelationRead {
  translated: DbQuery;
}

export interface TMongoRelationHost {
  readonly _table: TMongoRelationReadable;
  readonly collection: Collection<any>;
  _getSessionOpts(): Record<string, unknown>;
}

/** One `$with` relation's lookup and how its rows come back. */
interface TRelationLookup {
  name: string;
  isArray: boolean;
  /** The related table's readable — converts the loaded documents and loads nested `$with`. */
  target: TMongoRelationReadable;
  read: TRelationRead;
  stages: Document[];
}

/** A direction's lookup; `undefined` stages: see {@link readsCollated}. */
interface TBuiltLookup {
  stages: Document[] | undefined;
  isArray: boolean;
  read: TRelationRead;
}

// ── PK key helper ────────────────────────────────────────────────────────────

/** Join key of a row's primary key values (`fields` = the row's own names for them). */
function buildPKKey(fields: readonly string[], doc: Record<string, unknown>): string {
  let key = "";
  for (let i = 0; i < fields.length; i++) {
    if (i > 0) {
      key += "\0";
    }
    const val = doc[fields[i]];
    // `${ObjectId}` is its hex string — the logical form of a `mongo.objectId` key.
    key += val == null ? "" : `${val as string | number}`;
  }
  return key;
}

function resolveReadable(
  tableResolver: TTableResolver | undefined,
  type: ReturnType<TDbRelation["targetType"]> | undefined,
): TMongoRelationReadable | undefined {
  if (!type || !tableResolver) {
    return undefined;
  }
  return tableResolver(type) as unknown as TMongoRelationReadable | undefined;
}

/** The collection a readable reads (a view's name for a `@db.view`). */
function collectionOf(readable: TMongoRelationReadable): string {
  return readable._store.resolveTableName(false);
}

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Native `$with` loading: one aggregation over the source collection
 * (re-selected by primary key) with a `$lookup` per relation.
 *
 * Every name is physical: join fields go through each
 * side's `physicalPath`, and the `$with` sub-query (filter — relational
 * predicates included —, `$sort`, `$select`) through the related table's
 * own translation. The relation's `@db.rel.filter` is part of the lookup
 * (target conditions ANDed into the sub-filter, junction conditions on the
 * junction rows). Loaded documents come back as logical rows (renames,
 * value formatters, decryption), their nested `$with` loaded on them.
 *
 * A relation whose filter compares a collated field is read on its own
 * ({@link readsCollated}).
 */
// oxlint-disable-next-line max-params -- matches BaseDbAdapter.loadRelations() signature
export async function loadRelationsImpl(
  host: TMongoRelationHost,
  rows: Array<Record<string, unknown>>,
  withRelations: WithRelation[],
  relations: ReadonlyMap<string, TDbRelation>,
  foreignKeys: ReadonlyMap<string, TDbForeignKey>,
  tableResolver?: TTableResolver,
): Promise<void> {
  if (rows.length === 0 || withRelations.length === 0) {
    return;
  }

  const source = host._table;
  const primaryKeys = source.primaryKeys as string[];
  const relMeta: TRelationLookup[] = [];
  const byReads: WithRelation[] = [];

  for (const withRel of withRelations) {
    if (withRel.name.includes(".")) {
      continue;
    }

    const relation = relations.get(withRel.name);
    if (!relation) {
      // `UNKNOWN_RELATION` like the core's loader (a plain `Error`, listing every relation, before).
      throw unknownWithRelation(withRel.name);
    }

    const target = resolveReadable(tableResolver, relation.targetType());
    const lookup =
      target && buildLookup(source, target, withRel, relation, foreignKeys, tableResolver);
    if (!lookup) continue;
    const { stages, isArray, read } = lookup;
    if (stages) relMeta.push({ name: withRel.name, isArray, target, read, stages });
    else byReads.push(withRel);
  }

  if (byReads.length > 0) {
    await source._loadRelationsByReads(rows, byReads);
  }
  if (relMeta.length === 0) {
    return;
  }
  for (const { target, read } of relMeta) {
    const adapter = target._store as { beforeRead?(filter?: FilterExpr): unknown };
    await adapter.beforeRead?.(read.translated.filter);
  }

  // If PKs are available in the rows, run $lookup aggregation pipeline
  const pkMatchFilter = buildPKMatchFilter(rows, primaryKeys);
  if (pkMatchFilter) {
    // The rows are logical: their keys reach the collection translated
    // (renamed key fields, ObjectId values).
    const { filter } = source._translateForAdapter({ filter: pkMatchFilter as FilterExpr });
    const sourceMeta = source.getMetadata();
    const physicalKeys = primaryKeys.map((pk) => sourceMeta.physicalPath(pk));
    const project: Document = {};
    for (const key of physicalKeys) project[key] = 1;
    for (const meta of relMeta) project[meta.name] = 1;
    const pipeline: Document[] = [{ $match: buildMongoFilter(filter) }];
    for (const meta of relMeta) {
      pipeline.push(...meta.stages);
    }
    pipeline.push({ $project: project });

    // At most one document per source row (matched by its primary key)
    const results = await host.collection
      .aggregate(pipeline, { ...boundedBatch(rows.length), ...host._getSessionOpts() })
      .toArray();

    await Promise.all(relMeta.map((meta) => toLogicalRows(results, meta)));
    mergeRelationResults(rows, results, primaryKeys, physicalKeys, relMeta);
  } else {
    // PKs not in rows (e.g. $select excluded them) — set defaults
    for (const row of rows) {
      for (const meta of relMeta) {
        row[meta.name] = meta.isArray ? [] : null;
      }
    }
  }
}

// ── Pipeline builders ────────────────────────────────────────────────────────

/** Builds a $match filter to re-select source rows by PK (logical names and values). */
function buildPKMatchFilter(
  rows: Array<Record<string, unknown>>,
  primaryKeys: string[],
): Document | undefined {
  if (primaryKeys.length === 1) {
    const pk = primaryKeys[0];
    const values = new Set<unknown>();
    for (const row of rows) {
      const v = row[pk];
      if (v !== null && v !== undefined) {
        values.add(v);
      }
    }
    if (values.size === 0) {
      return undefined;
    }
    return { [pk]: { $in: [...values] } };
  }
  // Composite PK — build $or filter
  const seen = new Set<string>();
  const orFilters: Document[] = [];
  for (const row of rows) {
    const key = buildPKKey(primaryKeys, row);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const condition: Document = {};
    let valid = true;
    for (const pk of primaryKeys) {
      const val = row[pk];
      if (val === null || val === undefined) {
        valid = false;
        break;
      }
      condition[pk] = val;
    }
    if (valid) {
      orFilters.push(condition);
    }
  }
  if (orFilters.length === 0) {
    return undefined;
  }
  return orFilters.length === 1 ? orFilters[0] : { $or: orFilters };
}

/** Dispatches to the correct $lookup builder based on relation direction. */
// oxlint-disable-next-line max-params -- internal dispatcher
function buildLookup(
  source: TMongoRelationReadable,
  target: TMongoRelationReadable,
  withRel: WithRelation,
  relation: TDbRelation,
  foreignKeys: ReadonlyMap<string, TDbForeignKey>,
  tableResolver?: TTableResolver,
): TBuiltLookup | undefined {
  switch (relation.direction) {
    case "to": {
      return buildToLookup(source, target, withRel, relation, foreignKeys);
    }
    case "from": {
      return buildFromLookup(source, target, withRel, relation);
    }
    case "via": {
      return buildViaLookup(source, target, withRel, relation, tableResolver);
    }
    default: {
      return undefined;
    }
  }
}

/** Pairs of physical join fields: `outer` on the looking-up side, `inner` on the looked-up one. */
function joinPairs(
  outerMeta: TableMetadata,
  outerFields: readonly string[],
  innerMeta: TableMetadata,
  innerFields: readonly string[],
): Array<{ outer: string; inner: string }> {
  return outerFields.map((field, i) => ({
    outer: outerMeta.physicalPath(field),
    inner: innerMeta.physicalPath(innerFields[i]!),
  }));
}

/** $lookup for TO relations (FK is on this table → target). Always single-valued. */
function buildToLookup(
  source: TMongoRelationReadable,
  target: TMongoRelationReadable,
  withRel: WithRelation,
  relation: TDbRelation,
  foreignKeys: ReadonlyMap<string, TDbForeignKey>,
): TBuiltLookup | undefined {
  const fk = findFKForRelation(relation, foreignKeys);
  return fk
    ? directLookup(source, target, withRel, relation, fk.localFields, fk.targetFields, "fk_", false)
    : undefined;
}

/** $lookup for FROM relations (FK is on target → this table). */
function buildFromLookup(
  source: TMongoRelationReadable,
  target: TMongoRelationReadable,
  withRel: WithRelation,
  relation: TDbRelation,
): TBuiltLookup | undefined {
  const remoteFK = findRemoteFK(target, source.relationTableName, relation.alias);
  return remoteFK
    ? directLookup(
        source,
        target,
        withRel,
        relation,
        remoteFK.targetFields,
        remoteFK.fields,
        "pk_",
        relation.isArray,
      )
    : undefined;
}

/**
 * The correlated `$lookup` of a TO / FROM relation: `sourceFields` of this
 * table paired with `targetFields` of the target, unwound when single-valued.
 */
function directLookup(
  source: TMongoRelationReadable,
  target: TMongoRelationReadable,
  withRel: WithRelation,
  relation: TDbRelation,
  sourceFields: readonly string[],
  targetFields: readonly string[],
  prefix: string,
  isArray: boolean,
): TBuiltLookup {
  const pairs = joinPairs(source.getMetadata(), sourceFields, target.getMetadata(), targetFields);
  const inner = buildLookupInnerPipeline(target, withRel, relation, targetFields);
  const { read } = inner;
  if (readsCollated(target, read.translated.filter)) return { stages: undefined, isArray, read };
  const join = correlate(prefix, pairs);
  const stages: Document[] = [
    {
      $lookup: {
        from: collectionOf(target),
        let: join.let,
        pipeline: [...join.stages, ...inner.filter, ...inner.page],
        as: withRel.name,
      },
    },
  ];
  if (!isArray) {
    stages.push({ $unwind: { path: `$${withRel.name}`, preserveNullAndEmptyArrays: true } });
  }
  return { stages, isArray, read };
}

/** $lookup for VIA relations (M:N through junction table). Always array. */
function buildViaLookup(
  source: TMongoRelationReadable,
  target: TMongoRelationReadable,
  withRel: WithRelation,
  relation: TDbRelation,
  tableResolver?: TTableResolver,
): TBuiltLookup | undefined {
  const junction = resolveReadable(tableResolver, relation.viaType?.());
  if (!junction) {
    return undefined;
  }

  const fkToThis = findRemoteFK(junction, source.relationTableName);
  if (!fkToThis) {
    return undefined;
  }

  const fkToTarget = findRemoteFK(junction, tableNameOf(relation.targetType()));
  if (!fkToTarget) {
    return undefined;
  }

  const sourceMeta = source.getMetadata();
  const junctionMeta = junction.getMetadata();
  const targetMeta = target.getMetadata();
  const toSource = correlate(
    "pk_",
    joinPairs(sourceMeta, fkToThis.targetFields, junctionMeta, fkToThis.fields),
  );
  const toTarget = correlate(
    "fk_",
    joinPairs(junctionMeta, fkToTarget.fields, targetMeta, fkToTarget.targetFields),
  );
  const inner = buildLookupInnerPipeline(target, withRel, relation, fkToTarget.targetFields);
  const { read } = inner;

  // The junction part of `@db.rel.filter`, in the junction's physical names.
  // Asked without one too: a junction with an owner refuses when nobody named it.
  const statics = relationStaticFilter(relation, withRel.name).junction;
  const junctionFilter = junction._translateForAdapter({ filter: statics ?? {} }).filter;
  if (readsCollated(target, read.translated.filter) || readsCollated(junction, junctionFilter)) {
    return { stages: undefined, isArray: true, read };
  }

  const stages: Document[] = [
    {
      $lookup: {
        from: collectionOf(junction),
        let: toSource.let,
        pipeline: [
          ...toSource.stages,
          ...filterStages(junction, junctionFilter),
          {
            $lookup: {
              from: collectionOf(target),
              let: toTarget.let,
              pipeline: [...toTarget.stages, ...inner.filter],
              as: "__target",
            },
          },
          { $unwind: { path: "$__target", preserveNullAndEmptyArrays: false } },
          { $replaceRoot: { newRoot: "$__target" } },
          // Sort / page / project the related rows of ONE source row.
          ...inner.page,
        ],
        as: withRel.name,
      },
    },
  ];

  return { stages, isArray: true, read };
}

/** Stages applying a translated filter on `readable`'s collection (none when empty). */
function filterStages(
  readable: TMongoRelationReadable,
  filter: FilterExpr | undefined,
): Document[] {
  if (!filter || Object.keys(filter).length === 0) return [];
  // With relational predicates the filter renders 'nocase' fields per field
  // (the pipeline has no collation); a predicate-free one that compares such a
  // field is read by finds of its own ({@link readsCollated}).
  if (!containsRelationFilter(filter)) return mongoFilterStages(filter);
  return mongoFilterStages(filter, { collation: collationOfAdapter(readable._store) });
}

/**
 * Whether a read of `readable` with this filter runs under a collation: it
 * compares a `@db.column.collate` field. One collation governs a whole
 * pipeline — the join keys and every other table's fields too — so the
 * relation is read by finds of its own, each with its collation. A filter
 * with relational predicates renders its `'nocase'` fields one by one instead
 * ({@link filterStages}), like the same filter at the top level.
 */
function readsCollated(readable: TMongoRelationReadable, filter: FilterExpr | undefined): boolean {
  const collation = filter && collationOfAdapter(readable._store);
  if (!collation || containsRelationFilter(filter)) return false;
  return mongoCollationOf([...computeInsights(filter).keys()].map(collation)) !== undefined;
}

/**
 * The `$with` sub-query on the related table: its filter AND the target part
 * of the relation's `@db.rel.filter`, plus `$sort` / `$skip` / `$limit` /
 * `$select` — translated by the TARGET readable (physical names, value
 * formatters, relational predicates resolved). The `joinFields` (logical) and
 * the keys a nested `$with` joins by are always read ({@link TRelationRead}).
 */
function buildLookupInnerPipeline(
  target: TMongoRelationReadable,
  withRel: WithRelation,
  relation: TDbRelation,
  joinFields: readonly string[],
): { filter: Document[]; page: Document[]; read: TRelationRead } {
  // Merge flat and nested controls (same pattern as db-readable.ts)
  const flatRel = withRel as Record<string, unknown>;
  const nested = (withRel.controls || {}) as Record<string, unknown>;
  const limit = (nested.$limit ?? flatRel.$limit) as number | undefined;
  const skip = (nested.$skip ?? flatRel.$skip) as number | undefined;

  const statics = relationStaticFilter(relation, withRel.name);
  const controls: Record<string, unknown> = {};
  for (const name of ["$sort", "$nulls", "$select", "$with"]) {
    const value = nested[name] || flatRel[name];
    if (value) controls[name] = value;
  }
  const read = target._planRelationRead(
    {
      filter: andFilters(statics.target, withRel.filter as FilterExpr | undefined),
      controls: controls as UniqueryControls,
    },
    joinFields,
  );
  const { translated } = read;

  // `$nulls` (resolved by the target: request entries + `@db.sort.nulls`) flags the sort
  const { stages: page, cleanup } = sortStages(translated.controls);
  if (skip) {
    page.push({ $skip: skip });
  }
  if (limit !== null && limit !== undefined) {
    page.push(limitStage(limit));
  }
  if (cleanup) page.push(cleanup);

  // Array, inclusion-map and exclusion-map forms — the same projection the
  // top-level `$select` renders (`UniquSelect.asProjection`), physical.
  const series = target.getMetadata().timeSeries !== undefined;
  const project = readProjection(translated.controls, series);
  if (project) {
    // An inclusion reads `_id` only when asked for.
    const includes = Object.values(project).some(
      (flag) => (flag as unknown) === true || flag === 1,
    );
    page.push({ $project: includes && !("_id" in project) ? { ...project, _id: 0 } : project });
  }

  return { filter: filterStages(target, translated.filter), page, read };
}

// ── Results ──────────────────────────────────────────────────────────────────

/**
 * Replaces one relation's loaded documents on every aggregation result with
 * the related table's LOGICAL rows (one conversion call for all of them,
 * which loads their nested `$with` too — and checks it when there are none).
 */
async function toLogicalRows(
  results: Array<Record<string, unknown>>,
  meta: TRelationLookup,
): Promise<void> {
  const physical: Array<Record<string, unknown>> = [];
  const spans: Array<[doc: Record<string, unknown>, start: number, length: number]> = [];
  for (const doc of results) {
    const value = doc[meta.name];
    const list = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
    spans.push([doc, physical.length, list.length]);
    physical.push(...(list as Array<Record<string, unknown>>));
  }
  const logical = await meta.target._finishRelationRead(physical, meta.read);
  for (const [doc, start, length] of spans) {
    doc[meta.name] = meta.isArray
      ? logical.slice(start, start + length)
      : length > 0
        ? logical[start]
        : null;
  }
}

/**
 * Merges aggregation results back onto the original rows by PK — the
 * results carry the PHYSICAL key fields (`physicalKeys`), the rows the
 * logical ones (`primaryKeys`).
 */
function mergeRelationResults(
  rows: Array<Record<string, unknown>>,
  results: Array<Record<string, unknown>>,
  primaryKeys: string[],
  physicalKeys: string[],
  relMeta: TRelationLookup[],
): void {
  const resultIndex = new Map<string, Record<string, unknown>>();
  for (const doc of results) {
    resultIndex.set(buildPKKey(physicalKeys, doc), doc);
  }

  for (const row of rows) {
    const enriched = resultIndex.get(buildPKKey(primaryKeys, row));

    for (const meta of relMeta) {
      const value = enriched?.[meta.name];
      row[meta.name] = value ?? (meta.isArray ? [] : null);
    }
  }
}

// ── FK resolution (pure) ─────────────────────────────────────────────────────

/** Finds FK entry for a TO relation from this table's foreignKeys map. */
function findFKForRelation(
  relation: TDbRelation,
  foreignKeys: ReadonlyMap<string, TDbForeignKey>,
): { localFields: string[]; targetFields: string[]; targetTable: string } | undefined {
  const targetTableName = tableNameOf(relation.targetType());
  for (const fk of foreignKeys.values()) {
    if (relation.alias) {
      if (fk.alias === relation.alias) {
        return {
          localFields: fk.fields,
          targetFields: fk.targetFields,
          targetTable: fk.targetTable,
        };
      }
    } else if (fk.targetTable === targetTableName) {
      return { localFields: fk.fields, targetFields: fk.targetFields, targetTable: fk.targetTable };
    }
  }
  return undefined;
}

/** Finds a FK on a remote table that points back to the given table name. */
function findRemoteFK(
  target: { foreignKeys: ReadonlyMap<string, TDbForeignKey> },
  thisTableName: string,
  alias?: string,
): TDbForeignKey | undefined {
  for (const fk of target.foreignKeys.values()) {
    if (alias && fk.alias === alias && fk.targetTable === thisTableName) {
      return fk;
    }
    if (!alias && fk.targetTable === thisTableName) {
      return fk;
    }
  }
  return undefined;
}

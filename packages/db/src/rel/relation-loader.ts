import type { FilterExpr, Uniquery, WithRelation } from "@uniqu/core";

import type { BaseDbAdapter } from "../base-adapter";
import type { TGenericLogger } from "../logger";
import type { TDbForeignKey, TDbRelation, TTableResolver } from "../types";
import { storedValuesFilter } from "../query/normalize-filter";
import { andFilters } from "../query/relation-filter";
import { isExclusionProjection, isObjectForm } from "../query/uniqu-select";
import { deletePath } from "../shared/object";
import {
  type TGroupPage,
  compositeKey,
  findFKForRelation,
  findRemoteFK,
  resolveRelationTargetTable,
  slicePerGroup,
} from "./relation-helpers";
import { type TWithPlanEntry, planWith } from "./with-plan";

// ── Types ────────────────────────────────────────────────────────────────────

/** Host interface for the relation loader — matches AtscriptDbReadable property names. */
export interface TRelationLoaderHost {
  readonly tableName: string;
  /** The name other tables' foreign keys give this table's rows (`AtscriptDbReadable.relationTableName`). */
  readonly relationTableName: string;
  readonly _meta: {
    readonly relations: ReadonlyMap<string, TDbRelation>;
    readonly foreignKeys: ReadonlyMap<string, TDbForeignKey>;
  };
  readonly _tableResolver?: TTableResolver;
  readonly adapter: BaseDbAdapter;
  readonly logger: TGenericLogger;
  /** Whether the adapter loads the relations itself (`AtscriptDbReadable._nativeRelations`). */
  _nativeRelations(): boolean;
}

/** Minimal interface for a resolved related table. */
interface TResolvedTable {
  findMany(query: unknown): Promise<Array<Record<string, unknown>>>;
  /** `AtscriptDbReadable._findManyForRelation` — absent on a custom resolver's tables. */
  _findManyForRelation?(
    query: Uniquery,
    opts: {
      partitionBy?: readonly string[];
      pick?: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
    },
  ): Promise<Array<Record<string, unknown>>>;
  /** `AtscriptDbReadable._checkForRelation` — absent on a custom resolver's tables. */
  _checkForRelation?(query: Uniquery): Promise<void>;
  primaryKeys: readonly string[];
  relations: ReadonlyMap<string, TDbRelation>;
  foreignKeys: ReadonlyMap<string, TDbForeignKey>;
}

/** Per-relation filter + controls bundle. */
interface TRelationQuery {
  /** The `$with` sub-filter AND the target part of the relation's `@db.rel.filter`. */
  filter: FilterExpr | undefined;
  /** The relation's controls without `$skip` / `$limit` (see `page`). */
  controls: Record<string, unknown>;
  /** The relation's `$skip` / `$limit` — they page the related rows of EACH parent row. */
  page?: TGroupPage;
  /** `@db.rel.via`: the junction part of the relation's `@db.rel.filter`. */
  junctionFilter?: FilterExpr;
}

// ── Main entry point ─────────────────────────────────────────────────────────

/**
 * Loads related data for `$with` relations and attaches them to result rows:
 * natively where the host's `_nativeRelations()` is true, else
 * through the resolved plan ({@link planWith}, {@link loadPlannedRelations}).
 */
export async function loadRelationsImpl(
  rows: Array<Record<string, unknown>>,
  withRelations: WithRelation[],
  host: TRelationLoaderHost,
): Promise<void> {
  if (withRelations.length === 0) return;

  if (rows.length > 0 && host._nativeRelations()) {
    return host.adapter.loadRelations(
      rows,
      withRelations,
      host._meta.relations,
      host._meta.foreignKeys,
      host._tableResolver,
    );
  }

  return loadPlannedRelations(rows, planWith(host, withRelations), host);
}

/**
 * The generic loader: reads each planned entry of one `$with` level with the
 * target's `_findManyForRelation` (guard, stable sort, per-parent paging) and
 * attaches the related rows. The target read plans its own nested level. An
 * entry with nothing to read (no `rows`, no key) is still checked
 * ({@link checkRelated}): whether a query is refused never depends on the data.
 */
export async function loadPlannedRelations(
  rows: Array<Record<string, unknown>>,
  plan: readonly TWithPlanEntry[],
  host: TRelationLoaderHost,
): Promise<void> {
  if (plan.length === 0) return;
  // A transaction is one connection: its statements run one after another.
  const inTransaction = host.adapter.inTransactionScope();
  const tasks: Array<Promise<void>> = [];
  for (const entry of plan) {
    const opts: TLoadOpts = {
      relName: entry.nav,
      relation: entry.relation,
      targetTable: entry.target as unknown as TResolvedTable,
      relQuery: {
        filter: entry.query.filter,
        controls: entry.query.controls,
        page: entry.page,
        junctionFilter: entry.junctionFilter,
      },
    };
    if (entry.kind === "store") {
      // refused at table build: only an in-read adapter holds such a relation
      throw new Error(`Relation "${entry.nav}" of "${host.tableName}" has no foreign key`);
    }
    const load =
      entry.kind === "to"
        ? loadToRelation
        : entry.kind === "via"
          ? loadViaRelation
          : loadFromRelation;
    const task = load(rows, opts, host);
    if (inTransaction) await task;
    else tasks.push(task);
  }
  await Promise.all(tasks);
}

// ── Direction-specific loaders (module-private) ──────────────────────────────

interface TLoadOpts {
  relName: string;
  relation: TDbRelation;
  targetTable: TResolvedTable;
  relQuery: TRelationQuery;
}

/**
 * Loads a `@db.rel.to` relation (FK is on this table). Single-valued: the
 * relation's `$skip` / `$limit` page each row's (at most one) target row.
 */
async function loadToRelation(
  rows: Array<Record<string, unknown>>,
  opts: TLoadOpts,
  host: TRelationLoaderHost,
): Promise<void> {
  const { relName, relation, targetTable, relQuery } = opts;
  const fkEntry = findFKForRelation(relation, host._meta.foreignKeys);
  if (!fkEntry) {
    return;
  }
  const { localFields, targetFields } = fkEntry;
  const related = await readRelatedByKeys(rows, {
    localFields,
    targetFields,
    targetTable,
    relQuery,
  });
  const index = indexFirst(related, targetFields);
  for (const row of rows) {
    row[relName] = index.get(compositeKey(localFields, row)) ?? null;
  }
  dropExcludedKeys(related, relQuery, targetFields);
}

/**
 * Loads a `@db.rel.from` relation (FK is on the target table). `$sort`,
 * `$skip` and `$limit` apply to the related rows of each row.
 */
async function loadFromRelation(
  rows: Array<Record<string, unknown>>,
  opts: TLoadOpts,
  host: TRelationLoaderHost,
): Promise<void> {
  const { relName, relation, targetTable, relQuery } = opts;
  const remoteFK = findRemoteFK(targetTable, host.relationTableName, relation.alias);
  if (!remoteFK) {
    host.logger.warn(`Could not find FK on target table for relation "${relName}"`);
    return;
  }

  const localFields = remoteFK.targetFields;
  const remoteFields = remoteFK.fields;
  const related = await readRelatedByKeys(rows, {
    localFields,
    targetFields: remoteFields,
    targetTable,
    relQuery,
  });

  if (relation.isArray) {
    const groups = groupBy(related, (item) => compositeKey(remoteFields, item));
    for (const row of rows) {
      row[relName] = groups.get(compositeKey(localFields, row)) ?? [];
    }
  } else {
    const index = indexFirst(related, remoteFields);
    for (const row of rows) {
      row[relName] = index.get(compositeKey(localFields, row)) ?? null;
    }
  }
  dropExcludedKeys(related, relQuery, remoteFields);
}

/**
 * Loads a `@db.rel.via` relation (M:N through a junction table). The target
 * rows are read once for all rows; `$sort` orders, and `$skip` / `$limit`
 * page, the target rows of each row.
 */
async function loadViaRelation(
  rows: Array<Record<string, unknown>>,
  opts: TLoadOpts,
  host: TRelationLoaderHost,
): Promise<void> {
  const { relName, relation, targetTable, relQuery } = opts;

  if (!relation.viaType || !host._tableResolver) {
    return;
  }

  const junctionType = relation.viaType();
  if (!junctionType) {
    return;
  }

  const junctionTable = host._tableResolver(junctionType);
  if (!junctionTable) {
    host.logger.warn(`Could not resolve junction table for via relation "${relName}"`);
    return;
  }

  // Find FK on junction that points to THIS table
  const fkToThis = findRemoteFK(junctionTable, host.relationTableName);
  if (!fkToThis) {
    host.logger.warn(
      `Could not find FK on junction table pointing to "${host.relationTableName}" for via relation "${relName}"`,
    );
    return;
  }

  // Find FK on junction that points to TARGET table
  const targetTableName = resolveRelationTargetTable(relation);
  const fkToTarget = findRemoteFK(junctionTable, targetTableName);
  if (!fkToTarget) {
    host.logger.warn(
      `Could not find FK on junction table pointing to target "${targetTableName}" for via relation "${relName}"`,
    );
    return;
  }

  const localPKFields = fkToThis.targetFields;
  const fields: TViaFields = {
    junctionLocalFields: fkToThis.fields,
    junctionTargetFields: fkToTarget.fields,
    targetPKFields: fkToTarget.targetFields,
  };

  const parentFilter = matchAnyFilter(rows, localPKFields, fields.junctionLocalFields);
  const junctionRows = parentFilter
    ? await junctionTable.findMany({
        filter: andFilters(parentFilter, relQuery.junctionFilter),
        controls: { $select: [...fields.junctionLocalFields, ...fields.junctionTargetFields] },
      })
    : [];
  const targetFilter = matchAnyFilter(
    junctionRows,
    fields.junctionTargetFields,
    fields.targetPKFields,
  );
  const controls = await joinControls(targetTable, relQuery, fields.targetPKFields);
  if (!targetFilter) {
    await checkRelated(targetTable, relQuery.filter, controls);
    for (const row of rows) {
      row[relName] = relation.isArray ? [] : null;
    }
    return;
  }

  // One target read for all rows; each row's targets are grouped (and paged)
  // before the targets' own `$with` relations load on the ones kept.
  const sorted = hasSort(relQuery.controls);
  let groups = new Map<string, Array<Record<string, unknown>>>();
  const pick = (targets: Array<Record<string, unknown>>) => {
    groups = groupViaTargets(targets, junctionRows, fields, sorted);
    const page = relQuery.page;
    if (!page) {
      return targets;
    }
    const start = page.skip ?? 0;
    const end = page.limit === undefined ? undefined : start + page.limit;
    const kept = new Set<Record<string, unknown>>();
    for (const [key, group] of groups) {
      const slice = group.slice(start, end);
      groups.set(key, slice);
      for (const target of slice) kept.add(target);
    }
    return targets.filter((target) => kept.has(target));
  };

  const filter = relQuery.filter ? { $and: [targetFilter, relQuery.filter] } : targetFilter;
  const related = await readRelated(targetTable, { filter, controls }, { pick });

  for (const row of rows) {
    const group = groups.get(compositeKey(localPKFields, row));
    row[relName] = relation.isArray ? (group ?? []) : (group?.[0] ?? null);
  }
  dropExcludedKeys(related, relQuery, fields.targetPKFields);
}

interface TViaFields {
  junctionLocalFields: string[];
  junctionTargetFields: string[];
  targetPKFields: string[];
}

/**
 * Each row's targets (keyed by the junction's local key), once per junction
 * row. The junction rows only map rows to targets: with a `$sort` the targets
 * keep the order the target read returned them in, else junction order.
 */
function groupViaTargets(
  targets: Array<Record<string, unknown>>,
  junctionRows: Array<Record<string, unknown>>,
  fields: TViaFields,
  sorted: boolean,
): Map<string, Array<Record<string, unknown>>> {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  if (sorted) {
    const linksByTarget = groupBy(junctionRows, (jRow) =>
      compositeKey(fields.junctionTargetFields, jRow),
    );
    for (const target of targets) {
      for (const jRow of linksByTarget.get(compositeKey(fields.targetPKFields, target)) ?? []) {
        appendTo(groups, compositeKey(fields.junctionLocalFields, jRow), target);
      }
    }
  } else {
    const index = indexFirst(targets, fields.targetPKFields);
    for (const jRow of junctionRows) {
      const target = index.get(compositeKey(fields.junctionTargetFields, jRow));
      if (target) {
        appendTo(groups, compositeKey(fields.junctionLocalFields, jRow), target);
      }
    }
  }
  return groups;
}

// ── Private helpers ──────────────────────────────────────────────────────────

/**
 * Reads the target rows whose `targetFields` match `localFields` of any of
 * `rows`, the relation's `$skip` / `$limit` applied per such row.
 */
async function readRelatedByKeys(
  rows: Array<Record<string, unknown>>,
  opts: {
    localFields: string[];
    targetFields: string[];
    targetTable: TResolvedTable;
    relQuery: TRelationQuery;
  },
): Promise<Array<Record<string, unknown>>> {
  const { localFields, targetFields, targetTable, relQuery } = opts;
  const keyFilter = matchAnyFilter(rows, localFields, targetFields);
  const controls = await joinControls(targetTable, relQuery, targetFields);
  if (!keyFilter) {
    await checkRelated(targetTable, relQuery.filter, controls);
    return [];
  }
  const filter = relQuery.filter ? { $and: [keyFilter, relQuery.filter] } : keyFilter;
  return readRelated(
    targetTable,
    { filter, controls },
    { partitionBy: targetFields, page: relQuery.page },
  );
}

/**
 * The relation's controls with its join `fields` read
 * ({@link ensureSelectIncludesFields}). A `$select` excluding one is checked
 * as written first: reading the key must not hide that nothing else is left.
 */
async function joinControls(
  table: TResolvedTable,
  { controls }: TRelationQuery,
  fields: string[],
): Promise<Record<string, unknown> | undefined> {
  if (isExclusionProjection(controls?.$select) && excludedJoinKeys(controls, fields).length > 0) {
    await checkRelated(table, undefined, { $select: controls.$select });
  }
  return ensureSelectIncludesFields(controls, fields);
}

/** Takes the join `fields` the relation's `$select` excludes off its rows, once they are attached. */
function dropExcludedKeys(
  related: Array<Record<string, unknown>>,
  { controls }: TRelationQuery,
  fields: string[],
): void {
  for (const key of excludedJoinKeys(controls, fields)) {
    for (const row of related) deletePath(row, key);
  }
}

/**
 * Reads related rows. With `partitionBy` and a `page`, the page applies per
 * group of rows sharing the `partitionBy` values; `pick` keeps a subset of
 * the rows before their own (nested) `$with` relations load.
 */
async function readRelated(
  table: TResolvedTable,
  query: { filter: FilterExpr; controls: Record<string, unknown> | undefined },
  opts: {
    partitionBy?: string[];
    page?: TGroupPage;
    pick?: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  },
): Promise<Array<Record<string, unknown>>> {
  const { partitionBy, page, pick } = opts;
  const partitioned = partitionBy && page;
  if (table._findManyForRelation) {
    const controls = partitioned ? { ...query.controls, ...pageControls(page) } : query.controls;
    return table._findManyForRelation(
      { filter: query.filter, controls },
      { partitionBy: partitioned ? partitionBy : undefined, pick },
    );
  }
  // A resolver without the relation-read surface: page and pick in memory.
  let rows = await table.findMany(query);
  if (partitioned) {
    rows = slicePerGroup(rows, (row) => compositeKey(partitionBy, row), page);
  }
  return pick ? pick(rows) : rows;
}

/** Refuses what {@link readRelated} would refuse, nested `$with` levels included, without reading. */
async function checkRelated(
  table: TResolvedTable,
  filter: FilterExpr | undefined,
  controls: Record<string, unknown> | undefined,
): Promise<void> {
  await table._checkForRelation?.({ filter: filter ?? {}, controls });
}

/** `$skip` / `$limit` controls of a page (only the ones set). */
function pageControls(page: TGroupPage): Record<string, number> {
  const controls: Record<string, number> = {};
  if (page.skip !== undefined) controls.$skip = page.skip;
  if (page.limit !== undefined) controls.$limit = page.limit;
  return controls;
}

/** Whether `controls` carry a non-empty `$sort`. */
function hasSort(controls: Record<string, unknown>): boolean {
  const sort = controls.$sort;
  return !!sort && typeof sort === "object" && Object.keys(sort).length > 0;
}

/**
 * A filter matching the rows whose `toFields` equal `fromFields` of any of
 * `rows` — `$in` for a single field, `$or` of conditions for a composite key.
 * `undefined` when no row has every `fromFields` value. The values are the
 * stored ones, compared as stored (see `storedValuesFilter`).
 */
function matchAnyFilter(
  rows: Array<Record<string, unknown>>,
  fromFields: string[],
  toFields: string[],
): FilterExpr | undefined {
  if (fromFields.length === 1) {
    const values = new Set<unknown>();
    for (const row of rows) {
      const v = row[fromFields[0]];
      if (v !== null && v !== undefined) {
        values.add(v);
      }
    }
    return values.size > 0
      ? storedValuesFilter({ [toFields[0]]: { $in: [...values] } } as FilterExpr)
      : undefined;
  }
  const seen = new Set<string>();
  const conditions: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const key = compositeKey(fromFields, row);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const condition: Record<string, unknown> = {};
    let valid = true;
    for (let i = 0; i < fromFields.length; i++) {
      const v = row[fromFields[i]];
      if (v === null || v === undefined) {
        valid = false;
        break;
      }
      condition[toFields[i]] = v;
    }
    if (valid) {
      conditions.push(condition);
    }
  }
  if (conditions.length === 0) {
    return undefined;
  }
  return storedValuesFilter(
    (conditions.length === 1 ? conditions[0] : { $or: conditions }) as FilterExpr,
  );
}

/** The first of `items` per `fields` key. */
function indexFirst(
  items: Array<Record<string, unknown>>,
  fields: string[],
): Map<string, Record<string, unknown>> {
  const index = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const key = compositeKey(fields, item);
    if (!index.has(key)) {
      index.set(key, item);
    }
  }
  return index;
}

/** `items` grouped by `keyOf`, each group in the order of `items`. */
function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    appendTo(groups, keyOf(item), item);
  }
  return groups;
}

function appendTo<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const group = groups.get(key);
  if (group) {
    group.push(item);
  } else {
    groups.set(key, [item]);
  }
}

/**
 * `controls` whose `$select` reads the given join fields: without them the
 * JS-side join would key off undefined and silently return empty relations.
 *
 * - Array `$select`, or an inclusion map (any value is 1/true, or empty
 *   object): the missing fields are added — they are part of the answer,
 *   except one an inclusion map flags `0` ({@link excludedJoinKeys}).
 * - Exclusion map: a join field is not excluded; one it names is taken off
 *   the related rows after the join ({@link excludedJoinKeys}).
 */
export function ensureSelectIncludesFields(
  controls: Record<string, unknown> | undefined,
  fields: readonly string[],
): Record<string, unknown> | undefined {
  const sel = controls?.$select;
  if (Array.isArray(sel)) {
    return { ...controls, $select: [...sel, ...fields.filter((f) => !sel.includes(f))] };
  }
  if (!isObjectForm(sel)) return controls;
  const excludes: boolean = isExclusionProjection(sel);
  if (excludes) {
    const excluded = excludedJoinKeys(controls, fields);
    if (excluded.length === 0) return controls;
    const { $select: _, ...rest } = controls!;
    const kept = Object.entries(sel).filter(([key]) => !excluded.includes(key));
    return kept.length > 0 ? { ...rest, $select: Object.fromEntries(kept) } : rest;
  }
  const missing = fields.filter((f) => !sel[f]);
  if (missing.length === 0) return controls;
  return { ...controls, $select: { ...sel, ...Object.fromEntries(missing.map((f) => [f, 1])) } };
}

/**
 * The join `fields` the `$select` of `controls` leaves out of the answer: the
 * ones flagged `0` — by an exclusion, or next to the names of an inclusion
 * map (`{ title: 1, authorId: 0 }`, how a server keeps back a key the caller
 * may not see).
 */
export function excludedJoinKeys(
  controls: Record<string, unknown> | undefined,
  fields: readonly string[],
): string[] {
  const sel = controls?.$select;
  if (!isObjectForm(sel)) return [];
  return fields.filter((f) => sel[f] === 0 || sel[f] === false);
}

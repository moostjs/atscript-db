import { UniquSelect, isConflict, uniqueKeyTuple } from "@atscript/db";
import type { DbControls, FilterExpr, TDbInsertIgnoreSlot } from "@atscript/db";
import { buildSelect } from "@atscript/db-sql-tools";
import type { TSqlFragment } from "@atscript/db-sql-tools";

import { IN_LIST_PARAMS, mssqlDialect } from "./dialect";
import { MSSQL_MAX_PARAMS } from "./driver/params";

/**
 * Conflict-ignoring insert (`insertMany(rows, { onConflict: "ignore" })`),
 * MySQL's algorithm:
 *
 * - standalone: one optimistic multi-row INSERT per group; only when it
 *   hits a duplicate key (2627 / 2601) does one SELECT of the group's stored
 *   keys skip the known duplicates, and the survivors go in as one more
 *   INSERT. Halving only on a race (or a value equal under the collation);
 * - inside a caller's transaction (`precheck`): the key SELECT first, then
 *   only the missing rows, in primary-key order. A failed duplicate INSERT
 *   keeps an exclusive lock on the stored row until the transaction ends,
 *   so it is avoided whenever the keys are known;
 * - `lock`: the stored rows found are locked by primary key
 *   (`WITH (XLOCK, ROWLOCK)`) before the survivors are inserted.
 *
 * A failed statement ends only itself (XACT_ABORT OFF), so a skipped row
 * never aborts the transaction. Only uniqueness conflicts are skipped.
 */

/** Rows one INSERT statement takes: one identity run of one chunk. */
export interface TIgnoreGroup {
  rows: Record<string, unknown>[];
  /** Whether the rows leave the identity to the server. */
  generated: boolean;
}

/** `precheck`: look the stored keys up before inserting; `lock`: lock the stored rows found. */
export interface TIgnoreMode {
  precheck: boolean;
  lock: boolean;
}

/** What {@link ignoreGroup} needs of the adapter. */
export interface TIgnoreRunner {
  /** Inserts the group's rows (one statement, or all of them or none); the inserted ids. */
  insert(group: TIgnoreGroup): Promise<TDbInsertIgnoreSlot[]>;
  /**
   * The stored rows each of `filters` matches, `columns` read (decimals as
   * exact text), in one statement: a `UNION ALL` of one SELECT per filter.
   */
  findStored(
    filters: readonly FilterExpr[],
    columns: readonly string[],
  ): Promise<Record<string, unknown>[]>;
  /** Locks the stored rows of `filter` for update (`WITH (XLOCK, ROWLOCK)`), ordered by `columns`. */
  lockStored(filter: FilterExpr, columns: readonly string[]): Promise<void>;
}

/** The table facts and the runner of {@link ignoreGroup}. */
export interface TIgnoreContext {
  runner: TIgnoreRunner;
  /** Physical column lists that must be unique, the primary key first (`uniqueKeySets`). */
  keySets: readonly (readonly string[])[];
  /** Physical columns keyed by value (`decimal`, `long`: `"1.5"` = `"1.50"`). */
  exact: { has(column: string): boolean };
  /** Physical primary-key columns. */
  pkCols: readonly string[];
}

/** The parameters {@link keySetFilter} binds for `n` rows. */
function keyParams(fields: readonly string[], n: number): number {
  if (fields.length > 1) return n * fields.length;
  return n > IN_LIST_PARAMS ? 1 : n;
}

/**
 * The filter of the stored rows whose key set `fields` equals one of
 * `rows`': `{ k: { $in: [...] } }` for one column (OPENJSON past 200
 * values), the `$or` of each row's `{ a, b }` for several.
 */
function keySetFilter(fields: readonly string[], rows: readonly Record<string, unknown>[]) {
  if (fields.length === 1) return { [fields[0]!]: { $in: rows.map((row) => row[fields[0]!]) } };
  const tuples = rows.map((row) => Object.fromEntries(fields.map((f) => [f, row[f]])));
  return tuples.length === 1 ? tuples[0]! : { $or: tuples };
}

/**
 * The filters of the stored rows `rows` may collide with, one per key set
 * that a row has a complete tuple of ({@link keySetFilter}). Sliced so that
 * no slice binds more than `MSSQL_MAX_PARAMS` in all; `[]` when no row has a
 * key value.
 */
export function storedKeyFilters(
  rows: readonly Record<string, unknown>[],
  keySets: readonly (readonly string[])[],
): FilterExpr[][] {
  const slices: FilterExpr[][] = [];
  let slice = keySets.map((): Record<string, unknown>[] => []);
  const flush = () => {
    const filters = keySets.flatMap((fields, k) =>
      slice[k]!.length > 0 ? [keySetFilter(fields, slice[k]!)] : [],
    );
    if (filters.length > 0) slices.push(filters);
    slice = keySets.map(() => []);
  };
  for (const row of rows) {
    const hits = keySets.flatMap((fields, k) =>
      uniqueKeyTuple(row, fields) === undefined ? [] : [k],
    );
    if (hits.length === 0) continue;
    const params = keySets.reduce(
      (sum, fields, k) => sum + keyParams(fields, slice[k]!.length + (hits.includes(k) ? 1 : 0)),
      0,
    );
    if (params > MSSQL_MAX_PARAMS) flush();
    for (const k of hits) slice[k]!.push(row);
  }
  flush();
  return slices;
}

/**
 * `SELECT columns[, extra] FROM table WHERE w1 UNION ALL SELECT … WHERE w2`:
 * one branch per key set. OR-ed in one WHERE, two OPENJSON key lists are
 * read again for every row of the table (seconds per chunk on 10,000 rows).
 * `lock`: `WITH (XLOCK, ROWLOCK)`, ordered by `columns` (one WHERE).
 */
export function keyRowsSql(
  table: string,
  wheres: readonly TSqlFragment[],
  columns: readonly string[],
  extra: string | undefined,
  lock: boolean,
): TSqlFragment {
  const controls: DbControls = { $select: new UniquSelect([...columns]) };
  if (lock) controls.$sort = Object.fromEntries(columns.map((c) => [c, 1 as const]));
  const hint = lock ? ({ mode: "update", wait: "block" } as const) : undefined;
  const parts = wheres.map((where) =>
    buildSelect(mssqlDialect, table, where, controls, hint, undefined, extra),
  );
  return {
    sql: parts.map((part) => part.sql).join(" UNION ALL "),
    params: parts.flatMap((part) => part.params),
  };
}

/** The stored row an input row collides with, and the index of the key set it collides on. */
export interface TCollision {
  set: number;
  stored: Record<string, unknown>;
}

/**
 * The input rows whose key tuple (`uniqueKeyTuple`, `exact` columns by
 * value) is among `stored`, by position: the first key set each hits.
 */
export function collisions(
  rows: readonly Record<string, unknown>[],
  stored: readonly Record<string, unknown>[],
  keySets: readonly (readonly string[])[],
  exact: { has(column: string): boolean },
): Map<number, TCollision> {
  const byTuple = keySets.map((fields) => {
    const docs = new Map<string, Record<string, unknown>>();
    for (const doc of stored) {
      const tuple = uniqueKeyTuple(doc, fields, exact);
      if (tuple !== undefined) docs.set(tuple, doc);
    }
    return docs;
  });
  const hits = new Map<number, TCollision>();
  rows.forEach((row, i) => {
    for (const [set, fields] of keySets.entries()) {
      const tuple = uniqueKeyTuple(row, fields, exact);
      const doc = tuple === undefined ? undefined : byTuple[set]!.get(tuple);
      if (doc) {
        hits.set(i, { set, stored: doc });
        return;
      }
    }
  });
  return hits;
}

/**
 * The locks of the stored rows `hits` names: by their primary key, since an
 * XLOCK read through a unique index locks the index entry and not the row
 * (an UPDATE of another column would not wait); on a table without one, by
 * the key set each row hit. Sliced under `MSSQL_MAX_PARAMS`.
 */
export function lockFilters(
  hits: ReadonlyMap<number, TCollision>,
  keySets: readonly (readonly string[])[],
  pkCols: readonly string[],
): Array<{ filter: FilterExpr; columns: readonly string[] }> {
  const bySet = new Map<readonly string[], Map<string, Record<string, unknown>>>();
  for (const { set, stored } of hits.values()) {
    const columns = pkCols.length > 0 ? pkCols : keySets[set]!;
    let docs = bySet.get(columns);
    if (!docs) bySet.set(columns, (docs = new Map()));
    docs.set(uniqueKeyTuple(stored, columns)!, stored);
  }
  return [...bySet].flatMap(([columns, docs]) => {
    const rows = [...docs.values()];
    const size = columns.length > 1 ? Math.floor(MSSQL_MAX_PARAMS / columns.length) : rows.length;
    const out: Array<{ filter: FilterExpr; columns: readonly string[] }> = [];
    for (let at = 0; at < rows.length; at += size) {
      out.push({ filter: keySetFilter(columns, rows.slice(at, at + size)), columns });
    }
    return out;
  });
}

/** `at` in ascending primary-key order (input order when a row has no complete key). */
export function pkOrder(
  rows: readonly Record<string, unknown>[],
  at: number[],
  pkCols: readonly string[],
): number[] {
  if (pkCols.length === 0 || at.length < 2) return at;
  if (at.some((i) => pkCols.some((c) => rows[i]![c] === undefined || rows[i]![c] === null))) {
    return at;
  }
  return at.toSorted((a, b) => {
    for (const c of pkCols) {
      const x = rows[a]![c] as number | string | bigint;
      const y = rows[b]![c] as number | string | bigint;
      if (x === y) continue;
      return x < y ? -1 : 1;
    }
    return a - b;
  });
}

/**
 * The group's INSERT; `undefined` on a uniqueness conflict. A conflict on
 * the primary key of rows that generate their identity is rethrown: an
 * IDENTITY collides only after a reseed, and skipping the row would lose it.
 */
async function tryInsert(
  runner: TIgnoreRunner,
  group: TIgnoreGroup,
): Promise<TDbInsertIgnoreSlot[] | undefined> {
  try {
    return await runner.insert(group);
  } catch (error) {
    if (!isConflict(error)) throw error;
    if (group.generated && error.hint?.primaryKey === true) throw error;
    return undefined;
  }
}

/** Retries the halves of a group whose INSERT collides, in input order; a lone colliding row is skipped. */
async function bisect(runner: TIgnoreRunner, group: TIgnoreGroup): Promise<TDbInsertIgnoreSlot[]> {
  const mid = group.rows.length >> 1;
  const out: TDbInsertIgnoreSlot[] = [];
  for (const rows of [group.rows.slice(0, mid), group.rows.slice(mid)]) {
    if (rows.length === 0) continue;
    const half = { rows, generated: group.generated };
    out.push(
      ...((await tryInsert(runner, half)) ??
        (rows.length === 1 ? [null] : await bisect(runner, half))),
    );
  }
  return out;
}

/**
 * One group of a conflict-ignoring insert: one slot per row, `null` for a
 * row skipped because it collides with a stored row.
 */
export async function ignoreGroup(
  group: TIgnoreGroup,
  mode: TIgnoreMode,
  ctx: TIgnoreContext,
): Promise<TDbInsertIgnoreSlot[]> {
  const { runner, keySets, exact, pkCols } = ctx;
  if (!mode.precheck && !mode.lock) {
    const direct = await tryInsert(runner, group);
    if (direct) return direct;
    if (group.rows.length === 1) return [null];
  }

  const columns = [...new Set(keySets.flat())];
  const stored: Record<string, unknown>[] = [];
  for (const filters of storedKeyFilters(group.rows, keySets)) {
    stored.push(...(await runner.findStored(filters, columns)));
  }
  const skipped = collisions(group.rows, stored, keySets, exact);
  if (mode.lock) {
    for (const lock of lockFilters(skipped, keySets, pkCols)) {
      await runner.lockStored(lock.filter, lock.columns);
    }
  }
  // Standalone with nothing known stored: a value equal under the collation, or a race
  if (skipped.size === 0 && !mode.precheck && !mode.lock) return bisect(runner, group);

  const keep = group.rows.map((_, i) => i).filter((i) => !skipped.has(i));
  // In a caller's transaction the new keys go in by primary key, so two
  // transactions inserting overlapping keys lock them in the same order
  const ordered = mode.precheck && !group.generated ? pkOrder(group.rows, keep, pkCols) : keep;
  const inserted = new Map<number, TDbInsertIgnoreSlot>();
  if (ordered.length > 0) {
    const sorted = { rows: ordered.map((i) => group.rows[i]!), generated: group.generated };
    const slots = await tryInsert(runner, sorted);
    if (slots) {
      slots.forEach((slot, k) => inserted.set(ordered[k]!, slot));
    } else {
      // A race or a collation-equal value: halves in INPUT order, so an earlier row wins
      const survivors = { rows: keep.map((i) => group.rows[i]!), generated: group.generated };
      const halves = keep.length === 1 ? [null] : await bisect(runner, survivors);
      halves.forEach((slot, k) => inserted.set(keep[k]!, slot));
    }
  }
  return group.rows.map((_, i) => (skipped.has(i) ? null : inserted.get(i)!));
}

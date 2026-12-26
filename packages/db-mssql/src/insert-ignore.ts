import { isConflict, uniqueKeyTuple } from "@atscript/db";
import type { FilterExpr, TDbInsertIgnoreSlot } from "@atscript/db";
import type { TSqlFragment } from "@atscript/db-sql-tools";

import { inListParams, mssqlDialect } from "./dialect";
import { MSSQL_MAX_PARAMS } from "./driver/params";
import type { TInsertRun } from "./insert";
import { readLockHint } from "./read-lock";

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
 * - `lock`: every stored row the key SELECT found is locked by primary key
 *   (`WITH (XLOCK, ROWLOCK, FORCESEEK)`) before the survivors are inserted.
 *
 * The key SELECT reads `WITH (READCOMMITTED)` at any isolation level, so no
 * lock it takes outlives it ({@link keyRowsSql}).
 *
 * A failed statement ends only itself (XACT_ABORT OFF), so a skipped row
 * never aborts the transaction. Only uniqueness conflicts are skipped; one
 * that ended the transaction (an application's pool with XACT_ABORT ON) is
 * thrown.
 */

/** Rows one INSERT statement takes: one identity run of one chunk (`insertRuns`), a row without columns alone (`columnlessApart`). */
export type TIgnoreGroup = Omit<TInsertRun, "at">;

/** `precheck`: look the stored keys up before inserting; `lock`: lock the stored rows found. */
export interface TIgnoreMode {
  precheck: boolean;
  lock: boolean;
}

/** What {@link ignoreGroup} needs of the adapter. */
export interface TIgnoreRunner {
  /** Inserts the group's rows (one statement); the inserted ids. */
  insert(group: TIgnoreGroup): Promise<TDbInsertIgnoreSlot[]>;
  /**
   * The stored rows each of `filters` matches, `columns` read (decimals as
   * exact text), in one statement: a `UNION ALL` of one SELECT per filter.
   */
  findStored(
    filters: readonly FilterExpr[],
    columns: readonly string[],
  ): Promise<Record<string, unknown>[]>;
  /** Locks the stored rows of `filter` for update, ordered by `columns` ({@link lockRowsSql}). */
  lockStored(filter: FilterExpr, columns: readonly string[]): Promise<void>;
  /**
   * Whether the server has ended the transaction the statements run in: with
   * XACT_ABORT ON a failed INSERT rolls the whole transaction back.
   */
  ended(): boolean;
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
  return fields.length > 1 ? n * fields.length : inListParams(n);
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
 * The key SELECT's table hint. In a REPEATABLE READ or SERIALIZABLE
 * transaction a plain SELECT keeps a share lock on every row it reads (and
 * SERIALIZABLE its ranges) until the transaction ends: a scanned key SELECT
 * would lock the whole table, and two transactions that then lock the same
 * row for update would deadlock. READCOMMITTED releases them with the
 * statement; under READ_COMMITTED_SNAPSHOT it reads the last committed rows
 * and takes none.
 */
const KEY_ROWS_HINT = " WITH (READCOMMITTED)";

/** `SELECT columns[, extra] FROM table<hint> WHERE where`. */
function hintedSelect(
  table: string,
  hint: string,
  where: TSqlFragment,
  columns: readonly string[],
  extra?: string,
): string {
  const list = columns.map((column) => mssqlDialect.quoteIdentifier(column));
  if (extra) list.push(extra);
  return `SELECT ${list.join(", ")} FROM ${mssqlDialect.quoteTable(table)}${hint} WHERE ${where.sql}`;
}

/**
 * `SELECT columns[, extra] FROM table WITH (READCOMMITTED) WHERE w1 UNION
 * ALL SELECT … WHERE w2`: one branch per key set. OR-ed in one WHERE, two
 * OPENJSON key lists are read again for every row of the table (seconds
 * per chunk on 10,000 rows).
 */
export function keyRowsSql(
  table: string,
  wheres: readonly TSqlFragment[],
  columns: readonly string[],
  extra: string | undefined,
): TSqlFragment {
  return {
    sql: wheres
      .map((where) => hintedSelect(table, KEY_ROWS_HINT, where, columns, extra))
      .join(" UNION ALL "),
    params: wheres.flatMap((where) => where.params),
  };
}

/**
 * `SELECT columns FROM table WITH (XLOCK, ROWLOCK, FORCESEEK) WHERE where
 * ORDER BY columns`: rule 14's update lock, through index seeks only. A
 * read keeps its exclusive lock on every row it passes, and the optimizer
 * may scan for a composite key or for many keys of a small table, which
 * would lock the whole table. `where` is an equality on a whole primary or
 * unique key, so there is always an index to seek.
 */
export function lockRowsSql(
  table: string,
  where: TSqlFragment,
  columns: readonly string[],
): TSqlFragment {
  const hint = readLockHint({ mode: "update", wait: "block" }, true);
  const order = columns.map((column) => `${mssqlDialect.quoteIdentifier(column)} ASC`);
  return {
    sql: `${hintedSelect(table, hint, where, columns)} ORDER BY ${order.join(", ")}`,
    params: where.params,
  };
}

/**
 * The positions of the input rows whose key tuple (`uniqueKeyTuple`,
 * `exact` columns by value) is among `stored`'s.
 */
export function collisions(
  rows: readonly Record<string, unknown>[],
  stored: readonly Record<string, unknown>[],
  keySets: readonly (readonly string[])[],
  exact: { has(column: string): boolean },
): Set<number> {
  const tuples = keySets.map((fields) => {
    const set = new Set<string>();
    for (const doc of stored) {
      const tuple = uniqueKeyTuple(doc, fields, exact);
      if (tuple !== undefined) set.add(tuple);
    }
    return set;
  });
  const hits = new Set<number>();
  rows.forEach((row, i) => {
    const hit = keySets.some((fields, k) => {
      const tuple = uniqueKeyTuple(row, fields, exact);
      return tuple !== undefined && tuples[k]!.has(tuple);
    });
    if (hit) hits.add(i);
  });
  return hits;
}

/**
 * The locks of `stored`, the rows the key SELECT found. Each equals an
 * input row's key under the server's comparison (case and trailing spaces
 * as the collation says), so each is a row the batch collides with, an
 * exact match or not. By primary key, since an XLOCK read through a unique
 * index locks the index entry and not the row (an UPDATE of another column
 * would not wait); on a table without one, by the first key set the row
 * has a value of. Each row once, sliced as {@link storedKeyFilters} slices.
 */
export function lockFilters(
  stored: readonly Record<string, unknown>[],
  keySets: readonly (readonly string[])[],
  pkCols: readonly string[],
): Array<{ filter: FilterExpr; columns: readonly string[] }> {
  const bySet = new Map<readonly string[], Map<string, Record<string, unknown>>>();
  for (const doc of stored) {
    const columns =
      pkCols.length > 0
        ? pkCols
        : keySets.find((fields) => uniqueKeyTuple(doc, fields) !== undefined);
    if (!columns) continue;
    let docs = bySet.get(columns);
    if (!docs) bySet.set(columns, (docs = new Map()));
    docs.set(uniqueKeyTuple(doc, columns)!, doc);
  }
  return [...bySet].flatMap(([columns, docs]) =>
    storedKeyFilters([...docs.values()], [columns]).map(([filter]) => ({
      filter: filter!,
      columns,
    })),
  );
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
 * The group's INSERT; `undefined` on a uniqueness conflict. Rethrown are a
 * conflict that ended the transaction (XACT_ABORT ON: every later
 * statement would fail with it too, nothing of the call is written) and a
 * conflict on the primary key of rows that generate their identity (an
 * IDENTITY collides only after a reseed, and skipping the row would lose it).
 */
async function tryInsert(
  runner: TIgnoreRunner,
  group: TIgnoreGroup,
): Promise<TDbInsertIgnoreSlot[] | undefined> {
  try {
    return await runner.insert(group);
  } catch (error) {
    if (!isConflict(error) || runner.ended()) throw error;
    if (group.generated && error.hint?.primaryKey === true) throw error;
    return undefined;
  }
}

/** Retries the halves of a group whose INSERT collides, in input order; a lone colliding row is skipped. */
async function bisect(runner: TIgnoreRunner, group: TIgnoreGroup): Promise<TDbInsertIgnoreSlot[]> {
  if (group.rows.length === 1) return [null];
  const mid = group.rows.length >> 1;
  const out: TDbInsertIgnoreSlot[] = [];
  for (const rows of [group.rows.slice(0, mid), group.rows.slice(mid)]) {
    const half = { rows, generated: group.generated };
    out.push(...((await tryInsert(runner, half)) ?? (await bisect(runner, half))));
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
  const optimistic = !mode.precheck && !mode.lock;
  if (optimistic) {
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
    for (const lock of lockFilters(stored, keySets, pkCols)) {
      await runner.lockStored(lock.filter, lock.columns);
    }
  }
  // Standalone with nothing known stored: a value equal under the collation, or a race
  if (skipped.size === 0 && optimistic) return bisect(runner, group);

  const slots: TDbInsertIgnoreSlot[] = group.rows.map(() => null);
  const keep = group.rows.map((_, i) => i).filter((i) => !skipped.has(i));
  if (keep.length === 0) return slots;
  const rowsAt = (at: number[]) => ({
    rows: at.map((i) => group.rows[i]!),
    generated: group.generated,
  });
  // In a caller's transaction the new keys go in by primary key, so two
  // transactions inserting overlapping keys lock them in the same order
  const ordered = mode.precheck && !group.generated ? pkOrder(group.rows, keep, pkCols) : keep;
  const inserted = await tryInsert(runner, rowsAt(ordered));
  if (inserted) {
    inserted.forEach((slot, k) => (slots[ordered[k]!] = slot));
  } else {
    // A race or a collation-equal value: halves in INPUT order, so an earlier row wins
    const halves = await bisect(runner, rowsAt(keep));
    halves.forEach((slot, k) => (slots[keep[k]!] = slot));
  }
  return slots;
}

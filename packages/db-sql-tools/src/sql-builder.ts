import type { DbControls, UniquSelect, TFieldOps, TDbWriteLimit } from "@atscript/db";
import type { TDbDefaultFn, TDbFieldMeta, TDbReadLock } from "@atscript/db";

import type { SqlDialect, TSqlFragment } from "./dialect";
import { finalizeParams, nullsOrderSql, nullsPlacementOf, pagingSql } from "./dialect";
import { fromSourceHint, fromSourceSql, type TSqlFromSource } from "./from-source";

/** ` <output>` — an INSERT's `output` clause with its leading space — or `""`. */
function outputSql(output: string | undefined): string {
  return output ? ` ${output}` : "";
}

/**
 * An INSERT of `rows` rows that name no column: see {@link SqlDialect.insertDefaults}.
 * `output` as in {@link buildInsert}.
 */
function insertDefaults(
  dialect: SqlDialect,
  table: string,
  rows: number,
  output?: string,
): TSqlFragment {
  const values = dialect.insertDefaults?.(rows) ?? "DEFAULT VALUES";
  return {
    sql: `INSERT INTO ${dialect.quoteTable(table)}${outputSql(output)} ${values}`,
    params: [],
  };
}

/**
 * Builds an INSERT statement. `output` is a clause rendered between the
 * column list and `VALUES` (or `DEFAULT VALUES`) — T-SQL's
 * `OUTPUT INSERTED."id"`; parameter-free.
 */
export function buildInsert(
  dialect: SqlDialect,
  table: string,
  data: Record<string, unknown>,
  output?: string,
): TSqlFragment {
  const keys = Object.keys(data);
  if (keys.length === 0) return insertDefaults(dialect, table, 1, output);
  const cols = keys.map((k) => dialect.quoteIdentifier(k)).join(", ");
  const placeholders = keys.map(() => "?").join(", ");
  return finalizeParams(dialect, {
    sql: `INSERT INTO ${dialect.quoteTable(table)} (${cols})${outputSql(output)} VALUES (${placeholders})`,
    params: keys.map((k) => dialect.toValue(data[k])),
  });
}

/**
 * Single-row INSERT builder that reuses the statement text per column
 * signature — the same SQL {@link buildInsert} renders, built once per
 * distinct key list (in order) of the rows of one table instead of per row.
 * Bounded: once `max` signatures are held the cache starts over; it starts
 * over too when the table or the `output` clause ({@link buildInsert})
 * changes.
 */
export class InsertSqlCache {
  private readonly _sql = new Map<string, string>();
  private _table?: string;
  private _output?: string;
  /** The previous row's keys and SQL — a batch of one shape skips the signature. */
  private _lastKeys?: string[];
  private _lastSql = "";

  constructor(
    private readonly _dialect: SqlDialect,
    private readonly _max = 64,
  ) {}

  build(table: string, data: Record<string, unknown>, output?: string): TSqlFragment {
    return this._build(table, data, Object.keys(data), output);
  }

  /**
   * {@link buildInsertMany} of `rows` over `columns` — through {@link build}
   * when that is the same statement: one row whose own keys are `columns`,
   * in that order.
   */
  buildMany(
    table: string,
    rows: readonly Record<string, unknown>[],
    columns: readonly string[],
    output?: string,
  ): TSqlFragment {
    if (rows.length === 1) {
      const keys = Object.keys(rows[0]!);
      if (sameKeys(keys, columns)) return this._build(table, rows[0]!, keys, output);
    }
    return buildInsertMany(this._dialect, table, rows, columns, output);
  }

  /** {@link build} of `data`, whose own keys are `keys`. */
  private _build(
    table: string,
    data: Record<string, unknown>,
    keys: string[],
    output: string | undefined,
  ): TSqlFragment {
    if (table !== this._table || output !== this._output) {
      this._sql.clear();
      this._table = table;
      this._output = output;
      this._lastKeys = undefined;
    }
    let sql: string | undefined;
    if (this._lastKeys !== undefined && sameKeys(this._lastKeys, keys)) {
      sql = this._lastSql;
    } else {
      const signature = keys.join("\0");
      sql = this._sql.get(signature);
      if (sql === undefined) {
        sql = buildInsert(this._dialect, table, data, output).sql;
        if (this._sql.size >= this._max) this._sql.clear();
        this._sql.set(signature, sql);
      }
      this._lastKeys = keys;
      this._lastSql = sql;
    }
    const dialect = this._dialect;
    const params: unknown[] = [];
    for (const key of keys) params.push(dialect.toValue(data[key]));
    return { sql, params };
  }
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * The columns of a multi-row INSERT: the union of the rows' keys, in
 * first-seen order (rows may differ in shape — an optional field omitted on
 * some).
 */
export function insertManyColumns(rows: readonly Record<string, unknown>[]): string[] {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) columns.add(key);
  }
  return [...columns];
}

/**
 * Splits `rows` into batches that stay under the driver's bind-parameter limit
 * (PostgreSQL ~65535, MySQL packet size): `maxParams` (default 60000) divided
 * by the column count, and at most `maxRows` rows (default: no cap; SQL
 * Server takes 1000 rows per VALUES list). Returns the shared column union
 * and the batches.
 */
export function chunkInsertRows(
  rows: readonly Record<string, unknown>[],
  maxParams = 60000,
  maxRows = Infinity,
): { columns: string[]; batches: Record<string, unknown>[][] } {
  const columns = insertManyColumns(rows);
  const byParams = columns.length > 0 ? Math.floor(maxParams / columns.length) : rows.length;
  const size = Math.max(1, Math.min(byParams, maxRows));
  const batches: Record<string, unknown>[][] = [];
  for (let offset = 0; offset < rows.length; offset += size) {
    batches.push(rows.slice(offset, offset + size));
  }
  return { columns, batches };
}

/**
 * Builds a multi-row `INSERT … VALUES (…), (…)` statement over `columns`
 * (default: {@link insertManyColumns} of `rows`). A row lacking a column gets
 * `DEFAULT` — exactly what a single-row INSERT omitting it stores. Callers
 * split large inputs into batches themselves (passing the same `columns` to
 * each) and append any `RETURNING` clause. `output` as in {@link buildInsert}.
 */
export function buildInsertMany(
  dialect: SqlDialect,
  table: string,
  rows: readonly Record<string, unknown>[],
  columns: readonly string[] = insertManyColumns(rows),
  output?: string,
): TSqlFragment {
  if (columns.length === 0) return insertDefaults(dialect, table, rows.length, output);
  const cols = columns.map((k) => dialect.quoteIdentifier(k)).join(", ");
  const fullRow = `(${columns.map(() => "?").join(", ")})`;
  const params: unknown[] = [];
  const clauses: string[] = [];
  for (const row of rows) {
    let missing = false;
    for (const k of columns) {
      if (k in row) params.push(dialect.toValue(row[k]));
      else missing = true;
    }
    clauses.push(
      missing ? `(${columns.map((k) => (k in row ? "?" : "DEFAULT")).join(", ")})` : fullRow,
    );
  }
  return finalizeParams(dialect, {
    sql: `INSERT INTO ${dialect.quoteTable(table)} (${cols})${outputSql(output)} VALUES ${clauses.join(", ")}`,
    params,
  });
}

/**
 * Builds a SELECT statement with optional sort, limit, offset, projection.
 * `table` may be a derived source (a pruned view read).
 * `lock` appends a row-locking clause — see {@link readLockSql} — or, on a
 * dialect with `SqlDialect.readLockHint`, hints the table in FROM.
 * `defaultOrder` is the ORDER BY list used when `$sort` orders
 * nothing — a search's relevance order; its params bind after the WHERE's.
 * `extraColumns` are parameter-free SELECT-list items appended verbatim after
 * the projection.
 */
export function buildSelect(
  dialect: SqlDialect,
  table: TSqlFromSource,
  where: TSqlFragment,
  controls?: DbControls,
  lock?: TDbReadLock,
  defaultOrder?: TSqlFragment,
  extraColumns?: string,
): TSqlFragment {
  const cols = selectList(dialect, controls?.$select, extraColumns);
  const lockHint = lock && typeof table === "string" ? dialect.readLockHint?.(lock) : undefined;
  let sql = `SELECT ${fromSourceHint(table)}${cols} FROM ${fromSourceSql(dialect, table)}${lockHint ?? ""} WHERE ${where.sql}`;
  const params = [...where.params];

  const orderBy = orderByList(dialect, controls?.$sort, controls?.$nulls);
  if (orderBy) {
    sql += ` ORDER BY ${orderBy}`;
  } else if (defaultOrder?.sql) {
    sql += ` ORDER BY ${defaultOrder.sql}`;
    params.push(...defaultOrder.params);
  }

  sql += pagingSql(
    dialect,
    controls?.$limit as number | undefined,
    controls?.$skip as number | undefined,
    !!(orderBy || defaultOrder?.sql),
    params,
  );

  if (lock && lockHint === undefined) {
    sql += readLockSql(lock, dialect.shareLock, dialect.skipLocked);
  }

  return finalizeParams(dialect, { sql, params });
}

/** The SELECT list of a read: the projection, then the verbatim `extraColumns`. */
function selectList(
  dialect: SqlDialect,
  select: UniquSelect | undefined,
  extraColumns: string | undefined,
): string {
  const projection = buildProjection(dialect, select);
  return extraColumns ? `${projection}, ${extraColumns}` : projection;
}

/**
 * The row-locking clause of a locking read — `" FOR UPDATE"`,
 * `" FOR SHARE NOWAIT"`, `" FOR UPDATE SKIP LOCKED"`, … (PostgreSQL and
 * MySQL 8 share the syntax; `share` / `skipLocked` — a dialect's own words
 * for `FOR SHARE` / `SKIP LOCKED`); `""` without a lock. Goes after
 * `LIMIT` / `OFFSET`.
 */
export function readLockSql(
  lock: TDbReadLock | undefined,
  share = "FOR SHARE",
  skipLocked = "SKIP LOCKED",
): string {
  if (!lock) return "";
  const mode = lock.mode === "share" ? ` ${share}` : " FOR UPDATE";
  if (lock.wait === "nowait") return `${mode} NOWAIT`;
  if (lock.wait === "skipLocked") return `${mode} ${skipLocked}`;
  return mode;
}

/**
 * `"col" ASC, "other" DESC` of a physical `$sort` — `""` when it orders
 * nothing. A key with a `$nulls` entry places NULL as asked
 * ({@link nullsOrderSql}); `prefix` is prepended verbatim to each quoted
 * column (`t.` → `t."col"`).
 */
export function orderByList(
  dialect: SqlDialect,
  sort: DbControls["$sort"],
  nulls?: DbControls["$nulls"],
  prefix = "",
): string {
  if (!sort) {
    return "";
  }
  const parts: string[] = [];
  for (const [col, dir] of Object.entries(sort)) {
    parts.push(
      nullsOrderSql(
        dialect,
        prefix + dialect.quoteIdentifier(col),
        dir === -1,
        nullsPlacementOf(nulls, col),
      ),
    );
  }
  return parts.join(", ");
}

/**
 * The row-number column {@link buildPartitionedSelect} adds to every row;
 * {@link stripPartitionRowNumber} removes it from the result rows.
 */
export const PARTITION_ROW_NUMBER_ALIAS = "__atscript_rn";

/**
 * Builds a SELECT whose `$skip` / `$limit` apply to each partition — the rows
 * sharing the values of the `partitionBy` columns (physical names) — instead
 * of to the whole result: a `ROW_NUMBER() OVER (PARTITION BY … ORDER BY
 * <$sort>)` window (without a `$sort`: `SqlDialect.emptyOrderBy`) in a
 * derived table, filtered on the row number. The rows
 * of each partition come out in `$sort` order (partitions interleave); every
 * row carries {@link PARTITION_ROW_NUMBER_ALIAS}. `extraColumns` are
 * parameter-free SELECT-list items appended verbatim after the projection, as
 * in {@link buildSelect}, but each one's name (its alias) must differ from
 * every projected column (every table column when the projection is `*`):
 * the rows are read through a derived table, and engines such as SQL Server
 * require unique column names there ({@link buildSelect} has no such limit).
 * Window functions need SQLite ≥ 3.25, MySQL ≥ 8.0 or MariaDB ≥ 10.2.
 */
export function buildPartitionedSelect(
  dialect: SqlDialect,
  table: TSqlFromSource,
  where: TSqlFragment,
  controls: DbControls,
  partitionBy: readonly string[],
  extraColumns?: string,
): TSqlFragment {
  const cols = selectList(dialect, controls.$select, extraColumns);
  const rn = dialect.quoteIdentifier(PARTITION_ROW_NUMBER_ALIAS);
  const orderBy = orderByList(dialect, controls.$sort, controls.$nulls);
  const window =
    `PARTITION BY ${partitionBy.map((col) => dialect.quoteIdentifier(col)).join(", ")}` +
    (orderBy ? ` ORDER BY ${orderBy}` : (dialect.emptyOrderBy ?? ""));
  const inner =
    `SELECT ${fromSourceHint(table)}${cols}, ROW_NUMBER() OVER (${window}) AS ${rn}` +
    ` FROM ${fromSourceSql(dialect, table)} WHERE ${where.sql}`;
  const skip = (controls.$skip as number | undefined) ?? 0;
  const limit = controls.$limit as number | undefined;
  const params = [...where.params, skip];
  let sql = `SELECT * FROM (${inner}) AS ${dialect.quoteIdentifier("__atscript_p")} WHERE ${rn} > ?`;
  if (limit !== undefined && limit !== null) {
    sql += ` AND ${rn} <= ?`;
    params.push(skip + limit);
  }
  sql += ` ORDER BY ${rn}`;
  return finalizeParams(dialect, { sql, params });
}

/** Removes {@link PARTITION_ROW_NUMBER_ALIAS} from rows read by {@link buildPartitionedSelect}. */
export function stripPartitionRowNumber<R extends Record<string, unknown>>(rows: R[]): R[] {
  for (const row of rows) {
    delete row[PARTITION_ROW_NUMBER_ALIAS];
  }
  return rows;
}

// ── Full replace ────────────────────────────────────────────

/**
 * Marker value for {@link buildUpdate}: the column is assigned its DDL
 * `DEFAULT` (`SET "col" = DEFAULT`, no bound parameter). Produced by
 * {@link fillReplacePayload} for columns whose function default the engine
 * owns; never appears in a patch.
 */
export const SQL_DEFAULT: unique symbol = Symbol("SQL_DEFAULT");

/** One physical column a full replace must assign. */
export interface TReplaceColumn {
  /** Physical column name. */
  name: string;
  /**
   * `true` when the engine owns this column's function default (`now`,
   * `uuid`, `increment` listed in the adapter's `nativeDefaultFns()`): an
   * omitted value re-applies the DDL `DEFAULT` instead of storing NULL.
   */
  useDefault: boolean;
}

/**
 * The columns a full replace assigns on a SQL adapter: the readable's
 * `storedDescriptors` (non-ignored, not derived — a generated column is
 * never assigned) except the primary key — the row is matched by the filter,
 * and an omitted PK must never be nulled or re-defaulted. Static value
 * defaults are filled SDK-side before the adapter sees the row, so only
 * native function defaults are flagged. Ignored and derived descriptors in
 * `fields` are skipped, so `fieldDescriptors` works too. Insert-only columns
 * (`number.timestamp.created`) are left out: a replace keeps
 * their stored value.
 */
export function replaceColumnsFor(
  fields: readonly TDbFieldMeta[],
  nativeFns: ReadonlySet<TDbDefaultFn>,
): TReplaceColumn[] {
  const out: TReplaceColumn[] = [];
  for (const fd of fields) {
    // Insert-only columns (`number.timestamp.created`) keep their stored value.
    if (fd.ignored || fd.isPrimaryKey || fd.derived || fd.insertOnly) continue;
    const def = fd.defaultValue;
    out.push({
      name: fd.physicalName,
      useDefault: def?.kind === "fn" && nativeFns.has(def.fn),
    });
  }
  return out;
}

/**
 * Turns a (physical-name) replace payload into a FULL row assignment: every
 * column in `columns` the payload omits becomes `null` — or {@link SQL_DEFAULT}
 * when the engine owns its function default — so an UPDATE-based replace never
 * retains a value the caller left out. This is the SQL counterpart of the
 * whole-document replace the memory and MongoDB adapters do natively. The
 * version column is excluded (`buildUpdate` appends the OCC bump itself), and
 * so are `skip` columns: the `@db.onUpdate.inc` counters (the statement
 * increments them) and those of `TDbReplaceOptions.keep` (they stay as stored).
 * Returns a new object; `data` is not mutated.
 */
export function fillReplacePayload(
  data: Record<string, unknown>,
  columns: readonly TReplaceColumn[],
  versionColumn?: string,
  skip?: readonly string[],
): Record<string, unknown> {
  const full: Record<string, unknown> = { ...data };
  for (const col of columns) {
    if (col.name === versionColumn || col.name in full || skip?.includes(col.name)) continue;
    full[col.name] = col.useDefault ? SQL_DEFAULT : null;
  }
  return full;
}

/**
 * Builds an UPDATE ... SET ... WHERE statement with optional LIMIT.
 *
 * A value of {@link SQL_DEFAULT} renders as `<col> = DEFAULT` (full replace).
 *
 * Optimistic concurrency control (OCC) hooks:
 * - `versionColumn` — when supplied, the builder appends
 *   `<col> = <col> + 1` to the SET list. The bump is **mandatory** whenever
 *   `versionColumn` is set, regardless of whether `expectedVersion` is
 *   supplied. If the version column doesn't auto-increment on every write,
 *   OCC silently degrades to no protection. A caller that must not bump (a
 *   version-exempt patch, `TDbUpdateOptions.keepVersion`) passes
 *   `versionColumn: undefined`, which also drops the CAS predicate — callers
 *   never combine that with `expectedVersion`.
 * - `expectedVersion` — when supplied, the builder appends
 *   `AND <col> = ?` to the WHERE clause and pushes the value. Requires
 *   `versionColumn` (CAS targets that column); supplying `expectedVersion`
 *   without `versionColumn` is a programmer error and throws.
 *
 * `limit` renders `LIMIT n`; as `{ count, orderBy }` also
 * `ORDER BY <orderBy>` before it (MySQL's bounded `UPDATE`). It renders
 * `LIMIT` whatever the dialect: an adapter whose dialect has no `LIMIT`
 * (T-SQL) passes no `limit` and renders its bounded writes itself.
 */
// oxlint-disable-next-line max-params
export function buildUpdate(
  dialect: SqlDialect,
  table: string,
  data: Record<string, unknown>,
  where: TSqlFragment,
  limit?: number | TSqlWriteLimit,
  ops?: TFieldOps,
  versionColumn?: string,
  expectedVersion?: number,
): TSqlFragment {
  const setClauses: string[] = [];
  const params: unknown[] = [];

  for (const [key, value] of Object.entries(data)) {
    if (value === SQL_DEFAULT) {
      // Full-replace fill: hand the column back to its DDL DEFAULT (no param).
      setClauses.push(`${dialect.quoteIdentifier(key)} = DEFAULT`);
      continue;
    }
    setClauses.push(`${dialect.quoteIdentifier(key)} = ?`);
    params.push(dialect.toValue(value));
  }

  // Append pre-separated field operations; a NULL counts as 0, as on every adapter
  if (ops?.inc) {
    for (const key in ops.inc) {
      const col = dialect.quoteIdentifier(key);
      setClauses.push(`${col} = COALESCE(${col}, 0) + ?`);
      params.push(ops.inc[key]!);
    }
  }
  if (ops?.mul) {
    for (const key in ops.mul) {
      const col = dialect.quoteIdentifier(key);
      setClauses.push(`${col} = COALESCE(${col}, 0) * ?`);
      params.push(ops.mul[key]!);
    }
  }

  // Programmer-error guard: CAS targets the version column, so it's meaningless without one.
  if (expectedVersion !== undefined && versionColumn === undefined) {
    throw new Error("buildUpdate: expectedVersion requires versionColumn");
  }

  let whereSql = where.sql;
  const whereParams: unknown[] = [];

  if (versionColumn !== undefined) {
    const vcol = dialect.quoteIdentifier(versionColumn);
    // OCC: auto-bump goes at the end of the SET list so it's grouped visually
    // after user data and field ops in logs.
    setClauses.push(`${vcol} = ${vcol} + 1`);
    // OCC: CAS predicate. If the row's stored version doesn't match, the
    // driver reports zero affected rows.
    if (expectedVersion !== undefined) {
      whereSql += ` AND ${vcol} = ?`;
      whereParams.push(expectedVersion);
    }
  }

  const sql =
    `UPDATE ${dialect.quoteTable(table)} SET ${setClauses.join(", ")} WHERE ${whereSql}` +
    limitSql(limit);

  return finalizeParams(dialect, {
    sql,
    params: [...params, ...where.params, ...whereParams],
  });
}

/**
 * Builds a DELETE ... WHERE statement with an optional LIMIT — as
 * `{ count, orderBy }` with an ORDER BY before it. `limit` renders `LIMIT`
 * whatever the dialect: an adapter whose dialect has no `LIMIT` (T-SQL)
 * passes none and renders its bounded writes itself.
 */
export function buildDelete(
  dialect: SqlDialect,
  table: string,
  where: TSqlFragment,
  limit?: number | TSqlWriteLimit,
): TSqlFragment {
  const sql = `DELETE FROM ${dialect.quoteTable(table)} WHERE ${where.sql}` + limitSql(limit);
  return finalizeParams(dialect, { sql, params: where.params });
}

/**
 * Whether `filter` pins at most one row by itself: it holds all key columns
 * `keyColumns` (a primary key, physical names), each equal to a scalar
 * (`{ id: 5 }` or `{ id: { $eq: 5 } }`), beside any other condition, such as
 * the owner of a bound table (`{ $and: [owner, { id: 5 }] }`). Such a filter
 * runs without the `LIMIT 1` subquery. It has to: a database that waited for
 * the lock of the row looks at the plain conditions again, not at those in a
 * subquery, so the row could have another owner by then.
 */
export function isExactKeyFilter(filter: unknown, keyColumns: readonly string[]): boolean {
  if (
    keyColumns.length === 0 ||
    typeof filter !== "object" ||
    filter === null ||
    Array.isArray(filter)
  ) {
    return false;
  }
  const f = filter as Record<string, unknown>;
  if (Array.isArray(f.$and) && f.$and.some((part) => isExactKeyFilter(part, keyColumns))) {
    return true;
  }
  for (const col of keyColumns) {
    if (!Object.hasOwn(f, col)) {
      return false;
    }
    let value = f[col];
    if (
      typeof value === "object" &&
      value !== null &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      const ops = Object.keys(value);
      if (ops.length !== 1 || ops[0] !== "$eq") {
        return false;
      }
      value = (value as { $eq: unknown }).$eq;
    }
    const t = typeof value;
    if (t !== "string" && t !== "number" && t !== "bigint" && t !== "boolean") {
      return false;
    }
  }
  return true;
}

/**
 * The row bound of an `UPDATE` / `DELETE` on engines that render
 * `ORDER BY … LIMIT n` on writes (MySQL).
 */
export interface TSqlWriteLimit {
  /** Rows the statement may touch (rendered inline). */
  count: number;
  /** Rendered `ORDER BY` list (see {@link orderByList}). */
  orderBy?: string;
}

/** ` [ORDER BY …] LIMIT n` of an UPDATE / DELETE, or `""` when unbounded. */
function limitSql(limit: number | TSqlWriteLimit | undefined): string {
  if (limit === undefined) return "";
  if (typeof limit === "number") return ` LIMIT ${limit}`;
  return (limit.orderBy ? ` ORDER BY ${limit.orderBy}` : "") + ` LIMIT ${limit.count}`;
}

/**
 * The expression a `@db.column.derived` column is generated from: the
 * dialect's typed {@link SqlDialect.jsonExtract} over the (unqualified,
 * quoted) JSON source column — the same extraction a view's JSON leaf uses,
 * so both read a leaf identically. Parameter-free by contract; rendered in
 * `CREATE TABLE` / `ADD COLUMN` as `GENERATED ALWAYS AS (<expr>)`.
 *
 * @throws when `field` is not derived or the dialect has no `jsonExtract`.
 */
export function derivedColumnExpr(dialect: SqlDialect, field: TDbFieldMeta): string {
  const derived = field.derived;
  if (!derived) {
    throw new Error(`Column "${field.physicalName}" is not a derived column`);
  }
  if (!dialect.jsonExtract) {
    throw new Error(
      `Derived column "${field.physicalName}": JSON extraction is not supported by this adapter`,
    );
  }
  return dialect.jsonExtract(
    dialect.quoteIdentifier(derived.sourceColumn),
    derived.jsonPath,
    derived.type,
  );
}

/**
 * Builds a column projection (SELECT clause fields).
 *
 * @param qualifier - optional table alias every column (and the `*`
 *   fallback) is qualified with (`"t"."col"`), for projections over a joined
 *   or aliased source such as the geo / vector search subqueries.
 */
export function buildProjection(
  dialect: SqlDialect,
  select?: UniquSelect,
  qualifier?: string,
): string {
  const prefix = qualifier === undefined ? "" : `${dialect.quoteTable(qualifier)}.`;
  const fields = select?.asArray;
  if (!fields) {
    return `${prefix}*`;
  }
  let sql = "";
  for (let i = 0; i < fields.length; i++) {
    if (i > 0) {
      sql += ", ";
    }
    sql += prefix + dialect.quoteIdentifier(fields[i]);
  }
  return sql || `${prefix}*`;
}

/**
 * One query counting the rows of `quotedTable` that `columns` cannot hold as
 * a primary key: rows with a NULL in one of them, plus every row of a group
 * sharing the same values. Schema sync asks it before rebuilding the key of
 * a populated table (result column `violations`). Reads no table itself:
 * {@link SqlDialect.dummyFrom} ends it.
 */
export function buildKeyViolationCount(
  dialect: SqlDialect,
  quotedTable: string,
  columns: readonly string[],
): string {
  const cols = columns.map((c) => dialect.quoteIdentifier(c));
  const anyNull = cols.map((c) => `${c} IS NULL`).join(" OR ");
  const noNull = cols.map((c) => `${c} IS NOT NULL`).join(" AND ");
  return (
    `SELECT (SELECT COUNT(*) FROM ${quotedTable} WHERE ${anyNull}) + ` +
    `(SELECT COALESCE(SUM(${dialect.quoteIdentifier("n")}), 0) FROM ` +
    `(SELECT COUNT(*) AS ${dialect.quoteIdentifier("n")} FROM ${quotedTable} WHERE ${noNull} ` +
    `GROUP BY ${cols.join(", ")} HAVING COUNT(*) > 1) ${dialect.quoteIdentifier("d")}) AS ` +
    dialect.quoteIdentifier("violations") +
    (dialect.dummyFrom ?? "")
  );
}

export { buildCreateView } from "./view-builder";

/**
 * Narrows an UPDATE / DELETE to the first rows of a bounded write
 * ({@link TDbWriteLimit}) on engines without
 * `UPDATE/DELETE … ORDER BY … LIMIT`: `where AND <key> IN (SELECT <key> FROM
 * <table> WHERE where ORDER BY … LIMIT n)`. `keyCols` are already-quoted key
 * expressions (the primary key columns, or SQLite's `rowid`). The filter is
 * repeated on the outer statement so a row changed out of it meanwhile is
 * left alone. Unfinalized (`?` placeholders).
 *
 * It renders `LIMIT`, and for a composite key a row-value `(a, b) IN (…)`,
 * whatever the dialect: an adapter whose dialect has neither (T-SQL) does
 * not call it and renders its bounded writes itself.
 */
export function writeLimitWhere(
  dialect: SqlDialect,
  quotedTable: string,
  keyCols: readonly string[],
  where: TSqlFragment,
  bound: TDbWriteLimit,
): TSqlFragment {
  const cols = keyCols.join(", ");
  const key = keyCols.length === 1 ? cols : `(${cols})`;
  const order = orderByList(dialect, bound.sort, bound.nulls);
  return {
    sql:
      `${where.sql} AND ${key} IN (SELECT ${cols} FROM ${quotedTable} WHERE ${where.sql}` +
      ` ORDER BY ${order} LIMIT ${writeLimitCount(bound)})`,
    params: [...where.params, ...where.params],
  };
}

/** The validated row count of a bounded write — a positive safe integer, rendered inline. */
export function writeLimitCount(bound: TDbWriteLimit): number {
  if (!Number.isSafeInteger(bound.limit) || bound.limit < 1) {
    throw new Error(`Invalid write limit: ${String(bound.limit)}`);
  }
  return bound.limit;
}

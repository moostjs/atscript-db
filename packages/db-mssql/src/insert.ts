import type { TDbFieldMeta } from "@atscript/db";
import { buildInsertMany, chunkInsertRows, insertManyColumns } from "@atscript/db-sql-tools";
import type { InsertSqlCache, TSqlFragment } from "@atscript/db-sql-tools";

import { columnDefaultSql } from "./ddl";
import { mssqlDialect, qi, quoteTableName } from "./dialect";
import { MSSQL_MAX_PARAMS } from "./driver/params";

/** The most rows of one `VALUES` list (more fail with error 10738). */
const MAX_VALUES_ROWS = 1000;

/** The derived table of an ordered insert, and its row-order column. */
const ROWS = "_v";
const ORD = "__as_ord";

/** The table variable a generated-identity insert OUTPUTs the inserted keys INTO. */
const KEYS = "@keys";

/** The table an insert writes, as the insert planner needs it. */
export interface TMssqlInsertTarget {
  /** The table's name, `schema.table` when it has a schema. */
  table: string;
  /** The physical IDENTITY column (always part of the primary key), if the table has one. */
  identity?: string;
  /**
   * Physical primary-key columns and their SQL types: what a statement
   * inserting generated identities OUTPUTs (into a table variable of them).
   */
  keys: ReadonlyArray<{ column: string; type: string }>;
  /**
   * The SQL of `column` in a row of a multi-row generated-identity insert
   * that leaves it out — its default cast to its type, or `NULL` (a derived
   * table's `VALUES` cannot hold `DEFAULT`).
   */
  fill(column: string): string;
  /** Renders the one-row INSERTs, once per column list (`InsertSqlCache` over `mssqlDialect`). */
  inserts: InsertSqlCache;
}

/**
 * {@link TMssqlInsertTarget.fill} of a table's `fields`: a column's default
 * ({@link columnDefaultSql}) cast to its type (`typeMapper`), else `NULL`.
 */
export function defaultFill(
  fields: readonly TDbFieldMeta[],
  typeMapper: (field: TDbFieldMeta) => string,
): (column: string) => string {
  const fills = new Map<string, string>();
  for (const field of fields) {
    const value = columnDefaultSql(field);
    if (value !== undefined) {
      fills.set(field.physicalName, `CAST(${value} AS ${typeMapper(field)})`);
    }
  }
  return (column) => fills.get(column) ?? "NULL";
}

/** One statement of an insert. */
export interface TMssqlInsertStatement extends TSqlFragment {
  /** Positions of the rows it inserts, in the input. */
  at: number[];
  /**
   * Whether it generates identities: its rows are the inserted rows' keys
   * ({@link withKeys}), which follow the rows' order once sorted by
   * {@link sortByIdentity}.
   */
  generated: boolean;
}

/** Whether `row` leaves the identity to the server (no value, or `null`). */
function generates(row: Record<string, unknown>, identity: string | undefined): boolean {
  return identity !== undefined && (row[identity] === undefined || row[identity] === null);
}

/** `row` without `column`. */
export function without(row: Record<string, unknown>, column: string): Record<string, unknown> {
  if (!(column in row)) return row;
  const { [column]: _, ...rest } = row;
  return rest;
}

/** `OUTPUT INSERTED."k1", INSERTED."k2" INTO @keys` of a generated-identity insert ({@link withKeys}). */
function outputClause(target: TMssqlInsertTarget): string {
  return `OUTPUT ${target.keys.map((k) => `INSERTED.${qi(k.column)}`).join(", ")} INTO ${KEYS}`;
}

/**
 * A generated-identity `insert` (its {@link outputClause}) reading back the
 * keys it inserted: `DECLARE @keys TABLE (<key columns>); <insert>; SELECT
 * <key columns> FROM @keys`. An OUTPUT without INTO is refused on a table
 * with an enabled trigger (334), so every one goes INTO. Under an INSTEAD OF
 * INSERT trigger, OUTPUT reports the rows as the INSERT would have written
 * them: their identity is 0 (`insertedId: 0`), and the rows the trigger
 * stores, if it does, have other ids.
 */
function withKeys(target: TMssqlInsertTarget, insert: TSqlFragment): TSqlFragment {
  const declared = target.keys.map((k) => `${qi(k.column)} ${k.type}`).join(", ");
  const columns = target.keys.map((k) => qi(k.column)).join(", ");
  return {
    sql: `DECLARE ${KEYS} TABLE (${declared}); ${insert.sql}; SELECT ${columns} FROM ${KEYS}`,
    params: insert.params,
  };
}

/**
 * `insert` with IDENTITY_INSERT on around it (scoped to the statement's
 * `sp_executesql` call); as is when the table has no identity.
 */
function withIdentityInsert(target: TMssqlInsertTarget, insert: TSqlFragment): TSqlFragment {
  if (target.identity === undefined) return insert;
  const quoted = quoteTableName(target.table);
  return {
    sql: `SET IDENTITY_INSERT ${quoted} ON; ${insert.sql}; SET IDENTITY_INSERT ${quoted} OFF`,
    params: insert.params,
  };
}

/**
 * The statement of a one-row insert:
 * - an identity left to the server: `INSERT … OUTPUT INSERTED.<key…> INTO
 *   @keys VALUES (…)` (or `DEFAULT VALUES` without columns), the keys read
 *   back ({@link withKeys});
 * - an identity given: the INSERT between `SET IDENTITY_INSERT … ON` / `OFF`;
 * - no identity: a plain INSERT.
 */
export function planInsertOne(
  row: Record<string, unknown>,
  target: TMssqlInsertTarget,
  at = 0,
): TMssqlInsertStatement {
  const { identity, table, inserts } = target;
  if (generates(row, identity)) {
    const insert = inserts.build(table, without(row, identity!), outputClause(target));
    return { ...withKeys(target, insert), at: [at], generated: true };
  }
  return { ...withIdentityInsert(target, inserts.build(table, row)), at: [at], generated: false };
}

/**
 * The statements of a multi-row insert, in input order. Rows are chunked to
 * at most 2,098 parameters and 1,000 rows per statement; each chunk is cut
 * into consecutive runs of rows that leave the identity to the server or
 * give it, so an earlier row still wins a unique collision:
 *
 * - a run that gives identities: one multi-row INSERT between
 *   `SET IDENTITY_INSERT … ON` / `OFF`;
 * - a run that generates them: `INSERT … OUTPUT INSERTED.<key…> INTO @keys
 *   SELECT … FROM (VALUES (…, 0), (…, 1)) … ORDER BY <ord>`, the keys read
 *   back ({@link withKeys}) — SQL Server assigns identities in the ORDER BY
 *   of an INSERT … SELECT, so the inserted keys sorted by identity follow
 *   the rows ({@link sortByIdentity});
 * - a table without an identity: one multi-row INSERT per chunk.
 *
 * A row is one statement when it is alone in its run, and so is every row
 * without columns (`DEFAULT VALUES` inserts one row).
 */
export function planInsertMany(
  rows: readonly Record<string, unknown>[],
  target: TMssqlInsertTarget,
): TMssqlInsertStatement[] {
  return insertRuns(rows, target.identity).flatMap((run) =>
    planRun(run.rows, run.at, run.generated, target),
  );
}

/** Rows of a multi-row insert that one statement can take (see {@link insertRuns}). */
export interface TInsertRun {
  rows: Record<string, unknown>[];
  /** Their positions in the input. */
  at: number[];
  /** Whether they leave the identity to the server. */
  generated: boolean;
}

/**
 * The runs of a multi-row insert, in input order: chunks of at most 2,098
 * parameters and 1,000 rows, each cut into consecutive runs of rows that
 * leave the identity to the server or give it ({@link planInsertMany}).
 */
export function insertRuns(
  rows: readonly Record<string, unknown>[],
  identity: string | undefined,
): TInsertRun[] {
  const runs: TInsertRun[] = [];
  const { batches } = chunkInsertRows(rows, MSSQL_MAX_PARAMS, MAX_VALUES_ROWS);
  let offset = 0;
  for (const batch of batches) {
    for (const run of identityRuns(batch, identity)) {
      const at = run.rows.map((_, i) => offset + run.start + i);
      runs.push({ rows: run.rows, at, generated: run.generated });
    }
    offset += batch.length;
  }
  return runs;
}

/**
 * `run` with each of its rows that names no column a run of its own (one
 * `DEFAULT VALUES` statement, {@link planRun}), the rows between them kept
 * together: so every run, and every part of one, is one statement (a
 * conflict-ignoring insert's group, which a conflict refuses whole).
 */
export function columnlessApart(run: TInsertRun, identity: string | undefined): TInsertRun[] {
  const parts: TInsertRun[] = [];
  /** The part the next row with columns joins. */
  let open: TInsertRun | undefined;
  run.rows.forEach((row, k) => {
    const at = run.at[k]!;
    if (namedColumns([row], run.generated, identity).length === 0) {
      parts.push({ rows: [row], at: [at], generated: run.generated });
      open = undefined;
    } else if (open) {
      open.rows.push(row);
      open.at.push(at);
    } else {
      parts.push((open = { rows: [row], at: [at], generated: run.generated }));
    }
  });
  return parts;
}

/** The columns an INSERT of `rows` names: theirs, but an identity they leave to the server. */
function namedColumns(
  rows: readonly Record<string, unknown>[],
  generated: boolean,
  identity: string | undefined,
): string[] {
  return insertManyColumns(rows).filter((c) => !generated || c !== identity);
}

/** Consecutive runs of `rows` that all generate the identity, or all give it. */
function identityRuns(
  rows: readonly Record<string, unknown>[],
  identity: string | undefined,
): Array<{ start: number; rows: Record<string, unknown>[]; generated: boolean }> {
  const runs: Array<{ start: number; rows: Record<string, unknown>[]; generated: boolean }> = [];
  rows.forEach((row, i) => {
    const generated = generates(row, identity);
    const last = runs.at(-1);
    if (last?.generated === generated) last.rows.push(row);
    else runs.push({ start: i, rows: [row], generated });
  });
  return runs;
}

function planRun(
  rows: Record<string, unknown>[],
  at: number[],
  generated: boolean,
  target: TMssqlInsertTarget,
): TMssqlInsertStatement[] {
  const { identity, table } = target;
  const columns = namedColumns(rows, generated, identity);
  if (rows.length === 1 || columns.length === 0) {
    return rows.map((row, i) => planInsertOne(row, target, at[i]));
  }
  if (generated) {
    return [{ ...withKeys(target, orderedInsert(rows, columns, target)), at, generated: true }];
  }
  const insert = buildInsertMany(mssqlDialect, table, rows, columns);
  return [{ ...withIdentityInsert(target, insert), at, generated: false }];
}

/**
 * `INSERT INTO t (cols) OUTPUT … SELECT cols FROM (VALUES (?, ?, 0), …) AS "_v" (cols, "__as_ord") ORDER BY "__as_ord"`.
 * A cell a row leaves out is `target.fill(column)`.
 */
function orderedInsert(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
  target: TMssqlInsertTarget,
): TSqlFragment {
  const params: unknown[] = [];
  const values = rows.map((row, ord) => {
    const cells = columns.map((column) => {
      if (!(column in row)) return target.fill(column);
      params.push(mssqlDialect.toValue(row[column]));
      return "?";
    });
    return `(${cells.join(", ")}, ${ord})`;
  });
  const cols = columns.map(qi).join(", ");
  return {
    sql:
      `INSERT INTO ${quoteTableName(target.table)} (${cols}) ${outputClause(target)} ` +
      `SELECT ${cols} FROM (VALUES ${values.join(", ")}) AS ${qi(ROWS)} (${cols}, ${qi(ORD)}) ` +
      `ORDER BY ${qi(ORD)}`,
    params,
  };
}

/** The key rows of a generated-identity insert, sorted by their `identity` value (as integers). */
export function sortByIdentity(
  rows: readonly Record<string, unknown>[],
  identity: string,
): Record<string, unknown>[] {
  const key = (row: Record<string, unknown>): bigint => BigInt(String(row[identity]));
  return rows
    .map((row) => ({ row, key: key(row) }))
    .toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ row }) => row);
}

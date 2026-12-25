import { CasExhaustedError, DbError, invalidQuery } from "./db-error";
import { isEmptyObject } from "./shared/object";
import type { TDbVersion } from "./ops";
import type { AtscriptDbTable } from "./table/db-table";
import type { FilterExpr, TDbUpdateResult, TWriteOptions } from "./types";

/**
 * Options of {@link withOptimisticRetry}. Every option other than
 * `maxAttempts` / `delay` is a {@link TWriteOptions} option, passed to the
 * `updateOne` of every attempt.
 */
export interface WithOptimisticRetryOptions<
  Row = Record<string, unknown>,
> extends TWriteOptions<Row> {
  /** Maximum number of attempts before giving up. Defaults to `5`. */
  maxAttempts?: number;
  /**
   * Optional hook invoked between failed attempts. Receives the 1-based
   * attempt number that just failed. Useful for exponential backoff with
   * jitter. Default behavior is to retry immediately.
   */
  delay?: (attempt: number) => Promise<void>;
}

/**
 * Runs a read-modify-write loop under optimistic concurrency control (OCC).
 *
 * Reads the row via `findOne({ filter })`, hands it to `mutator`, then applies
 * the returned patch with `$cas: { [versionColumn]: row[versionColumn] }`. On
 * a version conflict (`matchedCount === 0`) it re-reads the row, calls the
 * mutator with the fresh state, and retries — up to `maxAttempts` times.
 *
 * A mutator that returns `undefined` or an empty object `{}` aborts without
 * writing: the helper resolves `{ matchedCount: 1, modifiedCount: 0 }` and the
 * version does not move.
 *
 * The update addresses the row that was read by its primary key, so a patch may
 * change the unique field `filter` names. On a table without a primary key the
 * filter itself is threaded into the update payload: there the patch must not
 * change its fields.
 *
 * @throws {DbError} with code `INVALID_QUERY` if `table` has no
 *   `@db.column.version` column — the helper would have no version to thread
 *   into `$cas` and would silently degrade to last-write-wins.
 * @throws {DbError} with code `NOT_FOUND` if the initial `findOne` returns
 *   `null`. The mutator is not invoked with a fabricated row.
 * @throws {CasExhaustedError} if `maxAttempts` is reached without a
 *   successful commit.
 */

export async function withOptimisticRetry<TRow>(
  table: AtscriptDbTable<any, TRow> | AtscriptDbTable,
  filter: Record<string, unknown>,
  mutator: (
    // `any` on an untyped table
    row: unknown extends TRow ? any : TRow,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined,
  opts?: WithOptimisticRetryOptions<TRow>,
): Promise<TDbUpdateResult> {
  const versionColumn = table.versionColumn;
  if (versionColumn === undefined) {
    throw invalidQuery(
      "$cas",
      `withOptimisticRetry: table "${table.tableName}" has no ` +
        `@db.column.version column — CAS cannot be applied`,
    );
  }

  const target = table as AtscriptDbTable;
  const { maxAttempts = 5, delay, ...write } = opts ?? {};
  let lastSeenVersion: TDbVersion | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const row = (await target.findOne({
      filter: filter as FilterExpr,
    })) as Record<string, unknown> | null;

    if (row === null) {
      throw new DbError("NOT_FOUND", [
        {
          path: "$cas",
          message:
            `withOptimisticRetry: row not found in "${table.tableName}" ` +
            `for filter ${JSON.stringify(filter)}`,
        },
      ]);
    }

    lastSeenVersion = row[versionColumn] as TDbVersion;
    const patch = await mutator(row as TRow);

    // Explicit no-write: a mutator returning `undefined` or `{}`
    // decided there is nothing to change. Nothing is written and nothing bumps
    // — a no-op must not invalidate every other reader's version. The row was
    // just read by `findOne`, so `matchedCount: 1` is honest. Callers who want
    // a fence call `updateOne({ ...pk, $cas })` directly (versioned touch).
    if (patch === undefined || isEmptyObject(patch)) {
      return { matchedCount: 1, modifiedCount: 0 };
    }

    const result = await target.updateOne(
      {
        ...rowKey(table.primaryKeys, row, filter),
        ...patch,
        $cas: { [versionColumn]: lastSeenVersion },
      },
      write as TWriteOptions<unknown>,
    );

    if (result.matchedCount > 0) {
      return result;
    }

    if (attempt < maxAttempts && delay !== undefined) {
      await delay(attempt);
    }
  }

  throw new CasExhaustedError(maxAttempts, lastSeenVersion);
}

/** The fields that address the read `row`: its primary key, else the caller's `filter`. */
function rowKey(
  primaryKeys: readonly string[],
  row: Record<string, unknown>,
  filter: Record<string, unknown>,
): Record<string, unknown> {
  if (primaryKeys.length === 0) return filter;
  return Object.fromEntries(primaryKeys.map((field) => [field, row[field]]));
}

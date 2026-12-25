/** One column of a result set, as node-mssql describes it in array row mode. */
export interface TColumnMeta {
  name: string;
  type?: { declaration?: string };
}

/**
 * A node-mssql result set read in array row mode: each row the values in
 * column order, `columns` (not enumerable) the columns in that order.
 */
export type TMssqlRecordset = unknown[][] & { columns?: readonly TColumnMeta[] };

/**
 * The rows of `recordset` as the adapter reads them, one object per row:
 *
 * - a name the result repeats (`SELECT "id", "id"`, `$groupBy=id,id`) has
 *   one value, the last one's, as on pg and mysql2 (node-mssql's own row
 *   objects would gather them into an array);
 * - a BIGINT value (tedious reads it as text: BIGINT columns, `COUNT_BIG`,
 *   BIGINT identities from `OUTPUT`) becomes a number while it is a safe
 *   integer, and stays text beyond, so a `long` stays exact;
 * - every other value is as node-mssql reads it: BIT a boolean, NVARCHAR /
 *   NCHAR text, FLOAT a number, GEOGRAPHY a parsed point.
 */
export function rowObjects(recordset: TMssqlRecordset): Record<string, unknown>[] {
  const columns = recordset.columns ?? [];
  const names = columns.map((column) => column.name);
  const bigint = columns.map((column) => column.type?.declaration === "bigint");
  const rows: Record<string, unknown>[] = Array.from({ length: recordset.length });
  for (let r = 0; r < recordset.length; r++) {
    const values = recordset[r]!;
    const row: Record<string, unknown> = {};
    for (let i = 0; i < names.length; i++) {
      const value = values[i];
      row[names[i]!] = bigint[i] && typeof value === "string" ? bigintValue(value) : value;
    }
    rows[r] = row;
  }
  return rows;
}

/** BIGINT text as a number while it is a safe integer, else as is. */
function bigintValue(text: string): number | string {
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : text;
}

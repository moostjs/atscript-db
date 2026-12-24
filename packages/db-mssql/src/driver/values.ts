/** Column metadata node-mssql attaches to a result set (`recordset.columns`). */
interface TColumnMeta {
  type?: { declaration?: string };
}

/** A node-mssql result set: its rows, plus the column metadata. */
export type TMssqlRecordset = Record<string, unknown>[] & {
  columns?: Record<string, TColumnMeta>;
};

/**
 * The rows of `recordset` as the adapter reads them: a BIGINT value
 * (tedious reads it as text: BIGINT columns, `COUNT_BIG`, BIGINT identities
 * from `OUTPUT`) becomes a number while it is a safe integer, and stays text
 * beyond, so a `long` stays exact. Every other value is as node-mssql reads
 * it: BIT a boolean, NVARCHAR / NCHAR text, FLOAT a number, GEOGRAPHY a
 * parsed point. The rows are converted in place.
 */
export function normalizeRows(recordset: TMssqlRecordset): Record<string, unknown>[] {
  const columns = recordset.columns;
  if (!columns) return recordset;
  const bigints: string[] = [];
  for (const name in columns) {
    if (columns[name]?.type?.declaration === "bigint") bigints.push(name);
  }
  if (bigints.length === 0) return recordset;
  for (const row of recordset) {
    for (const name of bigints) {
      const value = row[name];
      if (typeof value === "string") row[name] = bigintValue(value);
    }
  }
  return recordset;
}

/** BIGINT text as a number while it is a safe integer, else as is. */
function bigintValue(text: string): number | string {
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : text;
}

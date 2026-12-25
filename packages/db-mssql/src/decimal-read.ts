import type { UniquSelect } from "@atscript/db";

import { qi } from "./dialect";

/** The decimal columns a read returns as exact text. */
export interface TDecimalReads {
  /** The SELECT-list items: `CONVERT(VARCHAR(48), "price") AS "__as_d0", …`. */
  extra: string;
  /** Each item's alias and the column it reads. */
  aliases: Array<[alias: string, column: string]>;
}

/**
 * The exact-text reads of a row read's decimal columns — every one of
 * `decimalColumns` without a projection, else those it selects — or
 * `undefined` when it reads none. The driver reads a DECIMAL as a lossy JS
 * number; `CONVERT(VARCHAR(48), d)` prints its exact digits at the column's
 * scale (`"12.50"`). The aliases are positional (`__as_d0`, …): never a
 * table column's name, so an ORDER BY still sorts the column by value.
 */
export function decimalReads(
  decimalColumns: ReadonlySet<string>,
  select?: UniquSelect,
): TDecimalReads | undefined {
  if (decimalColumns.size === 0) return undefined;
  const selected = select?.asArray;
  const columns = selected?.length
    ? selected.filter((c) => decimalColumns.has(c))
    : [...decimalColumns];
  if (columns.length === 0) return undefined;
  const aliases = columns.map((column, i): [string, string] => [`__as_d${i}`, column]);
  const extra = aliases
    .map(([alias, column]) => `CONVERT(VARCHAR(48), ${qi(column)}) AS ${qi(alias)}`)
    .join(", ");
  return { extra, aliases };
}

/** `rows` with each decimal column set to its exact text, the extra columns removed (in place). */
export function restoreDecimals<R extends Record<string, unknown>>(
  rows: R[],
  reads: TDecimalReads | undefined,
): R[] {
  if (!reads) return rows;
  for (const row of rows) {
    const values = row as Record<string, unknown>;
    for (const [alias, column] of reads.aliases) {
      values[column] = values[alias];
      delete values[alias];
    }
  }
  return rows;
}

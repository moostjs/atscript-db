/**
 * The table's one full-text index: the one the model wants (pure), the one
 * the server has, and their DDL. SQL Server allows one full-text index per
 * table, so the text members of every `@db.index.fulltext` group share it.
 */
import { splitFulltextFields } from "@atscript/db";
import type { TDbIndex } from "@atscript/db";

import { mssqlStringLiteral, qi } from "../quote";
import { FULLTEXT_LCID, groupLcid, keepsStopwords } from "./languages";

/** The catalog every managed full-text index is in (created once per database, never dropped). */
export const FULLTEXT_CATALOG = "atscript__fulltext";

/** The name schema sync reports the table's full-text index under. */
export const FULLTEXT_CHANGE = "atscript__fulltext";

/** The full-text index a model wants. */
export interface TFullTextPlan {
  /** Text members (physical names), sorted by name, each with the LCID it is indexed in. */
  columns: Array<{ name: string; lcid: number }>;
  stoplist: "SYSTEM" | "OFF";
  /** Sync warnings: a language the server lacks, a column in groups of two languages, `none` next to a language. */
  warnings: string[];
}

/** Columns sorted by name. */
const byName = <C extends { name: string }>(columns: C[]): C[] =>
  columns.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const languageName = (lcid: number): string =>
  Object.entries(FULLTEXT_LCID).find(([, id]) => id === lcid)?.[0] ?? String(lcid);

/**
 * Whether a table can have SQL Server's full-text index: a table (not a
 * view) with a single-column primary key, on a server with Full-Text Search.
 */
export function canHaveFullText(table: {
  isView: boolean;
  pkCols: readonly string[];
  fullTextInstalled: boolean;
}): boolean {
  return !table.isView && table.pkCols.length === 1 && table.fullTextInstalled;
}

/**
 * The full-text index the model wants, `undefined` for none: only where the
 * table can have one ({@link canHaveFullText}), when its fulltext groups
 * have text members (integer members match by number).
 *
 * - Each column is indexed in its group's language (`groupLcid`); a column
 *   in two groups takes the first group's (declaration order), with a warning.
 * - The stop list is `OFF` when any group's language is `none`, else
 *   `SYSTEM`; `none` next to a language is warned.
 */
export function desiredFullText(input: {
  table: string;
  indexes: ReadonlyMap<string, TDbIndex>;
  pkCols: readonly string[];
  isView: boolean;
  fullTextInstalled: boolean;
  available: ReadonlySet<number> | undefined;
}): TFullTextPlan | undefined {
  if (!canHaveFullText(input)) return undefined;
  const groups = [...input.indexes.values()].filter(
    (i) => i.type === "fulltext" && splitFulltextFields(i).text.length > 0,
  );
  if (groups.length === 0) return undefined;
  const warnings: string[] = [];
  const columns = new Map<string, { lcid: number; group: string }>();
  for (const group of groups) {
    const lcid = groupLcid(group, input.available);
    const wanted = group.language === undefined ? undefined : FULLTEXT_LCID[group.language];
    if (wanted !== undefined && wanted !== lcid) {
      warnings.push(
        `[atscript/db-mssql] fulltext index "${group.name}": this SQL Server has no ${group.language} word breaker (LCID ${wanted}) — its fields are indexed without a language (no word forms)`,
      );
    }
    for (const field of splitFulltextFields(group).text) {
      const first = columns.get(field.name);
      if (!first) {
        columns.set(field.name, { lcid, group: group.name });
      } else if (first.lcid !== lcid) {
        warnings.push(
          `[atscript/db-mssql] fulltext index "${group.name}": "${field.name}" is indexed in ${languageName(first.lcid)} (index "${first.group}"); SQL Server keeps one language per column`,
        );
      }
    }
  }
  const none = keepsStopwords(groups);
  if (none && groups.some((g) => g.language !== "none")) {
    warnings.push(
      `[atscript/db-mssql] table "${input.table}": a fulltext index of language "none" turns the stop list off for the table's one full-text index — stop words stay searchable in every group`,
    );
  }
  return {
    columns: byName([...columns].map(([name, { lcid }]) => ({ name, lcid }))),
    stoplist: none ? "OFF" : "SYSTEM",
    warnings,
  };
}

/** The columns and stop list of a full-text index: what creates it (`createFullTextSql`). */
export interface TFullTextShape {
  columns: ReadonlyArray<{ name: string; lcid: number }>;
  /** As `STOPLIST =` takes it: `SYSTEM`, `OFF` or a quoted stop-list name. */
  stoplist: string;
}

/**
 * What sync compares (`body:1033,title:1033|SYSTEM`; the columns sorted by
 * name); the catalog and key are not part of it.
 */
export function fullTextDefinition(plan: TFullTextShape): string {
  return `${byName([...plan.columns])
    .map((c) => `${c.name}:${c.lcid}`)
    .join(",")}|${plan.stoplist}`;
}

/**
 * The table's live full-text index: one row per column, with the catalog,
 * the stop list (its id, and the name of a custom one), the column's
 * language and the key index's column.
 */
export const LIVE_FULLTEXT_SQL =
  `SELECT cat.name AS "catalog", fi.stoplist_id AS "stoplist", sl.name AS "stoplistName", ` +
  `c.name AS "col", fic.language_id AS "lang", kc.name AS "key" ` +
  `FROM sys.fulltext_indexes fi ` +
  `JOIN sys.fulltext_catalogs cat ON cat.fulltext_catalog_id = fi.fulltext_catalog_id ` +
  `LEFT JOIN sys.fulltext_stoplists sl ON sl.stoplist_id = fi.stoplist_id ` +
  `LEFT JOIN sys.fulltext_index_columns fic ON fic.object_id = fi.object_id ` +
  `LEFT JOIN sys.columns c ON c.object_id = fic.object_id AND c.column_id = fic.column_id ` +
  `LEFT JOIN sys.index_columns kic ON kic.object_id = fi.object_id ` +
  `AND kic.index_id = fi.unique_index_id AND kic.key_ordinal = 1 ` +
  `LEFT JOIN sys.columns kc ON kc.object_id = kic.object_id AND kc.column_id = kic.column_id ` +
  `WHERE fi.object_id = OBJECT_ID(?)`;

/** A row of {@link LIVE_FULLTEXT_SQL}. */
export interface TLiveFullTextRow {
  catalog: string;
  stoplist: number | null;
  /** A custom stop list's name. */
  stoplistName?: string | null;
  col: string | null;
  lang: number | null;
  key: string | null;
}

/** The table's live full-text index. */
export interface TLiveFullText {
  catalog: string;
  /** As {@link fullTextDefinition} renders it; a custom stop list reads as its quoted name. */
  definition: string;
  /** Its columns, sorted by name. */
  columns: string[];
  /** The key index's column. */
  key?: string;
  /** Its columns with their LCIDs, and its stop list: what re-creates it as it is. */
  shape: TFullTextShape;
}

/** The live index of {@link LIVE_FULLTEXT_SQL}'s rows (`stoplist_id` 0 → SYSTEM, NULL → OFF), `undefined` for none. */
export function liveFullText(rows: readonly TLiveFullTextRow[]): TLiveFullText | undefined {
  const first = rows[0];
  if (!first) return undefined;
  const columns = byName(
    rows.filter((r) => r.col !== null).map((r) => ({ name: r.col!, lcid: Number(r.lang) })),
  );
  const stoplist =
    first.stoplist === null
      ? "OFF"
      : first.stoplist === 0
        ? "SYSTEM"
        : qi(first.stoplistName ?? String(first.stoplist));
  const shape = { columns, stoplist };
  return {
    catalog: first.catalog,
    definition: fullTextDefinition(shape),
    columns: columns.map((c) => c.name),
    key: first.key ?? undefined,
    shape,
  };
}

/** Creates the managed catalog once per database. */
export const ENSURE_CATALOG_SQL =
  `IF NOT EXISTS (SELECT 1 FROM sys.fulltext_catalogs WHERE name = ${mssqlStringLiteral(FULLTEXT_CATALOG)}) ` +
  `CREATE FULLTEXT CATALOG ${qi(FULLTEXT_CATALOG)}`;

/** `CREATE FULLTEXT INDEX` of `plan` on `quotedTable`, keyed by the unique index `keyIndex` (the primary key's). */
export function createFullTextSql(
  quotedTable: string,
  plan: TFullTextShape,
  keyIndex: string,
): string {
  const columns = plan.columns.map((c) => `${qi(c.name)} LANGUAGE ${c.lcid}`).join(", ");
  return (
    `CREATE FULLTEXT INDEX ON ${quotedTable} (${columns}) KEY INDEX ${qi(keyIndex)} ` +
    `ON ${qi(FULLTEXT_CATALOG)} WITH (CHANGE_TRACKING = AUTO, STOPLIST = ${plan.stoplist})`
  );
}

/** Drops the table's full-text index. */
export function dropFullTextSql(quotedTable: string): string {
  return `DROP FULLTEXT INDEX ON ${quotedTable}`;
}

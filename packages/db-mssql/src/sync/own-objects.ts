/**
 * What somebody added to a table by hand, carried through a rebuild
 * (`recreateTable`): the old table's triggers, CHECK constraints, and the
 * indexes and unique constraints that are not the adapter's (`atscript__…`
 * indexes, the primary key). They are read before the old table is dropped
 * and made again on the new one, which has the old name by then, in the
 * same transaction, as they were: a trigger from its own text (its head
 * naming the trigger and the table as they are now: a rename leaves the
 * text as it was written), with the QUOTED_IDENTIFIER / ANSI_NULLS it was
 * created with, disabled again and in its first / last place; a CHECK as
 * trusted, untrusted or disabled as it was; change tracking with its
 * TRACK_COLUMNS_UPDATED. One that does not fit the new table (it names a
 * column the model dropped, or a column's new type can't take it) fails
 * the rebuild and names it; the transaction leaves the table as it was.
 *
 * Refused before anything changes, naming the object:
 * - a login without VIEW DEFINITION on the table: the catalog hides from it
 *   what a rebuild must keep (a DENY, a trigger's text);
 * - a table under a security policy (row-level security): a new table is
 *   under none;
 * - masked columns (dynamic data masking): a new table has no masks, and
 *   the copy of a login without UNMASK would store the masked values;
 * - a DENY on the table or one of its columns: a new table has none, so
 *   what it denies would be allowed;
 * - a ledger table: a new table is none, and a table can't become one later;
 * - change data capture: the capture instance goes with the old table,
 *   and enabling it again needs `sp_cdc_enable_table` and its msdb jobs;
 * - a trigger whose text can't be read (encrypted, CLR), or whose head
 *   (`CREATE TRIGGER <name> ON <table>`) can't be read to name the table as
 *   it is now (`TRIGGER_HEAD`: a nested block comment before it, say);
 * - an index of a kind this can't make again (XML, spatial, columnstore, …);
 * - a full-text index that is not the adapter's: SQL Server makes none
 *   inside a transaction (574).
 *
 * Left out: foreign keys and defaults (sync brings them in line with the
 * model); GRANTs (a lost one only closes access), extended properties,
 * sensitivity classifications, statistics, partitioning and index options
 * other than IGNORE_DUP_KEY (fill factor, compression, filegroup) are not
 * carried.
 */
import { MANAGED_INDEX } from "../ddl";
import { mssqlStringLiteral, qi } from "../dialect";
import { FULLTEXT_CATALOG } from "../fulltext/plan";
import { readLiveFullText } from "../fulltext/sync";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext } from "./context";

/** An object of the table's own and the statements that make it again on the new table. */
export interface TOwnObject {
  /** What messages call it. */
  kind: "trigger" | "CHECK constraint" | "index" | "unique constraint" | "change tracking";
  /** (None for a setting of the table.) */
  name?: string;
  sql: string[];
}

/** Whether the login may see the table's whole definition (`0`: the catalog hides some of it). */
const VIEW_DEFINITION_SQL = `SELECT HAS_PERMS_BY_NAME(?, 'OBJECT', 'VIEW DEFINITION') AS "granted"`;

const POLICIES_SQL =
  `SELECT DISTINCT OBJECT_SCHEMA_NAME(p.object_id) AS "schema", OBJECT_NAME(p.object_id) AS "name" ` +
  `FROM sys.security_predicates p WHERE p.target_object_id = OBJECT_ID(?)`;

const MASKED_SQL =
  `SELECT mc.name AS "name" FROM sys.masked_columns mc ` +
  `WHERE mc.object_id = OBJECT_ID(?) ORDER BY mc.column_id`;

/** The DENYs on the table and its columns (`column` NULL: the whole table). */
const DENIES_SQL =
  `SELECT p.permission_name AS "permission", USER_NAME(p.grantee_principal_id) AS "principal", ` +
  `COL_NAME(p.major_id, p.minor_id) AS "column" FROM sys.database_permissions p ` +
  `WHERE p.class = 1 AND p.major_id = OBJECT_ID(?) AND p.state = 'D' ` +
  `ORDER BY p.minor_id, p.permission_name, p.grantee_principal_id`;

/**
 * Ledger (`ledger` 0: none), change data capture, and change tracking
 * (`trackColumnsUpdated` NULL: off).
 */
const TRACKING_SQL =
  `SELECT t.ledger_type AS "ledger", t.ledger_type_desc AS "ledgerType", ` +
  `t.is_tracked_by_cdc AS "cdc", ct.is_track_columns_updated_on AS "trackColumnsUpdated" ` +
  `FROM sys.tables t LEFT JOIN sys.change_tracking_tables ct ON ct.object_id = t.object_id ` +
  `WHERE t.object_id = OBJECT_ID(?)`;

/** The DML triggers: text and settings (`NULL` text: encrypted or CLR), and their first / last events (`First INSERT,Last DELETE`). */
const TRIGGERS_SQL =
  `SELECT OBJECT_SCHEMA_NAME(tr.object_id) AS "schema", tr.name AS "name", ` +
  `m.definition AS "definition", tr.is_disabled AS "disabled", ` +
  `m.uses_quoted_identifier AS "quotedIdentifier", m.uses_ansi_nulls AS "ansiNulls", ` +
  `(SELECT STRING_AGG(CONCAT(CASE te.is_first WHEN 1 THEN N'First' ELSE N'Last' END, N' ', te.type_desc), N',') ` +
  `FROM sys.trigger_events te WHERE te.object_id = tr.object_id AND (te.is_first = 1 OR te.is_last = 1)) AS "order" ` +
  `FROM sys.triggers tr LEFT JOIN sys.sql_modules m ON m.object_id = tr.object_id ` +
  `WHERE tr.parent_id = OBJECT_ID(?) AND tr.is_ms_shipped = 0 ORDER BY tr.object_id`;

const CHECKS_SQL =
  `SELECT cc.name AS "name", cc.definition AS "definition", cc.is_disabled AS "disabled", ` +
  `cc.is_not_trusted AS "untrusted", cc.is_not_for_replication AS "notForReplication" ` +
  `FROM sys.check_constraints cc WHERE cc.parent_object_id = OBJECT_ID(?) ORDER BY cc.object_id`;

/** The indexes that are not the primary key or managed: one row per key column (key order), then per included column. */
const INDEXES_SQL =
  `SELECT i.name AS "name", i.type AS "type", i.type_desc AS "typeDesc", i.is_unique AS "unique", ` +
  `i.is_unique_constraint AS "constraint", i.ignore_dup_key AS "ignoreDupKey", ` +
  `i.is_disabled AS "disabled", i.filter_definition AS "filter", c.name AS "col", ` +
  `ic.is_descending_key AS "desc", ic.is_included_column AS "included" ` +
  `FROM sys.indexes i ` +
  `LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id ` +
  `AND (ic.key_ordinal > 0 OR ic.is_included_column = 1) ` +
  `LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
  `WHERE i.object_id = OBJECT_ID(?) AND i.type > 0 AND i.is_primary_key = 0 ` +
  `AND i.is_hypothetical = 0 AND NOT (${MANAGED_INDEX}) ` +
  `ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`;

type TFlag = boolean | number;

interface TTriggerRow {
  schema: string;
  name: string;
  definition: string | null;
  disabled: TFlag;
  quotedIdentifier: TFlag | null;
  ansiNulls: TFlag | null;
  order: string | null;
}

interface TCheckRow {
  name: string;
  definition: string;
  disabled: TFlag;
  untrusted: TFlag;
  notForReplication: TFlag;
}

interface TIndexRow {
  name: string;
  type: number;
  typeDesc: string;
  unique: TFlag;
  constraint: TFlag;
  ignoreDupKey: TFlag;
  disabled: TFlag;
  filter: string | null;
  col: string | null;
  desc: TFlag | null;
  included: TFlag | null;
}

const onOff = (flag: TFlag | null): string => (flag ? "ON" : "OFF");

/** `[name]`: quoted whatever the QUOTED_IDENTIFIER a trigger's text is run with. */
const bracket = (name: string): string => `[${name.replace(/]/g, "]]")}]`;

/**
 * An identifier as T-SQL writes it: `[…]`, `"…"` or plain (no `-` or `/`:
 * a comment may follow it without a blank).
 */
const IDENT = String.raw`(?:\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"|[^\s.;()\[\]"/-]+)`;
/** A name of one to three parts; one may be empty (`db..t`). */
const NAME = String.raw`${IDENT}(?:\s*\.\s*(?:${IDENT})?)*`;

/**
 * Blanks and comments: what may stand between the words of a trigger's
 * head. A block comment ends at its first star-slash (one way to read
 * every text: no backtracking), so a nested one does not match.
 */
const GAP = String.raw`(?:\s|--[^\n]*\n|/\*(?:[^*]|\*(?!/))*\*/)`;
/** The gap before a name, none before a `[…]` or `"…"` one; and after it, none after one. */
const BEFORE_NAME = String.raw`(?:${GAP}+|(?=[\["]))`;
const AFTER_NAME = String.raw`(?:${GAP}+|(?<=[\]"]))`;

/**
 * The head of a trigger's text, after blanks and comments: `CREATE TRIGGER
 * <name> ON <table>` (the server keeps `CREATE OR ALTER` as `CREATE   `).
 */
const TRIGGER_HEAD = new RegExp(
  String.raw`^(${GAP}*CREATE${GAP}+(?:OR${GAP}+ALTER${GAP}+)?TRIGGER${BEFORE_NAME})${NAME}(${AFTER_NAME}ON${BEFORE_NAME})${NAME}`,
  "i",
);

/**
 * `definition` (a trigger's text) with its head ({@link TRIGGER_HEAD})
 * naming the trigger `name` on the table `on`; `undefined` when the head
 * can't be read.
 */
export function triggerTextNamed(definition: string, name: string, on: string): string | undefined {
  const head = TRIGGER_HEAD.exec(definition);
  if (!head) return undefined;
  return `${head[1]}${name}${head[2]}${on}${definition.slice(head[0].length)}`;
}

/**
 * The bound table's own objects ({@link TOwnObject}), in the order they are
 * made again: indexes and unique constraints (the foreign keys of other
 * tables may use them), CHECK constraints, triggers, change tracking.
 *
 * @throws naming what a rebuild can't carry (see the module): before any change
 */
export async function readOwnObjects(ctx: TMssqlSyncContext): Promise<TOwnObject[]> {
  const table = boundTable(ctx);
  const q = table.quoted;
  const cannot = (what: string, why: string) =>
    new Error(
      `${what} of "${table.name}" is not in the model, and ${why}, so a rebuilt table would not have it. Drop it, sync, and create it again.`,
    );

  const access = await ctx.exec().get<{ granted: number | null }>(VIEW_DEFINITION_SQL, [q]);
  if (access?.granted === 0) {
    throw new Error(
      `The login can't see all of "${table.name}" (it has no VIEW DEFINITION on it), so a rebuild can't tell what the new table must keep: a DENY, a trigger's text. Grant its user VIEW DEFINITION on the table, its schema or the database, and sync again.`,
    );
  }
  const policies = await ctx.exec().all<{ schema: string; name: string }>(POLICIES_SQL, [q]);
  if (policies.length > 0) {
    const names = policies.map((p) => `"${p.schema}.${p.name}"`).join(", ");
    throw new Error(
      `"${table.name}" is under the security policy ${names} (row-level security), which a new table would not be. Change the columns by hand, or take the table out of the policy, sync, and add it back.`,
    );
  }
  const masked = await ctx.exec().all<{ name: string }>(MASKED_SQL, [q]);
  if (masked.length > 0) {
    const names = masked.map((c) => `"${c.name}"`).join(", ");
    throw new Error(
      `"${table.name}" has the masked columns ${names} (dynamic data masking), which a new table would not have, and a copy by a login without UNMASK would store the masked values. Remove the masks, sync, and add them back.`,
    );
  }
  const denies = await ctx
    .exec()
    .all<{ permission: string; principal: string; column: string | null }>(DENIES_SQL, [q]);
  if (denies.length > 0) {
    const list = denies
      .map(
        (d) =>
          `DENY ${d.permission}${d.column === null ? "" : ` on "${d.column}"`} to "${d.principal}"`,
      )
      .join(", ");
    const them = denies.length === 1 ? "it" : "them";
    throw new Error(
      `"${table.name}" has ${list}, which a rebuilt table would not have: what is denied would be allowed. Revoke ${them}, sync, and deny ${them} again.`,
    );
  }
  const tracking = await ctx.exec().get<{
    ledger: number;
    ledgerType: string;
    cdc: TFlag;
    trackColumnsUpdated: TFlag | null;
  }>(TRACKING_SQL, [q]);
  if (tracking?.ledger) {
    throw new Error(
      `"${table.name}" is a ledger table (${tracking.ledgerType}), which a rebuilt table would not be, and a table can't become one later. Change its columns by hand.`,
    );
  }
  if (tracking?.cdc) {
    throw new Error(
      `"${table.name}" is tracked by change data capture, whose capture instance a rebuild would drop (enabling it again needs sp_cdc_enable_table and its msdb jobs). Disable it for the table, sync, and enable it again.`,
    );
  }
  const fullText = await readLiveFullText(ctx, q);
  if (fullText && fullText.catalog !== FULLTEXT_CATALOG) {
    throw cannot(
      `The full-text index (catalog "${fullText.catalog}")`,
      "SQL Server makes no full-text index inside the rebuild's transaction",
    );
  }

  const own: TOwnObject[] = [];
  const indexes = new Map<string, TIndexRow[]>();
  for (const row of await ctx.exec().all<TIndexRow>(INDEXES_SQL, [q])) {
    const rows = indexes.get(row.name);
    if (rows) rows.push(row);
    else indexes.set(row.name, [row]);
  }
  for (const rows of indexes.values()) {
    const index = rows[0]!;
    // 1: clustered, 2: nonclustered (rowstore)
    if (index.type !== 1 && index.type !== 2) {
      throw cannot(`The ${index.typeDesc} index "${index.name}"`, "a rebuild can't make one again");
    }
    own.push(indexObject(q, rows));
  }

  for (const check of await ctx.exec().all<TCheckRow>(CHECKS_SQL, [q])) {
    const name = qi(check.name);
    const sql = [
      `ALTER TABLE ${q} WITH ${check.untrusted ? "NOCHECK" : "CHECK"} ADD CONSTRAINT ${name} ` +
        `CHECK ${check.notForReplication ? "NOT FOR REPLICATION " : ""}${check.definition}`,
    ];
    if (check.disabled) sql.push(`ALTER TABLE ${q} NOCHECK CONSTRAINT ${name}`);
    own.push({ kind: "CHECK constraint", name: check.name, sql });
  }

  for (const trigger of await ctx.exec().all<TTriggerRow>(TRIGGERS_SQL, [q])) {
    if (trigger.definition == null) {
      throw cannot(
        `The trigger "${trigger.name}"`,
        "its text can't be read (an encrypted or CLR trigger)",
      );
    }
    const sql = triggerSql(table.name, trigger);
    if (!sql) {
      throw cannot(
        `The trigger "${trigger.name}"`,
        "the head of its text (CREATE TRIGGER <name> ON <table>) can't be read to name the table as it is now",
      );
    }
    own.push({ kind: "trigger", name: trigger.name, sql });
  }

  if (tracking?.trackColumnsUpdated != null) {
    own.push({
      kind: "change tracking",
      sql: [
        `ALTER TABLE ${q} ENABLE CHANGE_TRACKING WITH (TRACK_COLUMNS_UPDATED = ${onOff(tracking.trackColumnsUpdated)})`,
      ],
    });
  }
  return own;
}

/** The index (or unique constraint) of `rows` ({@link INDEXES_SQL}'s) as it was: key order, included columns, filter, IGNORE_DUP_KEY, disabled. */
function indexObject(q: string, rows: readonly TIndexRow[]): TOwnObject {
  const index = rows[0]!;
  const name = qi(index.name);
  const keys = rows
    .filter((r) => r.col !== null && !r.included)
    .map((r) => `${qi(r.col!)}${r.desc ? " DESC" : ""}`)
    .join(", ");
  const included = rows.filter((r) => r.col !== null && r.included).map((r) => qi(r.col!));
  const clustered = index.type === 1 ? "CLUSTERED " : "";
  const options = index.ignoreDupKey ? " WITH (IGNORE_DUP_KEY = ON)" : "";
  const sql = [
    index.constraint
      ? `ALTER TABLE ${q} ADD CONSTRAINT ${name} UNIQUE ${clustered}(${keys})${options}`
      : `CREATE ${index.unique ? "UNIQUE " : ""}${clustered}INDEX ${name} ON ${q} (${keys})` +
        (included.length > 0 ? ` INCLUDE (${included.join(", ")})` : "") +
        (index.filter ? ` WHERE ${index.filter}` : "") +
        options,
  ];
  if (index.disabled) sql.push(`ALTER INDEX ${name} ON ${q} DISABLE`);
  return { kind: index.constraint ? "unique constraint" : "index", name: index.name, sql };
}

/**
 * The trigger's own text run again (a `CREATE TRIGGER` starts its batch:
 * `sp_executesql`), its head naming the trigger and the table schema-
 * qualified as they are now ({@link triggerTextNamed}; `undefined` when
 * the head can't be read), under the QUOTED_IDENTIFIER / ANSI_NULLS it was
 * created with — set inside an outer `sp_executesql`, whose SET options
 * end with it — then its first / last places, then disabled when it was.
 */
function triggerSql(table: string, trigger: TTriggerRow): string[] | undefined {
  const name = `${bracket(trigger.schema)}.${bracket(trigger.name)}`;
  const on = `${bracket(trigger.schema)}.${bracket(table)}`;
  const definition = triggerTextNamed(trigger.definition!, name, on);
  if (definition === undefined) return undefined;
  const text = mssqlStringLiteral(definition);
  const asCreated = trigger.quotedIdentifier && trigger.ansiNulls;
  const settings = `SET QUOTED_IDENTIFIER ${onOff(trigger.quotedIdentifier)}; SET ANSI_NULLS ${onOff(trigger.ansiNulls)}; `;
  const sql = [
    asCreated
      ? `EXEC sp_executesql ${text}`
      : `EXEC sp_executesql N'${settings}EXEC sp_executesql @text', N'@text NVARCHAR(MAX)', @text = ${text}`,
  ];
  for (const place of trigger.order?.split(",") ?? []) {
    const [order, event] = place.split(" ");
    sql.push(
      `EXEC sp_settriggerorder @triggername = ${mssqlStringLiteral(name)}, @order = N'${order}', @stmttype = N'${event}'`,
    );
  }
  if (trigger.disabled) sql.push(`DISABLE TRIGGER ${name} ON ${on}`);
  return sql;
}

/**
 * Makes `own` ({@link readOwnObjects}) again on the bound table, in the
 * caller's transaction.
 *
 * @throws naming the first one the new table does not take (the caller's
 *   transaction then rolls the rebuild back)
 */
export async function restoreOwnObjects(
  ctx: TMssqlSyncContext,
  own: readonly TOwnObject[],
): Promise<void> {
  const table = boundTable(ctx);
  for (const { kind, name, sql } of own) {
    try {
      for (const statement of sql) await run(ctx, statement);
    } catch (error) {
      throw new Error(
        `The ${kind}${name === undefined ? "" : ` "${name}"`} of "${table.name}" is not in the model and does not fit the new table: ${(error as Error).message.replace(/\.$/, "")}. Drop it, then sync again.`,
        { cause: error },
      );
    }
  }
}

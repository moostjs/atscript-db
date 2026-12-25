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
 * trusted, untrusted or disabled as it was. One that does not fit the new
 * table (it names a column the model dropped, or a column's new type can't
 * take it) fails the rebuild and names it; the transaction leaves the
 * table as it was.
 *
 * Refused before anything changes, naming the object:
 * - a table under a security policy (row-level security): a new table is
 *   under none;
 * - a trigger whose text can't be read (encrypted, CLR);
 * - an index of a kind this can't make again (XML, spatial, columnstore, …);
 * - a full-text index that is not the adapter's: SQL Server makes none
 *   inside a transaction (574).
 *
 * Left out: foreign keys and defaults (sync brings them in line with the
 * model); grants, extended properties, statistics and index options other
 * than IGNORE_DUP_KEY (fill factor, compression, filegroup) are not
 * carried.
 */
import { MANAGED_INDEX } from "../ddl";
import { mssqlStringLiteral, qi } from "../dialect";
import { FULLTEXT_CATALOG, LIVE_FULLTEXT_SQL, liveFullText } from "../fulltext/plan";
import type { TLiveFullTextRow } from "../fulltext/plan";
import { boundTable, run } from "./context";
import type { TMssqlSyncContext } from "./context";

/** An object of the table's own and the statements that make it again on the new table. */
export interface TOwnObject {
  /** What messages call it. */
  kind: "trigger" | "CHECK constraint" | "index" | "unique constraint";
  name: string;
  sql: string[];
}

const POLICIES_SQL =
  `SELECT DISTINCT OBJECT_SCHEMA_NAME(p.object_id) AS "schema", OBJECT_NAME(p.object_id) AS "name" ` +
  `FROM sys.security_predicates p WHERE p.target_object_id = OBJECT_ID(?)`;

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

/** An identifier as T-SQL writes it: `[…]`, `"…"` or plain. */
const IDENT = String.raw`(?:\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"|[^\s.;()\[\]"]+)`;
const NAME = String.raw`${IDENT}(?:\s*\.\s*${IDENT})*`;

/**
 * The head of a trigger's text, after blanks and comments: `CREATE TRIGGER
 * <name> ON <table>` (the server keeps `CREATE OR ALTER` as `CREATE   `).
 */
const TRIGGER_HEAD = new RegExp(
  String.raw`^((?:\s|--[^\n]*\n|/\*[\s\S]*?\*/)*CREATE\s+(?:OR\s+ALTER\s+)?TRIGGER\s+)${NAME}(\s+ON\s+)${NAME}`,
  "i",
);

/**
 * The bound table's own objects ({@link TOwnObject}), in the order they are
 * made again: indexes and unique constraints (the foreign keys of other
 * tables may use them), CHECK constraints, triggers.
 *
 * @throws naming what a rebuild can't carry (see the module): before any change
 */
export async function readOwnObjects(ctx: TMssqlSyncContext): Promise<TOwnObject[]> {
  const table = boundTable(ctx);
  const q = table.quoted;
  const exec = ctx.exec();
  const cannot = (what: string, why: string) =>
    new Error(
      `${what} of "${table.name}" is not in the model, and ${why}, so a rebuilt table would not have it. Drop it, sync, and create it again.`,
    );

  const policies = await exec.all<{ schema: string; name: string }>(POLICIES_SQL, [q]);
  if (policies.length > 0) {
    const names = policies.map((p) => `"${p.schema}.${p.name}"`).join(", ");
    throw new Error(
      `"${table.name}" is under the security policy ${names} (row-level security), which a new table would not be. Change the columns by hand, or take the table out of the policy, sync, and add it back.`,
    );
  }
  const fullText = liveFullText(await exec.all<TLiveFullTextRow>(LIVE_FULLTEXT_SQL, [q]));
  if (fullText && fullText.catalog !== FULLTEXT_CATALOG) {
    throw cannot(
      `The full-text index (catalog "${fullText.catalog}")`,
      "SQL Server makes no full-text index inside the rebuild's transaction",
    );
  }

  const own: TOwnObject[] = [];
  const indexes = new Map<string, TIndexRow[]>();
  for (const row of await exec.all<TIndexRow>(INDEXES_SQL, [q])) {
    const rows = indexes.get(row.name);
    if (rows) rows.push(row);
    else indexes.set(row.name, [row]);
  }
  for (const [name, rows] of indexes) {
    const index = rows[0]!;
    // 1: clustered, 2: nonclustered (rowstore)
    if (index.type !== 1 && index.type !== 2) {
      throw cannot(`The ${index.typeDesc} index "${name}"`, "a rebuild can't make one again");
    }
    own.push(indexObject(q, name, rows));
  }

  for (const check of await exec.all<TCheckRow>(CHECKS_SQL, [q])) {
    const name = qi(check.name);
    const sql = [
      `ALTER TABLE ${q} WITH ${check.untrusted ? "NOCHECK" : "CHECK"} ADD CONSTRAINT ${name} ` +
        `CHECK ${check.notForReplication ? "NOT FOR REPLICATION " : ""}${check.definition}`,
    ];
    if (check.disabled) sql.push(`ALTER TABLE ${q} NOCHECK CONSTRAINT ${name}`);
    own.push({ kind: "CHECK constraint", name: check.name, sql });
  }

  for (const trigger of await exec.all<TTriggerRow>(TRIGGERS_SQL, [q])) {
    if (trigger.definition == null) {
      throw cannot(
        `The trigger "${trigger.name}"`,
        "its text can't be read (an encrypted or CLR trigger)",
      );
    }
    own.push({ kind: "trigger", name: trigger.name, sql: triggerSql(table.name, trigger) });
  }
  return own;
}

/** The index (or unique constraint) of `rows` ({@link INDEXES_SQL}'s) as it was: key order, included columns, filter, IGNORE_DUP_KEY, disabled. */
function indexObject(q: string, name: string, rows: readonly TIndexRow[]): TOwnObject {
  const index = rows[0]!;
  const keys = rows
    .filter((r) => r.col !== null && !r.included)
    .map((r) => `${qi(r.col!)}${r.desc ? " DESC" : ""}`)
    .join(", ");
  const included = rows.filter((r) => r.col !== null && r.included).map((r) => qi(r.col!));
  const clustered = index.type === 1 ? "CLUSTERED " : "";
  const options = index.ignoreDupKey ? " WITH (IGNORE_DUP_KEY = ON)" : "";
  const sql = index.constraint
    ? [`ALTER TABLE ${q} ADD CONSTRAINT ${qi(name)} UNIQUE ${clustered}(${keys})${options}`]
    : [
        `CREATE ${index.unique ? "UNIQUE " : ""}${clustered}INDEX ${qi(name)} ON ${q} (${keys})` +
          (included.length > 0 ? ` INCLUDE (${included.join(", ")})` : "") +
          (index.filter ? ` WHERE ${index.filter}` : "") +
          options,
      ];
  if (index.disabled) sql.push(`ALTER INDEX ${qi(name)} ON ${q} DISABLE`);
  return { kind: index.constraint ? "unique constraint" : "index", name, sql };
}

/**
 * The trigger's own text run again (a `CREATE TRIGGER` starts its batch:
 * `sp_executesql`), its head naming the trigger and the table schema-
 * qualified as they are now (`TRIGGER_HEAD`; a text that does not start so
 * runs as written), under the QUOTED_IDENTIFIER / ANSI_NULLS it was
 * created with — set inside an outer `sp_executesql`, whose SET options
 * end with it — then its first / last places, then disabled when it was.
 */
function triggerSql(table: string, trigger: TTriggerRow): string[] {
  const name = `${bracket(trigger.schema)}.${bracket(trigger.name)}`;
  const on = `${bracket(trigger.schema)}.${bracket(table)}`;
  const definition = trigger.definition!.replace(
    TRIGGER_HEAD,
    (_, create: string, onWord: string) => `${create}${name}${onWord}${on}`,
  );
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
        `The ${kind} "${name}" of "${table.name}" is not in the model and does not fit the new table: ${(error as Error).message.replace(/\.$/, "")}. Drop it, then sync again.`,
        { cause: error },
      );
    }
  }
}

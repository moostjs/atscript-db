import { fkColumns } from "@atscript/db";
import type { TDbFieldMeta, TDbForeignKey, TDbIndex } from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { defaultValueToSqlLiteral, foreignKeySql } from "@atscript/db-sql-tools";

import { NOW_MS_SQL, UUID_SQL, mssqlStringLiteral, qi } from "./dialect";
import { derivedColumnSql } from "./sync/derived";
import { mssqlCollateClause } from "./type-mapper";

// ── names ───────────────────────────────────────────────────────────────────

/** The longest SQL Server identifier. */
const MAX_NAME_LENGTH = 128;

/** FNV-1a over UTF-16 units, as an unsigned 32-bit integer. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * `name` when it fits 128 characters, else its first 119 characters, `_`
 * and 8 hex digits of a hash of the whole name (the same name always gives
 * the same result).
 */
export function constraintName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name;
  const suffix = `_${fnv1a(name).toString(16).padStart(8, "0")}`;
  return name.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
}

/** The primary key constraint of `table` (its name without the schema): `PK_<table>`. */
export const pkName = (table: string): string => constraintName(`PK_${table}`);

/** The default constraint of `column`: `DF_<table>_<column>`. */
export const defaultName = (table: string, column: string): string =>
  constraintName(`DF_${table}_${column}`);

/** The foreign key constraint over `columns` (physical): `FK_<table>_<col1>_<col2>…`. */
export const fkName = (table: string, columns: readonly string[]): string =>
  constraintName(`FK_${table}_${columns.join("_")}`);

// ── defaults ────────────────────────────────────────────────────────────────

/** Whether `field` is `@db.default.increment`. */
export function isIncrement(field: TDbFieldMeta): boolean {
  return field.defaultValue?.kind === "fn" && field.defaultValue.fn === "increment";
}

/** Whether the model lets `field`'s column hold NULL: optional, and no primary-key part. */
export function isNullableField(field: TDbFieldMeta): boolean {
  return field.optional && !field.isPrimaryKey;
}

/**
 * The SQL of `field`'s default, or `undefined` when it has none: a value
 * default as a literal (`N'…'`, `1` / `0` for a boolean, a decimal or long
 * verbatim), `now` as epoch milliseconds, `uuid` as a lower-case uuid.
 * `increment` has none (the column is an IDENTITY). Used by the DDL and by
 * the cells a multi-row insert leaves out.
 */
export function columnDefaultSql(field: TDbFieldMeta): string | undefined {
  const def = field.defaultValue;
  if (!def) return undefined;
  if (def.kind === "value") {
    return defaultValueToSqlLiteral(field.designType, def.value, mssqlStringLiteral);
  }
  if (def.fn === "now") return NOW_MS_SQL;
  if (def.fn === "uuid") return UUID_SQL;
  return undefined;
}

// ── CREATE TABLE ────────────────────────────────────────────────────────────

/** What {@link buildCreateTable} needs besides the fields. */
export interface TMssqlCreateTableContext {
  /** The table's name, without its schema (constraint names are built from it). */
  name: string;
  /** The column type of a field (the adapter's `typeMapper`). */
  typeMapper(field: TDbFieldMeta): string;
  /** The physical IDENTITY column and its first value. */
  identity?: { column: string; start: number };
  /** Tables whose foreign keys are left out (members of a foreign-key cycle). */
  deferForeignKeysTo?: ReadonlySet<string>;
  /** The collation a column keeps when its field declares none (a table built again: the old column's). */
  liveCollation?(column: string): string | undefined;
}

/**
 * `IF OBJECT_ID(…) IS NULL CREATE TABLE …` of a table: one column per stored
 * field (`NULL` / `NOT NULL` always explicit, a named `DF_` default, the
 * IDENTITY), a persisted computed column per `@db.column.derived` field
 * (`derivedColumnSql`), a named primary key, and a named foreign key per
 * reference — always `NO ACTION`: Atscript DB runs cascades and set-null
 * itself.
 *
 * @throws for a foreign key to a unique field that may be empty (see
 *   {@link assertReferenceable})
 */
export function buildCreateTable(
  quotedTable: string,
  fields: readonly TDbFieldMeta[],
  foreignKeys: ReadonlyMap<string, TDbForeignKey>,
  ctx: TMssqlCreateTableContext,
): string {
  const defs: string[] = [];
  const keys: string[] = [];
  for (const field of fields) {
    if (field.ignored) continue;
    if (field.derived) {
      defs.push(derivedColumnSql(field, ctx.typeMapper(field)));
      continue;
    }
    defs.push(columnDefinition(field, ctx));
    if (field.isPrimaryKey) keys.push(field.physicalName);
  }
  if (keys.length > 0) defs.push(primaryKeyDefinition(ctx.name, keys));
  for (const fk of foreignKeys.values()) {
    if (ctx.deferForeignKeysTo?.has(fk.targetTable)) continue;
    assertReferenceable(fk);
    defs.push(foreignKeyDefinition(ctx.name, fk));
  }
  return (
    `IF OBJECT_ID(${mssqlStringLiteral(quotedTable)}, N'U') IS NULL ` +
    `CREATE TABLE ${quotedTable} (${defs.join(", ")})`
  );
}

/**
 * `"col" TYPE[ COLLATE c][ IDENTITY(start, 1)] NULL|NOT NULL[ CONSTRAINT "DF_…" DEFAULT (expr)]`:
 * a stored column in `CREATE TABLE` and `ALTER TABLE … ADD`.
 */
export function columnDefinition(
  field: TDbFieldMeta,
  ctx: Pick<TMssqlCreateTableContext, "name" | "typeMapper" | "identity" | "liveCollation">,
): string {
  const column = field.physicalName;
  const type = ctx.typeMapper(field);
  let def = `${qi(column)} ${type}${mssqlCollateClause(field, type, ctx.liveCollation?.(column))}`;
  const identity = ctx.identity?.column === column;
  if (identity) def += ` IDENTITY(${ctx.identity!.start}, 1)`;
  def += isNullableField(field) && !identity ? " NULL" : " NOT NULL";
  const value = identity ? undefined : columnDefaultSql(field);
  if (value !== undefined) {
    def += ` CONSTRAINT ${qi(defaultName(ctx.name, column))} DEFAULT (${value})`;
  }
  return def;
}

/**
 * `CONSTRAINT "PK_<table>" PRIMARY KEY ("a", …)`.
 * @param table - the table's name without its schema
 */
export function primaryKeyDefinition(table: string, columns: readonly string[]): string {
  return `CONSTRAINT ${qi(pkName(table))} PRIMARY KEY (${columns.map((c) => qi(c)).join(", ")})`;
}

/**
 * `CONSTRAINT "FK_<table>_<cols>" FOREIGN KEY (…) REFERENCES … (…) ON DELETE NO ACTION ON UPDATE NO ACTION`.
 * @param table - the table's name without its schema
 */
export function foreignKeyDefinition(table: string, fk: TDbForeignKey): string {
  const name = fkName(table, fkColumns(fk).fields);
  const noAction: TDbForeignKey = { ...fk, onDelete: "noAction", onUpdate: "noAction" };
  return `CONSTRAINT ${qi(name)} ${foreignKeySql(qi, noAction)}`;
}

/**
 * Why `fk` cannot be built, if so: it references a unique field that may be
 * empty (rule 8) — its unique index is filtered (many rows may leave it
 * empty), and SQL Server cannot reference a filtered index. A primary key is
 * never filtered.
 */
export function unreferenceable(fk: TDbForeignKey): string | undefined {
  const target = fk.targetTypeRef?.();
  const field = target && fk.targetFields.find((f) => mayBeEmpty(target, f));
  return field === undefined
    ? undefined
    : `SQL Server cannot reference "${fk.targetTable}.${field}": a unique field that may be empty has a filtered index, which a foreign key cannot use`;
}

/** Throws {@link unreferenceable}'s reason. */
export function assertReferenceable(fk: TDbForeignKey): void {
  const reason = unreferenceable(fk);
  if (reason) throw new Error(reason);
}

/** Whether the field at the dotted `path` of `type` is optional and no `@meta.id`. */
function mayBeEmpty(type: TAtscriptAnnotatedType, path: string): boolean {
  let node = type;
  let optional = false;
  for (const segment of path.split(".")) {
    const next = (node.type as { props?: Map<string, TAtscriptAnnotatedType> }).props?.get(segment);
    if (!next) return false;
    node = next;
    optional ||= node.optional === true;
  }
  return optional && !node.metadata?.has("meta.id");
}

/**
 * `IF SCHEMA_ID(N's') IS NULL EXEC(N'CREATE SCHEMA "s"')`: CREATE SCHEMA must
 * be alone in its batch.
 */
export function createSchemaSql(schema: string): string {
  return `IF SCHEMA_ID(${mssqlStringLiteral(schema)}) IS NULL EXEC(${mssqlStringLiteral(`CREATE SCHEMA ${qi(schema)}`)})`;
}

/** `1` when `OBJECT_ID(<param>, N'U')` names a table, else `0` (column `e`). */
export const TABLE_EXISTS_SQL = `SELECT CASE WHEN OBJECT_ID(?, N'U') IS NULL THEN 0 ELSE 1 END AS "e"`;

// ── indexes ─────────────────────────────────────────────────────────────────

/**
 * `i.name` (of `sys.indexes i`) is a managed index's: it begins with
 * `atscript__` in this case — a hand-made `ATSCRIPT__x` is not, whatever the
 * database's collation.
 */
export const MANAGED_INDEX = `i.name LIKE N'atscript\\_\\_%' COLLATE Latin1_General_100_BIN2 ESCAPE '\\'`;

/**
 * The managed (`atscript__…`) indexes of the table named by the param: one
 * row per key column in key order (`name`, `col`, `desc` — a descending
 * key, `filter` — the filter of a filtered index, as the server prints it).
 */
export const LIST_INDEXES_SQL =
  `SELECT i.name AS "name", c.name AS "col", ic.is_descending_key AS "desc", i.filter_definition AS "filter" ` +
  `FROM sys.indexes i ` +
  `JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0 ` +
  `JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
  `WHERE i.object_id = OBJECT_ID(?) AND i.is_primary_key = 0 AND ${MANAGED_INDEX} ` +
  `ORDER BY i.name, ic.key_ordinal`;

/** A key part as the index diff compares it: the column, `"c DESC"` for a descending one. */
export const indexPart = (column: string, desc: boolean): string =>
  desc ? `${column} DESC` : column;

/** {@link LIST_INDEXES_SQL}'s rows as indexes: name, key parts ({@link indexPart}), filter (`""` for none). */
export function groupIndexRows(
  rows: ReadonlyArray<{
    name: string;
    col: string;
    desc?: boolean | number;
    filter: string | null;
  }>,
): Array<{ name: string; columns: string[]; definition: string }> {
  const byName = new Map<string, { name: string; columns: string[]; definition: string }>();
  for (const row of rows) {
    let index = byName.get(row.name);
    if (!index) byName.set(row.name, (index = { name: row.name, columns: [], definition: "" }));
    index.columns.push(indexPart(row.col, Boolean(row.desc)));
    index.definition = row.filter ?? "";
  }
  return [...byName.values()];
}

/**
 * The members of a unique index its filter names: those that may be empty,
 * except the `unfiltered` ones (derived columns: a filtered index cannot
 * name a computed column). A plain index has no filter.
 */
function filteredMembers(index: TDbIndex, unfiltered: ReadonlySet<string>): string[] {
  if (index.type !== "unique") return [];
  return index.fields.filter((f) => f.optional && !unfiltered.has(f.name)).map((f) => f.name);
}

/**
 * `CREATE [UNIQUE ]INDEX "name" ON t ("a"[ DESC], …)[ WHERE "a" IS NOT NULL AND …]`.
 * A unique index leaves out the rows where a member that may be empty is
 * NULL, so many rows may leave it empty. `unfiltered`: the physical columns
 * never filtered on (derived columns: a filtered index cannot name one).
 */
export function createIndexSql(
  quotedTable: string,
  index: TDbIndex,
  name: string,
  unfiltered: ReadonlySet<string>,
): string {
  const cols = index.fields
    .map((f) => `${qi(f.name)}${f.sort === "desc" ? " DESC" : ""}`)
    .join(", ");
  const members = filteredMembers(index, unfiltered);
  const where =
    members.length > 0 ? ` WHERE ${members.map((m) => `${qi(m)} IS NOT NULL`).join(" AND ")}` : "";
  const unique = index.type === "unique" ? "UNIQUE " : "";
  return `CREATE ${unique}INDEX ${qi(name)} ON ${quotedTable} (${cols})${where}`;
}

/**
 * The filter of the index {@link createIndexSql} creates, as SQL Server
 * prints it back (`([a] IS NOT NULL AND [b] IS NOT NULL)`), `""` for none:
 * a member that becomes required or optional rebuilds the index.
 */
export function indexFilterDefinition(index: TDbIndex, unfiltered: ReadonlySet<string>): string {
  const members = filteredMembers(index, unfiltered);
  if (members.length === 0) return "";
  return `(${members.map((m) => `[${m.replace(/]/g, "]]")}] IS NOT NULL`).join(" AND ")})`;
}

/** `DROP INDEX "name" ON t`. */
export function dropIndexSql(quotedTable: string, name: string): string {
  return `DROP INDEX ${qi(name)} ON ${quotedTable}`;
}

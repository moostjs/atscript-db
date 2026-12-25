/**
 * Every `sys.*` read of schema sync. Each takes the table as its quoted name
 * (`"s"."t"`, or `"t"` in the login's default schema), which `OBJECT_ID`
 * resolves; a missing table reads as empty. Sync is no hot path: nothing is
 * cached, every step reads fresh.
 */
import type { TDbObjectKind } from "@atscript/db";

import { MANAGED_INDEX } from "../ddl";
import type { TMssqlExecutor } from "../types";
import { liveTypeText } from "./live-type";
import type { TLiveTypeRow } from "./live-type";

/** The `IN (…)` of `list`: its `?, ?, …` and params (one that matches no column for an empty list: `IN ()` is no valid SQL). */
function inList(list: readonly string[]): { marks: string; params: string[] } {
  const params = list.length > 0 ? [...list] : [""];
  return { marks: params.map(() => "?").join(", "), params };
}

// ── columns ─────────────────────────────────────────────────────────────────

/** A live column. */
export interface TLiveColumn {
  name: string;
  /** The type text ({@link liveTypeText}). */
  type: string;
  nullable: boolean;
  identity: boolean;
  computed: boolean;
  /** The column's collation (text columns only). */
  collation?: string;
  /** A member of the primary key. */
  pk: boolean;
  /** The default constraint's name and definition, if any. */
  dfName?: string;
  dfDef?: string;
}

const COLUMNS_SQL =
  `SELECT c.name AS "name", t.name AS "type", TYPE_NAME(c.system_type_id) AS "baseType", ` +
  `t.is_user_defined AS "udt", t.is_assembly_type AS "clr", c.max_length AS "maxLength", ` +
  `c.precision AS "precision", c.scale AS "scale", c.is_nullable AS "nullable", ` +
  `c.is_identity AS "identity", c.is_computed AS "computed", c.collation_name AS "collation", ` +
  `dc.name AS "dfName", dc.definition AS "dfDef", ` +
  `CASE WHEN pk.column_id IS NULL THEN 0 ELSE 1 END AS "pk" ` +
  `FROM sys.columns c ` +
  `JOIN sys.types t ON t.user_type_id = c.user_type_id ` +
  `LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id ` +
  `LEFT JOIN (SELECT ic.object_id, ic.column_id FROM sys.indexes i ` +
  `JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id ` +
  `WHERE i.is_primary_key = 1) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id ` +
  `WHERE c.object_id = OBJECT_ID(?) ORDER BY c.column_id`;

type TColumnRow = TLiveTypeRow & {
  name: string;
  nullable: boolean | number;
  identity: boolean | number;
  computed: boolean | number;
  collation: string | null;
  dfName: string | null;
  dfDef: string | null;
  pk: number;
};

/** The columns of the table or view `quoted`, in their order; `[]` when it does not exist. */
export async function readColumns(exec: TMssqlExecutor, quoted: string): Promise<TLiveColumn[]> {
  const rows = await exec.all<TColumnRow>(COLUMNS_SQL, [quoted]);
  return rows.map((r) => ({
    name: r.name,
    type: liveTypeText(r),
    nullable: Boolean(r.nullable),
    identity: Boolean(r.identity),
    computed: Boolean(r.computed),
    collation: r.collation ?? undefined,
    pk: r.pk === 1,
    dfName: r.dfName ?? undefined,
    dfDef: r.dfDef ?? undefined,
  }));
}

/** {@link readColumns} by name. */
export async function readColumnsByName(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<Map<string, TLiveColumn>> {
  return new Map((await readColumns(exec, quoted)).map((c) => [c.name, c]));
}

// ── keys ────────────────────────────────────────────────────────────────────

/** The table's own foreign keys: constraint name → local columns in key order. */
export async function readForeignKeys(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<Map<string, string[]>> {
  const rows = await exec.all<{ name: string; col: string }>(
    `SELECT fk.name AS "name", pc.name AS "col" FROM sys.foreign_keys fk ` +
      `JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id ` +
      `JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id ` +
      `WHERE fk.parent_object_id = OBJECT_ID(?) ORDER BY fk.name, fkc.constraint_column_id`,
    [quoted],
  );
  const byName = new Map<string, string[]>();
  for (const { name, col } of rows) {
    const cols = byName.get(name);
    if (cols) cols.push(col);
    else byName.set(name, [col]);
  }
  return byName;
}

/** A live foreign key with its two tables. */
export interface TLiveForeignKey {
  name: string;
  /** `object_id` of the referencing table. */
  parentId: number;
  /** `object_id` of the referenced table. */
  refId: number;
  /** The referencing table. */
  schema: string;
  table: string;
  columns: string[];
  /** The referenced table. */
  refSchema: string;
  refTable: string;
  refColumns: string[];
  /** `NO_ACTION`, `CASCADE`, `SET_NULL`, `SET_DEFAULT` (`sys.foreign_keys`' desc). */
  onDelete: string;
  onUpdate: string;
  /** `NOCHECK CONSTRAINT`: not enforced. */
  disabled: boolean;
  /** Added or enabled `WITH NOCHECK`: the rows were not checked (a disabled one is too). */
  untrusted: boolean;
}

const FK_SELECT =
  `SELECT fk.name AS "name", fk.parent_object_id AS "parentId", fk.referenced_object_id AS "refId", ` +
  `OBJECT_SCHEMA_NAME(fk.parent_object_id) AS "schema", ` +
  `OBJECT_NAME(fk.parent_object_id) AS "table", pc.name AS "col", ` +
  `OBJECT_SCHEMA_NAME(fk.referenced_object_id) AS "refSchema", ` +
  `OBJECT_NAME(fk.referenced_object_id) AS "refTable", rc.name AS "refCol", ` +
  `fk.delete_referential_action_desc AS "onDelete", fk.update_referential_action_desc AS "onUpdate", ` +
  `fk.is_disabled AS "disabled", fk.is_not_trusted AS "untrusted" ` +
  `FROM sys.foreign_keys fk ` +
  `JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id ` +
  `JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id ` +
  `JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id `;

const FK_ORDER =
  ` ORDER BY OBJECT_SCHEMA_NAME(fk.parent_object_id), OBJECT_NAME(fk.parent_object_id), fk.name, ` +
  `fkc.constraint_column_id`;

type TFkRow = Omit<TLiveForeignKey, "columns" | "refColumns"> & { col: string; refCol: string };

/** {@link FK_SELECT}'s rows (one per column pair, in key order) grouped per constraint. */
function groupForeignKeys(rows: readonly TFkRow[]): TLiveForeignKey[] {
  const byKey = new Map<string, TLiveForeignKey>();
  for (const { col, refCol, ...fk } of rows) {
    const key = `${fk.schema}.${fk.table}.${fk.name}`;
    let entry = byKey.get(key);
    if (!entry) byKey.set(key, (entry = { ...fk, columns: [], refColumns: [] }));
    entry.columns.push(col);
    entry.refColumns.push(refCol);
  }
  return [...byKey.values()];
}

/** The foreign keys of any table, itself included, that reference `quoted`. */
export async function readReferencingForeignKeys(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<TLiveForeignKey[]> {
  const rows = await exec.all<TFkRow>(
    `${FK_SELECT}WHERE fk.referenced_object_id = OBJECT_ID(?)${FK_ORDER}`,
    [quoted],
  );
  return groupForeignKeys(rows);
}

/**
 * The foreign keys (of any table, itself included) that use the index
 * `index` of `quoted`: SQL Server ties each to one unique index (or the
 * primary key) of the referenced table, its `key_index_id`.
 */
export async function readForeignKeysUsing(
  exec: TMssqlExecutor,
  quoted: string,
  index: string,
): Promise<TLiveForeignKey[]> {
  const rows = await exec.all<TFkRow>(
    `${FK_SELECT}WHERE fk.referenced_object_id = OBJECT_ID(?) ` +
      `AND fk.key_index_id = INDEXPROPERTY(fk.referenced_object_id, ?, 'IndexID')${FK_ORDER}`,
    [quoted, index],
  );
  return groupForeignKeys(rows);
}

/** The foreign keys whose two tables are both among `quoted` (a cycle being dropped). */
export async function readForeignKeysAmong(
  exec: TMssqlExecutor,
  quoted: readonly string[],
): Promise<TLiveForeignKey[]> {
  const ids = quoted.map(() => "OBJECT_ID(?)").join(", ");
  const rows = await exec.all<TFkRow>(
    `${FK_SELECT}WHERE fk.parent_object_id IN (${ids}) AND fk.referenced_object_id IN (${ids})${FK_ORDER}`,
    [...quoted, ...quoted],
  );
  return groupForeignKeys(rows);
}

/** The primary key: its name and columns in key order; `undefined` without one. */
export async function readPrimaryKey(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<{ name: string; columns: string[] } | undefined> {
  const rows = await exec.all<{ name: string; col: string }>(
    `SELECT kc.name AS "name", c.name AS "col" FROM sys.key_constraints kc ` +
      `JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id ` +
      `JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
      `WHERE kc.parent_object_id = OBJECT_ID(?) AND kc.type = 'PK' ORDER BY ic.key_ordinal`,
    [quoted],
  );
  return rows.length > 0 ? { name: rows[0]!.name, columns: rows.map((r) => r.col) } : undefined;
}

// ── objects ─────────────────────────────────────────────────────────────────

/** `OBJECT_ID(quoted)`, `undefined` when nothing stands under it. */
async function readObjectId(exec: TMssqlExecutor, quoted: string): Promise<number | undefined> {
  const row = await exec.get<{ id: number | null }>(`SELECT OBJECT_ID(?) AS "id"`, [quoted]);
  return row?.id ?? undefined;
}

/** What stands under `quoted`: a table, a view, or nothing (another kind counts as nothing). */
export async function readObjectKind(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<TDbObjectKind | undefined> {
  const row = await exec.get<{ type: string }>(
    `SELECT o.type AS "type" FROM sys.objects o WHERE o.object_id = OBJECT_ID(?)`,
    [quoted],
  );
  switch (row?.type.trim()) {
    case "U": {
      return "table";
    }
    case "V": {
      return "view";
    }
    default: {
      return undefined;
    }
  }
}

/** Names per {@link readExistingObjects} statement: under the server's 2,100 parameters. */
const OBJECTS_PER_READ = 2000;

/** The objects (constraints, tables, …) among `quoted` that exist. */
export async function readExistingObjects(
  exec: TMssqlExecutor,
  quoted: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < quoted.length; i += OBJECTS_PER_READ) {
    const names = quoted.slice(i, i + OBJECTS_PER_READ);
    const rows = await exec.all<{ n: string }>(
      `SELECT v.n AS "n" FROM (VALUES ${names.map(() => "(?)").join(", ")}) v(n) WHERE OBJECT_ID(v.n) IS NOT NULL`,
      names,
    );
    for (const r of rows) found.add(r.n);
  }
  return found;
}

/** The `object_id`s of the objects among `quoted` that exist. */
export async function readObjectIds(
  exec: TMssqlExecutor,
  quoted: readonly string[],
): Promise<Set<number>> {
  const found = new Set<number>();
  for (let i = 0; i < quoted.length; i += OBJECTS_PER_READ) {
    const names = quoted.slice(i, i + OBJECTS_PER_READ);
    const rows = await exec.all<{ id: number }>(
      `SELECT OBJECT_ID(v.n) AS "id" FROM (VALUES ${names.map(() => "(?)").join(", ")}) v(n) WHERE OBJECT_ID(v.n) IS NOT NULL`,
      names,
    );
    for (const r of rows) found.add(r.id);
  }
  return found;
}

// ── indexes ─────────────────────────────────────────────────────────────────

/** The names of the managed (`atscript__…`) indexes with a key or included column among `columns`. */
export async function readManagedIndexesOver(
  exec: TMssqlExecutor,
  quoted: string,
  columns: readonly string[],
): Promise<string[]> {
  const cols = inList(columns);
  const rows = await exec.all<{ name: string }>(
    `SELECT DISTINCT i.name AS "name" FROM sys.indexes i ` +
      `JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id ` +
      `JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
      `WHERE i.object_id = OBJECT_ID(?) AND i.is_primary_key = 0 ` +
      `AND ${MANAGED_INDEX} AND c.name IN (${cols.marks})`,
    [quoted, ...cols.params],
  );
  return rows.map((r) => r.name);
}

/**
 * The names of the managed spatial indexes of `quoted`: SQL Server keeps a
 * table's primary key while a spatial index needs it (3734), so they go
 * before the key.
 */
export async function readManagedSpatialIndexes(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<string[]> {
  const rows = await exec.all<{ name: string }>(
    `SELECT i.name AS "name" FROM sys.indexes i WHERE i.object_id = OBJECT_ID(?) AND i.type = 4 AND ${MANAGED_INDEX}`,
    [quoted],
  );
  return rows.map((r) => r.name);
}

/** The columns that are a key or included column of any index of `quoted`, the primary key included. */
export async function readIndexedColumns(
  exec: TMssqlExecutor,
  quoted: string,
): Promise<Set<string>> {
  const rows = await exec.all<{ col: string }>(
    `SELECT DISTINCT c.name AS "col" FROM sys.index_columns ic ` +
      `JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
      `WHERE ic.object_id = OBJECT_ID(?)`,
    [quoted],
  );
  return new Set(rows.map((r) => r.col));
}

// ── dependants of columns ───────────────────────────────────────────────────

/** What depends on some columns of a table (`readDependants`). */
export interface TColumnDependants {
  /** D1: their default constraints. */
  defaults: Array<{ name: string; col: string; def: string }>;
  /** D2: the indexes (the primary key too) with a key or included column among them, with all their columns. */
  indexes: Array<{ name: string; pk: boolean; columns: string[] }>;
  /** D3: the table's own foreign keys over them (self-references included). */
  ownForeignKeys: TLiveForeignKey[];
  /** D3: the foreign keys of other tables that reference them. */
  inboundForeignKeys: TLiveForeignKey[];
  /** D4: the computed columns reading them. */
  computed: Array<{ col: string; def: string; persisted: boolean }>;
}

/** D1–D4 of `columns` of `quoted` (see {@link TColumnDependants}). */
export async function readDependants(
  exec: TMssqlExecutor,
  quoted: string,
  columns: readonly string[],
): Promise<TColumnDependants> {
  const { marks, params: cols } = inList(columns);
  const defaults = await exec.all<{ name: string; col: string; def: string }>(
    `SELECT dc.name AS "name", c.name AS "col", dc.definition AS "def" ` +
      `FROM sys.default_constraints dc ` +
      `JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id ` +
      `WHERE dc.parent_object_id = OBJECT_ID(?) AND c.name IN (${marks})`,
    [quoted, ...cols],
  );
  const indexRows = await exec.all<{ name: string; pk: boolean | number; col: string }>(
    `SELECT i.name AS "name", i.is_primary_key AS "pk", c.name AS "col" FROM sys.indexes i ` +
      `JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id ` +
      `JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
      `WHERE i.object_id = OBJECT_ID(?) AND i.index_id IN (SELECT ic2.index_id FROM sys.index_columns ic2 ` +
      `JOIN sys.columns c2 ON c2.object_id = ic2.object_id AND c2.column_id = ic2.column_id ` +
      `WHERE ic2.object_id = OBJECT_ID(?) AND c2.name IN (${marks})) ` +
      `ORDER BY i.name, ic.key_ordinal`,
    [quoted, quoted, ...cols],
  );
  const indexes = new Map<string, { name: string; pk: boolean; columns: string[] }>();
  for (const row of indexRows) {
    let index = indexes.get(row.name);
    if (!index)
      indexes.set(row.name, (index = { name: row.name, pk: Boolean(row.pk), columns: [] }));
    index.columns.push(row.col);
  }
  const fkRows = await exec.all<TFkRow>(
    `${FK_SELECT}WHERE fk.object_id IN (SELECT fkc2.constraint_object_id FROM sys.foreign_key_columns fkc2 ` +
      `JOIN sys.columns p2 ON p2.object_id = fkc2.parent_object_id AND p2.column_id = fkc2.parent_column_id ` +
      `JOIN sys.columns r2 ON r2.object_id = fkc2.referenced_object_id AND r2.column_id = fkc2.referenced_column_id ` +
      `WHERE (fkc2.parent_object_id = OBJECT_ID(?) AND p2.name IN (${marks})) ` +
      `OR (fkc2.referenced_object_id = OBJECT_ID(?) AND r2.name IN (${marks})))${FK_ORDER}`,
    [quoted, ...cols, quoted, ...cols],
  );
  const computed = await exec.all<{ col: string; def: string; persisted: boolean | number }>(
    `SELECT DISTINCT COL_NAME(d.referencing_id, d.referencing_minor_id) AS "col", ` +
      `cc.definition AS "def", cc.is_persisted AS "persisted" ` +
      `FROM sys.sql_expression_dependencies d ` +
      `JOIN sys.computed_columns cc ON cc.object_id = d.referencing_id AND cc.column_id = d.referencing_minor_id ` +
      `WHERE d.referencing_id = OBJECT_ID(?) AND d.referenced_id = OBJECT_ID(?) AND d.referencing_minor_id > 0 ` +
      `AND COL_NAME(d.referenced_id, d.referenced_minor_id) IN (${marks})`,
    [quoted, quoted, ...cols],
  );
  const fks = groupForeignKeys(fkRows);
  const self = fks.length > 0 ? await readObjectId(exec, quoted) : undefined;
  return {
    defaults,
    indexes: [...indexes.values()],
    ownForeignKeys: fks.filter((fk) => fk.parentId === self),
    inboundForeignKeys: fks.filter((fk) => fk.parentId !== self),
    computed: computed.map(({ col, def, persisted }) => ({
      col,
      def,
      persisted: Boolean(persisted),
    })),
  };
}

/** The database's default collation (what a text column without COLLATE gets). */
export async function readDatabaseCollation(exec: TMssqlExecutor): Promise<string> {
  const row = await exec.get<{ c: string }>(
    `SELECT CONVERT(NVARCHAR(128), DATABASEPROPERTYEX(DB_NAME(), 'Collation')) AS "c"`,
  );
  return row?.c ?? "";
}

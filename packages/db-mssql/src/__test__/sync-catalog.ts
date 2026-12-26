/**
 * A fake `sys.*` catalog for the schema-sync unit specs: answers the
 * adapter's catalog reads (`sync/catalog.ts`) from a small description of
 * the live tables, through the mock driver's `answer` hook.
 */

/** A live column. `len` is in characters for the N-types, bytes otherwise; -1 for MAX. */
export interface TMockColumn {
  name: string;
  type: string;
  len?: number;
  precision?: number;
  scale?: number;
  nullable?: boolean;
  identity?: boolean;
  computed?: boolean;
  pk?: boolean;
  collation?: string;
  /** The default constraint: name and definition. */
  df?: [name: string, definition: string];
}

/** A live foreign key (tables as quoted names, `"t"` or `"s"."t"`). */
export interface TMockForeignKey {
  name: string;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete?: string;
  /** `NOCHECK CONSTRAINT` (`untrusted` too), or only `WITH NOCHECK`. */
  disabled?: boolean;
  untrusted?: boolean;
}

/** A live index (`pk` for the primary key). */
export interface TMockIndex {
  name: string;
  columns: string[];
  pk?: boolean;
  /** The filter as the server prints it (`([a] IS NOT NULL)`). */
  filter?: string;
}

export interface TMockCatalog {
  /** Columns by quoted table name. */
  columns?: Record<string, TMockColumn[]>;
  indexes?: Record<string, TMockIndex[]>;
  foreignKeys?: TMockForeignKey[];
  /** Computed columns by quoted table name: the column, its definition, the columns it reads. */
  computed?: Record<string, Array<{ col: string; def: string; reads: string[] }>>;
  /** Other existing objects (constraints) by quoted name. */
  objects?: string[];
  /** `sys.objects.type` by quoted name (`U` when it has columns). */
  kinds?: Record<string, string>;
  /** The database's collation (default `SQL_Latin1_General_CP1_CI_AS`). */
  collation?: string;
}

const split = (quoted: string): { schema: string; table: string } => {
  const parts = quoted.match(/"(?:[^"]|"")*"/g)!.map((p) => p.slice(1, -1).replace(/""/g, '"'));
  return parts.length === 2
    ? { schema: parts[0]!, table: parts[1]! }
    : { schema: "dbo", table: parts[0]! };
};

/** A stable fake `object_id` of a quoted table name. */
const idOf = (quoted: string): number => {
  const { schema, table } = split(quoted);
  let h = 7;
  for (const ch of `${schema}.${table}`) h = (h * 31 + ch.charCodeAt(0)) % 1_000_003;
  return h + 1;
};

/** The quoted name in its canonical form (`"dbo"."t"` for `"t"`). */
const canon = (quoted: string): string => {
  const { schema, table } = split(quoted);
  return `"${schema}"."${table}"`;
};

/** A column list in a form that ignores its order. */
const columnSet = (cols: readonly string[]): string => cols.toSorted().join(",");

/** Whether two quoted names name the same table. */
const same = (a: string, b: string): boolean => canon(a) === canon(b);

/** The entry of `record` (by quoted table name) for the table `quoted`. */
const byTable = <T>(record: Record<string, T> | undefined, quoted: string): T | undefined =>
  Object.entries(record ?? {}).find(([k]) => same(k, quoted))?.[1];

function columnRow(c: TMockColumn) {
  const n = c.type.startsWith("n");
  const bytes = c.len === undefined ? 0 : c.len === -1 ? -1 : n ? c.len * 2 : c.len;
  return {
    name: c.name,
    type: c.type,
    baseType: c.type,
    udt: false,
    clr: false,
    maxLength: bytes,
    precision: c.precision ?? (c.type === "float" ? 53 : 0),
    scale: c.scale ?? 0,
    nullable: c.nullable ?? false,
    identity: c.identity ?? false,
    computed: c.computed ?? false,
    collation: c.collation ?? null,
    dfName: c.df?.[0] ?? null,
    dfDef: c.df?.[1] ?? null,
    pk: c.pk ? 1 : 0,
  };
}

function fkRows(fks: readonly TMockForeignKey[]) {
  return fks.flatMap((fk) =>
    fk.columns.map((col, i) => {
      const child = split(fk.table);
      const parent = split(fk.refTable);
      return {
        name: fk.name,
        parentId: idOf(fk.table),
        refId: idOf(fk.refTable),
        schema: child.schema,
        table: child.table,
        col,
        refSchema: parent.schema,
        refTable: parent.table,
        refCol: fk.refColumns[i],
        onDelete: fk.onDelete ?? "NO_ACTION",
        onUpdate: "NO_ACTION",
        disabled: fk.disabled ?? false,
        untrusted: fk.untrusted ?? fk.disabled ?? false,
      };
    }),
  );
}

/** The mock driver's `answer` for `catalog` (mutable: specs may change it between steps). */
export function catalogAnswer(catalog: TMockCatalog) {
  const columnsOf = (q: string) => byTable(catalog.columns, q);
  const indexesOf = (q: string) => byTable(catalog.indexes, q) ?? [];
  const computedOf = (q: string) => byTable(catalog.computed, q) ?? [];
  const exists = (q: string) =>
    columnsOf(q) !== undefined ||
    (catalog.objects ?? []).some((o) => same(o, q)) ||
    byTable(catalog.kinds, q) !== undefined;

  return (sql: string, params: unknown[] = []): unknown[] | undefined => {
    const p = params as string[];
    if (sql.includes("TYPE_NAME(c.system_type_id)")) {
      return (columnsOf(p[0]!) ?? []).map(columnRow);
    }
    if (sql.startsWith(`SELECT fk.name AS "name", pc.name AS "col"`)) {
      return fkRows((catalog.foreignKeys ?? []).filter((fk) => same(fk.table, p[0]!))).map((r) => ({
        name: r.name,
        col: r.col,
      }));
    }
    if (sql.includes("fk.delete_referential_action_desc")) {
      const fks = catalog.foreignKeys ?? [];
      if (sql.includes("fk.key_index_id")) {
        // [quoted, index]: the foreign keys referencing exactly the index's columns
        const index = indexesOf(p[0]!).find((i) => i.name === p[1]);
        return fkRows(
          fks.filter(
            (fk) =>
              index &&
              same(fk.refTable, p[0]!) &&
              columnSet(fk.refColumns) === columnSet(index.columns),
          ),
        );
      }
      if (sql.includes("WHERE fk.referenced_object_id = OBJECT_ID(?)")) {
        return fkRows(fks.filter((fk) => same(fk.refTable, p[0]!)));
      }
      if (sql.includes("fk.parent_object_id IN")) {
        const set = p.slice(0, p.length / 2);
        const among = (q: string) => set.some((s) => same(s, q));
        return fkRows(fks.filter((fk) => among(fk.table) && among(fk.refTable)));
      }
      // D3: [quoted, ...cols, quoted, ...cols]
      const n = (p.length - 2) / 2;
      const table = p[0]!;
      const cols = new Set(p.slice(1, 1 + n));
      return fkRows(
        fks.filter(
          (fk) =>
            (same(fk.table, table) && fk.columns.some((c) => cols.has(c))) ||
            (same(fk.refTable, table) && fk.refColumns.some((c) => cols.has(c))),
        ),
      );
    }
    if (sql.includes("sys.key_constraints")) {
      const pk = indexesOf(p[0]!).find((i) => i.pk);
      return pk ? pk.columns.map((col) => ({ name: pk.name, col })) : [];
    }
    if (sql.startsWith(`SELECT OBJECT_ID(v.n) AS "id"`)) {
      return p.filter((q) => exists(q)).map((q) => ({ id: idOf(q) }));
    }
    if (sql.startsWith(`SELECT OBJECT_ID(?) AS "id"`)) {
      return [{ id: exists(p[0]!) ? idOf(p[0]!) : null }];
    }
    if (sql.startsWith(`SELECT o.type AS "type"`)) {
      const kind = byTable(catalog.kinds, p[0]!) ?? (columnsOf(p[0]!) ? "U " : undefined);
      return kind ? [{ type: kind }] : [];
    }
    if (sql.includes(`WHERE OBJECT_ID(v.n) IS NOT NULL`)) {
      return p.filter((q) => exists(q)).map((n) => ({ n }));
    }
    if (sql.includes(`i.filter_definition AS "filter"`)) {
      return indexesOf(p[0]!)
        .filter((i) => !i.pk && i.name.startsWith("atscript__"))
        .flatMap((i) =>
          i.columns.map((col) => ({ name: i.name, col, desc: false, filter: i.filter ?? null })),
        );
    }
    if (sql.startsWith(`SELECT DISTINCT i.name AS "name"`)) {
      const cols = new Set(p.slice(1));
      return indexesOf(p[0]!)
        .filter(
          (i) => !i.pk && i.name.startsWith("atscript__") && i.columns.some((c) => cols.has(c)),
        )
        .map((i) => ({ name: i.name }));
    }
    if (sql.startsWith(`SELECT DISTINCT c.name AS "col"`)) {
      return [...new Set(indexesOf(p[0]!).flatMap((i) => i.columns))].map((col) => ({ col }));
    }
    if (sql.includes(`dc.definition AS "def"`)) {
      const cols = new Set(p.slice(1));
      return (columnsOf(p[0]!) ?? [])
        .filter((c) => c.df && cols.has(c.name))
        .map((c) => ({ name: c.df![0], col: c.name, def: c.df![1] }));
    }
    if (sql.includes(`i.is_primary_key AS "pk"`)) {
      const cols = new Set(p.slice(2));
      return indexesOf(p[0]!)
        .filter((i) => i.columns.some((c) => cols.has(c)))
        .flatMap((i) => i.columns.map((col) => ({ name: i.name, pk: i.pk ? 1 : 0, col })));
    }
    if (sql.includes("sys.sql_expression_dependencies")) {
      const cols = new Set(p.slice(2));
      return computedOf(p[0]!)
        .filter((c) => c.reads.some((r) => cols.has(r)))
        .map((c) => ({ col: c.col, def: c.def, persisted: 1 }));
    }
    if (sql.includes("DATABASEPROPERTYEX")) {
      return [{ c: catalog.collation ?? "SQL_Latin1_General_CP1_CI_AS" }];
    }
    return undefined;
  };
}

/** The DDL statements (`exec`) a mock driver received. */
export const ddlOf = (calls: ReadonlyArray<{ method: string; sql: string }>): string[] =>
  calls.filter((c) => c.method === "exec").map((c) => c.sql);

import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import type { TDbIndex } from "@atscript/db";

import {
  constraintName,
  createIndexSql,
  createSchemaSql,
  dropIndexSql,
  groupIndexRows,
  indexFilterDefinition,
} from "../ddl";
import { MssqlAdapter } from "../mssql-adapter";
import { ddlOf } from "./sync-catalog";
import { bindTable, createMockDriver, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/crud.as");
});

describe("names", () => {
  it("keeps a name up to 128 characters", () => {
    expect(constraintName("PK_items")).toBe("PK_items");
    expect(constraintName("x".repeat(128))).toBe("x".repeat(128));
  });

  it("cuts a longer name to 119 characters and a hash of the whole", () => {
    const a = constraintName(`FK_${"t".repeat(140)}_a`);
    const b = constraintName(`FK_${"t".repeat(140)}_b`);
    expect(a).toHaveLength(128);
    expect(a).toMatch(/^FK_t+_[0-9a-f]{8}$/);
    expect(a.slice(0, 119)).toBe(b.slice(0, 119));
    expect(a).not.toBe(b);
    expect(constraintName(`FK_${"t".repeat(140)}_a`)).toBe(a);
  });
});

describe("CREATE TABLE", () => {
  it("renders explicit NULL / NOT NULL, the IDENTITY, named defaults, the primary and foreign keys", async () => {
    const { driver, table } = bindTable(fx.MsItem);
    await table.ensureTable();
    const sql = driver.calls.map((c) => c.sql);
    expect(sql).toEqual([
      `IF OBJECT_ID(N'"ms_items"', N'U') IS NULL CREATE TABLE "ms_items" (` +
        `"id" BIGINT IDENTITY(1, 1) NOT NULL, ` +
        `"sku" NVARCHAR(255) NOT NULL, ` +
        `"title" NVARCHAR(MAX) NULL, ` +
        `"price" DECIMAL(10,2) NULL, ` +
        `"active" BIT NOT NULL CONSTRAINT "DF_ms_items_active" DEFAULT (1), ` +
        `"createdAt" BIGINT NULL CONSTRAINT "DF_ms_items_createdAt" DEFAULT (DATEDIFF_BIG(MILLISECOND, '19700101', SYSUTCDATETIME())), ` +
        `"code" NVARCHAR(255) COLLATE Latin1_General_100_BIN2 NULL, ` +
        `"rank" INT NULL, ` +
        `"categoryId" INT NULL, ` +
        `CONSTRAINT "PK_ms_items" PRIMARY KEY ("id"), ` +
        `CONSTRAINT "FK_ms_items_categoryId" FOREIGN KEY ("categoryId") REFERENCES "ms_categories" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION)`,
    ]);
  });

  it("creates the schema first, alone in its batch, and qualifies the table", async () => {
    const { driver, table } = bindTable(fx.MsOrder);
    await table.ensureTable();
    expect(driver.calls[0]!.sql).toBe(
      `IF SCHEMA_ID(N'ms_shop') IS NULL EXEC(N'CREATE SCHEMA "ms_shop"')`,
    );
    expect(driver.calls[1]!.sql).toContain(
      `IF OBJECT_ID(N'"ms_shop"."ms_orders"', N'U') IS NULL CREATE TABLE "ms_shop"."ms_orders" ("id" BIGINT IDENTITY(1, 1) NOT NULL`,
    );
    expect(driver.calls[1]!.sql).toContain(`REFERENCES "ms_categories" ("id")`);
    expect(createSchemaSql("o'k")).toBe(
      `IF SCHEMA_ID(N'o''k') IS NULL EXEC(N'CREATE SCHEMA "o''k"')`,
    );
  });

  it("starts the identity at @db.default.increment's value, in a composite key too", async () => {
    const { driver, table } = bindTable(fx.MsSeq);
    await table.ensureTable();
    expect(driver.calls[0]!.sql).toContain(`"seq" BIGINT IDENTITY(100, 1) NOT NULL`);
    expect(driver.calls[0]!.sql).toContain(`CONSTRAINT "PK_ms_seq" PRIMARY KEY ("tenant", "seq")`);
  });

  it("renders a value default as a Unicode literal, a sized text, and no identity", async () => {
    const { driver, table } = bindTable(fx.MsCode);
    await table.ensureTable();
    expect(driver.calls[0]!.sql).toBe(
      `IF OBJECT_ID(N'"ms_codes"', N'U') IS NULL CREATE TABLE "ms_codes" (` +
        `"code" NVARCHAR(255) NOT NULL, "label" NVARCHAR(40) NOT NULL, ` +
        `"note" NVARCHAR(255) NULL CONSTRAINT "DF_ms_codes_note" DEFAULT (N'n/a'), ` +
        `CONSTRAINT "PK_ms_codes" PRIMARY KEY ("code"))`,
    );
  });

  it("leaves out a foreign key to a member of a cycle", async () => {
    const { driver, table } = bindTable(fx.MsItem);
    await table.getAdapter().ensureTable({ deferForeignKeysTo: new Set(["ms_categories"]) });
    expect(driver.calls[0]!.sql).not.toContain("FOREIGN KEY");
  });

  it("renders a self-reference NO ACTION (the core sets NULL)", async () => {
    const { driver, table } = bindTable(fx.MsNode);
    await table.ensureTable();
    expect(driver.calls[0]!.sql).toContain(
      `CONSTRAINT "FK_ms_nodes_parentId" FOREIGN KEY ("parentId") REFERENCES "ms_nodes" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  });

  // WHY: the inline foreign key came before index sync created the unique index it needs:
  // CREATE TABLE failed with 1776 on every run. Schema sync defers a table's keys to itself.
  it("leaves out a self-reference to a unique field when deferred: foreign-key sync adds it after index sync", async () => {
    const { driver, adapter } = bindTable(fx.MsSlugNode);
    await adapter.ensureTable({ deferForeignKeysTo: new Set(["ms_slug_nodes"]) });
    expect(driver.calls[0]!.sql).not.toContain("FOREIGN KEY");
    driver.calls.length = 0;
    await adapter.syncForeignKeys();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "ms_slug_nodes" ADD CONSTRAINT "FK_ms_slug_nodes_parentSlug" FOREIGN KEY ("parentSlug") REFERENCES "ms_slug_nodes" ("slug") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });

  it("refuses an increment that is not the primary key's", async () => {
    const { driver, table } = bindTable(fx.MsBadIncrement);
    await expect(table.ensureTable()).rejects.toThrow(
      /ms_bad_increment\.n.*only the primary key's @db\.default\.increment/,
    );
    expect(driver.calls).toEqual([]);
  });

  // WHY: rule 22 replaced rule 8's refusal — a foreign key may point at a unique field that may
  // be empty; that field's unique index is plain (one empty value), which SQL Server can reference.
  it("renders a foreign key to a unique field that may be empty", async () => {
    const { driver, table } = bindTable(fx.MsRefSource);
    await table.ensureTable();
    expect(driver.calls.at(-1)!.sql).toContain(
      `CONSTRAINT "FK_ms_ref_sources_targetCode" FOREIGN KEY ("targetCode") REFERENCES "ms_ref_targets" ("code") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  });

  // WHY: a run threw at the CREATE TABLE; plan() said nothing.
  it("reports an increment that is not the primary key's as a refusal of the sync", async () => {
    expect(await bindTable(fx.MsBadIncrement).adapter.syncRefusals({ safe: false })).toEqual([
      expect.stringMatching(/ms_bad_increment\.n.*only the primary key's @db\.default\.increment/),
    ]);
    expect(await bindTable(fx.MsRefSource).adapter.syncRefusals({ safe: false })).toEqual([]);
    expect(await bindTable(fx.MsOrder).adapter.syncRefusals({ safe: false })).toEqual([]);
  });

  it("tableExists asks OBJECT_ID with the quoted name", async () => {
    const { driver, adapter } = bindTable(fx.MsOrder);
    expect(await adapter.tableExists()).toBe(false);
    expect(driver.calls[0]).toMatchObject({
      sql: `SELECT CASE WHEN OBJECT_ID(?, N'U') IS NULL THEN 0 ELSE 1 END AS "e"`,
      params: [`"ms_shop"."ms_orders"`],
    });
  });
});

const unique = (fields: Array<[string, boolean]>): TDbIndex => ({
  key: "atscript__unique__u",
  name: "u",
  type: "unique",
  fields: fields.map(([name, optional]) => ({ name, sort: "asc", optional })),
});

/** A live column row (`sys.columns` + `sys.types`) of the given type. */
const col = (name: string, type: string, maxLength = 0) => ({
  name,
  type,
  baseType: type,
  udt: false,
  clr: false,
  maxLength,
  precision: 0,
  scale: 0,
  nullable: true,
  identity: false,
  computed: false,
  pk: 0,
});

describe("indexes", () => {
  it("filters a unique index on its members that may be empty, not on a derived one", () => {
    const index = unique([
      ["a", true],
      ["b", false],
      ["c", true],
      ["d", true],
    ]);
    expect(createIndexSql(`"t"`, index, "atscript__unique__u", new Set(["d"]))).toBe(
      `CREATE UNIQUE INDEX "atscript__unique__u" ON "t" ("a", "b", "c", "d") WHERE "a" IS NOT NULL AND "c" IS NOT NULL`,
    );
    expect(indexFilterDefinition(index, new Set(["d"]))).toBe(
      "([a] IS NOT NULL AND [c] IS NOT NULL)",
    );
    expect(indexFilterDefinition(unique([["x]y", true]]), new Set())).toBe("([x]]y] IS NOT NULL)");
  });

  it("renders a plain index or an all-required unique one without a filter", () => {
    const plain: TDbIndex = {
      key: "atscript__plain__p",
      name: "p",
      type: "plain",
      fields: [{ name: "a", sort: "desc", optional: true }],
    };
    expect(createIndexSql(`"s"."t"`, plain, "atscript__plain__p", new Set())).toBe(
      `CREATE INDEX "atscript__plain__p" ON "s"."t" ("a" DESC)`,
    );
    expect(indexFilterDefinition(plain, new Set())).toBe("");
    expect(indexFilterDefinition(unique([["a", false]]), new Set())).toBe("");
    expect(dropIndexSql(`"s"."t"`, "atscript__plain__p")).toBe(
      `DROP INDEX "atscript__plain__p" ON "s"."t"`,
    );
  });

  it("groups the listed key columns per index", () => {
    expect(
      groupIndexRows([
        { name: "atscript__unique__u", col: "a", filter: "([a] IS NOT NULL)" },
        { name: "atscript__unique__u", col: "b", filter: "([a] IS NOT NULL)" },
        { name: "atscript__plain__p", col: "c", filter: null },
      ]),
    ).toEqual([
      { name: "atscript__unique__u", columns: ["a", "b"], definition: "([a] IS NOT NULL)" },
      { name: "atscript__plain__p", columns: ["c"], definition: "" },
    ]);
  });

  it("syncs the model's indexes: creates the missing, rebuilds a changed filter, drops the stale", async () => {
    const driver = createMockDriver({
      all: [
        [
          // the live columns (the key-length steps read them): already keyed
          "sys.default_constraints",
          [col("sku", "nvarchar", 510), col("code", "nvarchar", 510), col("rank", "int")],
        ],
        [
          "sys.indexes",
          [
            // sku became required: its filter must go
            { name: "atscript__unique__ms_items_sku", col: "sku", filter: "([sku] IS NOT NULL)" },
            { name: "atscript__plain__gone", col: "title", filter: null },
          ],
        ],
      ],
    });
    const space = new DbSpace(() => new MssqlAdapter(driver));
    const table = space.getTable(fx.MsItem);
    await table.syncIndexes();
    const list = driver.calls[0]!;
    expect(list.sql).toContain(`WHERE i.object_id = OBJECT_ID(?) AND i.is_primary_key = 0`);
    expect(list.sql).toContain(
      `LIKE N'atscript\\_\\_%' COLLATE Latin1_General_100_BIN2 ESCAPE '\\'`,
    );
    expect(list.params).toEqual([`"ms_items"`]);
    const ddl = driver.calls.filter((c) => c.method === "exec").map((c) => c.sql);
    expect(ddl).toEqual(
      expect.arrayContaining([
        // replaced in one statement: a replacement the server refuses keeps the old index
        `CREATE UNIQUE INDEX "atscript__unique__ms_items_sku" ON "ms_items" ("sku") WITH (DROP_EXISTING = ON)`,
        `CREATE UNIQUE INDEX "atscript__unique__ms_items_code" ON "ms_items" ("code") WHERE "code" IS NOT NULL`,
        `CREATE INDEX "atscript__plain__ms_items_rank" ON "ms_items" ("rank")`,
        `DROP INDEX "atscript__plain__gone" ON "ms_items"`,
      ]),
    );
    expect(ddl).toHaveLength(4);
  });
});

/**
 * A `sys.foreign_keys` row of `<table>.targetCode` (object id `parentId`)
 * referencing `ms_ref_targets.code`.
 */
const fk = (name: string, table: string, parentId = 2) => ({
  name,
  parentId,
  refId: 1,
  schema: "dbo",
  table,
  col: "targetCode",
  refSchema: "dbo",
  refTable: "ms_ref_targets",
  refCol: "code",
  onDelete: "NO_ACTION",
  onUpdate: "NO_ACTION",
});

/** The object ids of the tables the mock knows (`readObjectIds`); another table, such as `ext` (9), is outside the space. */
const IDS: Record<string, number> = { '"ms_ref_targets"': 1, '"ms_ref_sources"': 2 };

describe("rule 22: the unique index of a field a foreign key points at", () => {
  const CODE_INDEX = "atscript__unique__ms_ref_targets_code";
  const STALE_INDEX = "atscript__unique__ms_ref_targets_old_code";
  const keyed = [col("id", "int"), col("code", "nvarchar", 510)];

  /**
   * `MsRefTarget` over a live index `filter` (none: `undefined`), in a space
   * with `source` (a model of `ms_ref_sources`; none: `undefined`): its index
   * sync's error, DDL and calls. `extra.uses`: the live foreign keys using
   * each index; `extra.stale`: a live index over "code" the model has not.
   */
  async function syncTarget(
    filter: string | null | undefined,
    source: unknown,
    extra?: {
      uses?: Record<string, unknown[]>;
      stale?: boolean;
      execError?: (sql: string) => Error | undefined;
    },
  ) {
    const live = filter === undefined ? [] : [{ name: CODE_INDEX, col: "code", filter }];
    if (extra?.stale) live.push({ name: STALE_INDEX, col: "code", filter: null });
    const driver = createMockDriver({
      execError: extra?.execError,
      answer: (sql, params) => {
        if (sql.includes("fk.key_index_id")) return extra?.uses?.[params![1] as string] ?? [];
        if (sql.startsWith(`SELECT OBJECT_ID(v.n) AS "id"`)) {
          return (params as string[]).filter((q) => IDS[q]).map((q) => ({ id: IDS[q] }));
        }
        return undefined;
      },
      all: [
        ["sys.default_constraints", keyed],
        ["sys.indexes", live],
      ],
    });
    const space = new DbSpace(() => new MssqlAdapter(driver));
    if (source) void space.getTable(source as any);
    const table = space.getTable(fx.MsRefTarget);
    const result = await table.syncIndexes().then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    return {
      driver,
      error: result,
      ddl: driver.calls.filter((c) => c.method === "exec").map((c) => c.sql),
    };
  }

  it("is plain, never filtered, while a foreign key points at the field", async () => {
    expect((await syncTarget(undefined, fx.MsRefSource)).ddl).toEqual([
      `CREATE UNIQUE INDEX "${CODE_INDEX}" ON "ms_ref_targets" ("code")`,
    ]);
    expect((await syncTarget(undefined, undefined)).ddl).toEqual([
      `CREATE UNIQUE INDEX "${CODE_INDEX}" ON "ms_ref_targets" ("code") WHERE "code" IS NOT NULL`,
    ]);
  });

  it("a filtered index becomes plain in one statement when a foreign key starts pointing at it", async () => {
    const { ddl } = await syncTarget("([code] IS NOT NULL)", fx.MsRefSource);
    expect(ddl).toEqual([
      `CREATE UNIQUE INDEX "${CODE_INDEX}" ON "ms_ref_targets" ("code") WITH (DROP_EXISTING = ON)`,
    ]);
  });

  it("becomes filtered again when no foreign key points at it, the live foreign keys of the model's tables that use it dropped first", async () => {
    const { ddl } = await syncTarget(null, fx.MsRefSourceFree, {
      uses: { [CODE_INDEX]: [fk("FK_ms_ref_sources_targetCode", "ms_ref_sources")] },
    });
    expect(ddl).toEqual([
      `ALTER TABLE "dbo"."ms_ref_sources" DROP CONSTRAINT "FK_ms_ref_sources_targetCode"`,
      `CREATE UNIQUE INDEX "${CODE_INDEX}" ON "ms_ref_targets" ("code") WHERE "code" IS NOT NULL WITH (DROP_EXISTING = ON)`,
    ]);
  });

  // WHY: the switch dropped every foreign key using the index, also one of a hand-made table
  // (or of a table safe mode keeps) — lost for good, as no later sync adds it back.
  it("a foreign key of a table outside the model is never dropped: the switch is refused, the index as it was", async () => {
    const outside = await syncTarget(null, fx.MsRefSourceFree, {
      uses: {
        [CODE_INDEX]: [
          fk("FK_ms_ref_sources_targetCode", "ms_ref_sources"),
          fk("FK_ext_code", "ext", 9),
        ],
      },
    });
    expect(outside.error?.message).toContain(
      `Unique index "${CODE_INDEX}" of "ms_ref_targets" can't become filtered, as no foreign key of the model points at it any more (a foreign key can't use a filtered index): foreign key "FK_ext_code" of "dbo.ext" uses it. Schema sync drops only the foreign keys of the model's tables: drop that foreign key (or add its table to the model), then sync again.`,
    );
    expect(outside.ddl).toEqual([]);

    // a table the space does not know (safe mode keeps it, say) is outside too
    const unknown = await syncTarget(null, undefined, {
      uses: { [CODE_INDEX]: [fk("FK_ms_ref_sources_targetCode", "ms_ref_sources")] },
    });
    expect(unknown.error?.message).toContain(
      `foreign key "FK_ms_ref_sources_targetCode" of "dbo.ms_ref_sources" uses it`,
    );
    expect(unknown.ddl).toEqual([]);
  });

  it("an unchanged index is left alone", async () => {
    expect((await syncTarget(null, fx.MsRefSource)).ddl).toEqual([]);
    expect((await syncTarget("([code] IS NOT NULL)", undefined)).ddl).toEqual([]);
  });

  // WHY: a renamed unique index is created under its new name and the old one dropped, but
  // SQL Server refuses to drop an index a foreign key uses (3723): every run failed.
  it("a stale index a foreign key uses loses it first, in the same transaction; another table's is refused", async () => {
    const { driver, ddl, error } = await syncTarget(null, fx.MsRefSource, {
      stale: true,
      uses: { [STALE_INDEX]: [fk("FK_ms_ref_sources_targetCode", "ms_ref_sources")] },
    });
    expect(error).toBeUndefined();
    // (the source's own foreign-key sync adds it back, to the index there now)
    expect(ddl).toEqual([
      `ALTER TABLE "dbo"."ms_ref_sources" DROP CONSTRAINT "FK_ms_ref_sources_targetCode"`,
      `DROP INDEX "${STALE_INDEX}" ON "ms_ref_targets"`,
    ]);
    expect(driver.calls.filter((c) => c.method === "exec").map((c) => c.via)).toEqual(["tx", "tx"]);
    expect(driver.commits()).toBe(1);

    const outside = await syncTarget(null, fx.MsRefSource, {
      stale: true,
      uses: { [STALE_INDEX]: [fk("FK_ext_code", "ext", 9)] },
    });
    expect(outside.error?.message).toContain(
      `Index "${STALE_INDEX}" of "ms_ref_targets" can't be dropped (SQL Server keeps an index a foreign key uses): foreign key "FK_ext_code" of "dbo.ext" uses it.`,
    );
    expect(outside.ddl).toEqual([]);
  });

  // WHY: several rows leaving the field empty make the plain index fail (1505 on a NULL key);
  // the sync must say why, and the old index stays (DROP_EXISTING replaces it only on success).
  it("several empty values: a clear error, no other statement", async () => {
    const refused = Object.assign(
      new Error(
        "The CREATE UNIQUE INDEX statement terminated because a duplicate key was found for the object name 'dbo.ms_ref_targets' and the index name 'atscript__unique__ms_ref_targets_code'. The duplicate key value is (<NULL>).",
      ),
      { number: 1505 },
    );
    const { error, ddl } = await syncTarget("([code] IS NOT NULL)", fx.MsRefSource, {
      execError: (sql) => (sql.includes("DROP_EXISTING") ? refused : undefined),
    });
    expect(error?.message).toContain(
      `Unique index "${CODE_INDEX}" of "ms_ref_targets" allows only one empty value in "code", but several rows leave it empty`,
    );
    expect(ddl).toEqual([
      `CREATE UNIQUE INDEX "${CODE_INDEX}" ON "ms_ref_targets" ("code") WITH (DROP_EXISTING = ON)`,
    ]);
  });

  // WHY: the decision was per field — "a" stayed unfiltered in "ac" too, which a foreign key to
  // ("a", "b") never uses, so "ac" refused two rows leaving "a" empty with the same "c".
  it("decides per index: only the index whose columns a foreign key references is plain", async () => {
    const driver = createMockDriver({
      all: [
        [
          "sys.default_constraints",
          [col("id", "int"), ...["a", "b", "c"].map((c) => col(c, "nvarchar", 510))],
        ],
      ],
    });
    const space = new DbSpace(() => new MssqlAdapter(driver));
    void space.getTable(fx.MsPairChild);
    await space.getTable(fx.MsPairParent).syncIndexes();
    expect(ddlOf(driver.calls)).toEqual([
      `CREATE UNIQUE INDEX "atscript__unique__ms_pair_ab" ON "ms_pair_parents" ("a", "b")`,
      `CREATE UNIQUE INDEX "atscript__unique__ms_pair_ac" ON "ms_pair_parents" ("a", "c") WHERE "a" IS NOT NULL AND "c" IS NOT NULL`,
    ]);
  });
});

describe("type mapping in the adapter", () => {
  it("keys a text field that is an index member or a foreign-key target", () => {
    const { table, adapter } = bindTable(fx.MsRefTarget);
    const code = table.fieldDescriptors.find((f) => f.path === "code")!;
    expect(adapter.typeMapper(code)).toBe("NVARCHAR(255)");
  });

  it("gives a foreign-key column its target's type", () => {
    const { table, adapter } = bindTable(fx.MsOrder);
    const fk = table.fieldDescriptors.find((f) => f.path === "categoryId")!;
    expect(adapter.typeMapper(fk)).toBe("INT");
  });
});

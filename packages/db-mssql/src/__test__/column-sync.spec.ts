import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import { computeColumnDiff } from "@atscript/db/sync";
import type { TColumnDiff } from "@atscript/db";

import { mssqlJsonExtract } from "../dialect";
import { LIVE_FULLTEXT_SQL } from "../fulltext/plan";
import { structuralColumns } from "../sync/columns";
import { bindTable, prepareFixtures } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";
import type { TMockCatalog } from "./sync-catalog";

/** A derived text column over `src` at `path` as the mock server (compatibility level 170) gets it: typed (rule 23), 4,000 wide (rule 24). */
const derivedText = (column: string, src: string, path: string[]) =>
  `"${column}" AS (TRY_CAST(${mssqlJsonExtract(`"${src}"`, path, "string", true)} AS NVARCHAR(4000))) PERSISTED`;

let ss: Record<string, any>;
let dv: Record<string, any>;
let src: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  ss = await import("./fixtures/sync-stages.as");
  dv = await import("./fixtures/derived.as");
  src = await import("./fixtures/derived-source.as");
});

/** `type` bound over the fake `catalog`; the diff of its model against it; the adapter. */
async function setup(type: unknown, catalog: TMockCatalog) {
  const warn = vi.fn();
  const bound = bindTable(type, { answer: catalogAnswer(catalog) }, { warn, log() {}, error() {} });
  const adapter = bound.adapter;
  const live = await adapter.getExistingColumns();
  const diff: TColumnDiff = computeColumnDiff(bound.table.columnDescriptors, live, (f) =>
    adapter.typeMapper(f),
  );
  bound.driver.calls.length = 0;
  return { ...bound, diff, warn };
}

/** `IrItemV2.id` retyped over a live INT key, with `primaryKeyChanged`: the DDL. */
const retype = async (primaryKeyChanged: TColumnDiff["primaryKeyChanged"]) => {
  const { driver, adapter } = await setup(ss.IrItemV2, {
    columns: {
      '"ir_items"': [
        { name: "id", type: "int", pk: true },
        { name: "name", type: "nvarchar", len: -1, nullable: true },
      ],
    },
    indexes: { '"ir_items"': [{ name: "PK_ir_items", columns: ["id"], pk: true }] },
  });
  const field = adapter["_table"].fieldDescriptors.find((f: any) => f.path === "id")!;
  await adapter.syncColumns({
    added: [],
    removed: [],
    renamed: [],
    typeChanged: [{ field, existingType: "INT" }],
    nullableChanged: [],
    defaultChanged: [],
    conflicts: [],
    primaryKeyChanged,
  });
  return ddlOf(driver.calls);
};

/** `ss_parents` and `ss_children` as `SsParentV1` / `SsChildV1` created them. */
const v1Catalog = (): TMockCatalog => ({
  columns: {
    '"ss_parents"': [
      { name: "id", type: "bigint", identity: true, pk: true },
      { name: "code", type: "nvarchar", len: 255 },
      { name: "label", type: "nvarchar", len: 255, df: ["DF_ss_parents_label", "(N'x')"] },
      { name: "score", type: "float", nullable: true },
      { name: "old", type: "nvarchar", len: -1, nullable: true },
      { name: "gone", type: "nvarchar", len: -1, nullable: true },
      { name: "flag", type: "bit", nullable: true },
    ],
    '"ss_children"': [
      { name: "id", type: "bigint", identity: true, pk: true },
      { name: "parentCode", type: "nvarchar", len: 255, nullable: true },
    ],
  },
  indexes: {
    '"ss_parents"': [
      { name: "PK_ss_parents", columns: ["id"], pk: true },
      { name: "atscript__unique__ss_code_uq", columns: ["code"] },
    ],
  },
  foreignKeys: [
    {
      name: "FK_ss_children_parentCode",
      table: '"ss_children"',
      columns: ["parentCode"],
      refTable: '"ss_parents"',
      refColumns: ["code"],
    },
  ],
});

describe("syncColumns", () => {
  it("applies a diff in one transaction, in the designed order", async () => {
    const { driver, adapter, diff, warn } = await setup(ss.SsParentV2, v1Catalog());
    expect(diff.renamed.map((r) => `${r.oldName}→${r.field.physicalName}`)).toEqual(["old→fresh"]);
    expect(diff.added.map((f) => f.physicalName)).toEqual(["added", "note"]);
    expect(diff.typeChanged.map((t) => t.field.physicalName)).toEqual(["code", "score"]);
    expect(diff.nullableChanged.map((t) => t.field.physicalName)).toEqual(["flag"]);
    expect(diff.defaultChanged.map((t) => t.field.physicalName)).toEqual(["label"]);

    const result = await adapter.syncColumns(diff);
    expect(result).toEqual({ added: ["added", "note"], renamed: ["fresh"] });
    expect(driver.begun).toHaveLength(1);
    expect(driver.commits()).toBe(1);
    // first, outside: whether a full-text index covers a changed column (it would be released)
    const [fullText, ...inTx] = driver.calls;
    expect([fullText!.via, fullText!.sql]).toEqual(["pool", LIVE_FULLTEXT_SQL]);
    expect(inTx.every((c) => c.via === "tx")).toBe(true);
    expect(ddlOf(driver.calls)).toEqual([
      // 1. renames
      `EXEC sp_rename N'"ss_parents"."old"', N'fresh', N'COLUMN'`,
      // 2. adds
      // (the empty value stays the default: an older app version still inserts)
      `ALTER TABLE "ss_parents" ADD "added" FLOAT NOT NULL CONSTRAINT "DF_ss_parents_added" DEFAULT (0)`,
      `ALTER TABLE "ss_parents" ADD "note" NVARCHAR(255) NULL CONSTRAINT "DF_ss_parents_note" DEFAULT (N'n') WITH VALUES`,
      // 3. no conversion to refuse; 4. lift: the inbound foreign key, then the unique index over `code`
      `ALTER TABLE "dbo"."ss_children" DROP CONSTRAINT "FK_ss_children_parentCode"`,
      `DROP INDEX "atscript__unique__ss_code_uq" ON "ss_parents"`,
      // 5. type; the float rebuilt through a scratch column, as its round-trip text
      `ALTER TABLE "ss_parents" ALTER COLUMN "code" NVARCHAR(100) NOT NULL`,
      `ALTER TABLE "ss_parents" ADD "score__as_new" NVARCHAR(MAX) NULL`,
      `UPDATE "ss_parents" SET "score__as_new" = CASE WHEN CAST(FORMAT("score", 'R', 'en-US') AS FLOAT) = "score" THEN FORMAT("score", 'R', 'en-US') ELSE FORMAT("score", 'G17', 'en-US') END`,
      `ALTER TABLE "ss_parents" DROP COLUMN "score"`,
      `EXEC sp_rename N'"ss_parents"."score__as_new"', N'score', N'COLUMN'`,
      // 6. backfills, in the new type; 7. nullability
      `UPDATE "ss_parents" SET "flag" = 0 WHERE "flag" IS NULL`,
      `ALTER TABLE "ss_parents" ALTER COLUMN "flag" BIT NOT NULL`,
      // 8. a default-only change: the live constraint dropped by its name
      `ALTER TABLE "ss_parents" DROP CONSTRAINT "DF_ss_parents_label"`,
      `ALTER TABLE "ss_parents" ADD CONSTRAINT "DF_ss_parents_label" DEFAULT (N'y') FOR "label"`,
      // 9. restore: the index; the inbound key no longer fits (its column is still 255)
      `CREATE UNIQUE INDEX "atscript__unique__ss_code_uq" ON "ss_parents" ("code")`,
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `foreign key "FK_ss_children_parentCode" of "dbo.ss_children" is left dropped`,
      ),
    );
  });

  it("what a full-text index would refuse: the columns it retypes, by their live names; a default alone is none", async () => {
    const catalog = v1Catalog();
    Object.assign(
      catalog.columns!['"ss_parents"']!.find((c) => c.name === "old")!,
      { len: 50 },
    );
    const { adapter, diff } = await setup(ss.SsParentV2, catalog);
    expect(diff.typeChanged.map((t) => t.field.physicalName)).toEqual(["code", "score", "fresh"]);
    expect(diff.defaultChanged.map((t) => t.field.physicalName)).toEqual(["label"]);
    // `label` stays NVARCHAR(255) (its default alone changes); `fresh` is still `old` live
    expect(await structuralColumns(adapter["_syncContext"](), diff)).toEqual([
      "code",
      "score",
      "old",
    ]);
  });

  it("re-adds an inbound foreign key whose column already matches", async () => {
    const catalog = v1Catalog();
    Object.assign(catalog.columns!['"ss_children"']![1]!, {
      len: 100,
      collation: "SQL_Latin1_General_CP1_CI_AS",
    });
    const { driver, adapter, diff } = await setup(ss.SsParentV2, catalog);
    await adapter.syncColumns(diff);
    expect(ddlOf(driver.calls).at(-1)).toBe(
      `ALTER TABLE "dbo"."ss_children" ADD CONSTRAINT "FK_ss_children_parentCode" FOREIGN KEY ("parentCode") REFERENCES "ss_parents" ("code") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  });

  it("renames the DF_ and FK_ constraints named after a renamed column", async () => {
    const catalog: TMockCatalog = {
      columns: {
        '"ss_parents"': [
          { name: "id", type: "bigint", identity: true, pk: true },
          {
            name: "old",
            type: "nvarchar",
            len: 255,
            nullable: true,
            df: ["DF_ss_parents_old", "(N'o')"],
          },
        ],
      },
      foreignKeys: [
        {
          name: "FK_ss_parents_old",
          table: '"ss_parents"',
          columns: ["fresh"],
          refTable: '"ss_other"',
          refColumns: ["id"],
        },
      ],
      objects: ['"DF_ss_parents_old"', '"FK_ss_parents_old"'],
    };
    const { driver, adapter } = await setup(ss.SsParentV2, catalog);
    const field = adapter["_table"].fieldDescriptors.find((f: any) => f.path === "fresh")!;
    await adapter.syncColumns({
      added: [],
      removed: [],
      renamed: [{ field, oldName: "old" }],
      typeChanged: [],
      nullableChanged: [],
      defaultChanged: [],
      conflicts: [],
    });
    expect(ddlOf(driver.calls)).toEqual([
      `EXEC sp_rename N'"ss_parents"."old"', N'fresh', N'COLUMN'`,
      `EXEC sp_rename N'"DF_ss_parents_old"', N'DF_ss_parents_fresh', N'OBJECT'`,
      `EXEC sp_rename N'"FK_ss_parents_old"', N'FK_ss_parents_fresh', N'OBJECT'`,
    ]);
  });

  it("adds derived columns in one statement after the stored ones", async () => {
    const { driver, adapter, diff } = await setup(dv.DvSyncV1, {
      columns: {
        '"dv_sync"': [
          { name: "id", type: "float", pk: true },
          { name: "payload", type: "nvarchar", len: -1 },
        ],
      },
    });
    expect(diff.added.map((f) => f.physicalName)).toEqual(["customerId"]);
    await adapter.syncColumns(diff);
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "dv_sync" ADD ${derivedText("customerId", "payload", ["customer", "id"])}`,
    ]);
  });

  it("renames a derived column by dropping it and adding it under the new name", async () => {
    const { driver, adapter, diff } = await setup(dv.DvSyncV4, {
      columns: {
        '"dv_sync"': [
          { name: "id", type: "float", pk: true },
          { name: "payload", type: "nvarchar", len: -1 },
          { name: "customerId", type: "nvarchar", len: 255, nullable: true, computed: true },
        ],
      },
      indexes: { '"dv_sync"': [{ name: "atscript__plain__customerId", columns: ["customerId"] }] },
    });
    expect(diff.renamed.map((r) => r.oldName)).toEqual(["customerId"]);
    expect(await adapter.syncColumns(diff)).toEqual({ added: [], renamed: ["custId"] });
    expect(ddlOf(driver.calls)).toEqual([
      `DROP INDEX "atscript__plain__customerId" ON "dv_sync"`,
      `ALTER TABLE "dv_sync" DROP COLUMN "customerId"`,
      `ALTER TABLE "dv_sync" ADD ${derivedText("custId", "payload", ["customer", "id"])}`,
    ]);
  });

  it("lifts the computed columns reading a renamed column and puts them back over the new name", async () => {
    const { driver, adapter, diff } = await setup(src.DvSrcV2, {
      columns: {
        '"dv_src"': [
          { name: "id", type: "float", pk: true },
          { name: "payload", type: "nvarchar", len: -1 },
          { name: "cid", type: "nvarchar", len: 255, nullable: true, computed: true },
        ],
      },
      indexes: { '"dv_src"': [{ name: "atscript__plain__cid", columns: ["cid"] }] },
      computed: {
        '"dv_src"': [
          {
            col: "cid",
            def: '(TRY_CAST(json_value([payload],N\'$."customer"."id"\') AS [nvarchar](255)))',
            reads: ["payload"],
          },
        ],
      },
    });
    await adapter.syncColumns({ ...diff, derivedChanged: undefined });
    expect(ddlOf(driver.calls)).toEqual([
      `DROP INDEX "atscript__plain__cid" ON "dv_src"`,
      `ALTER TABLE "dv_src" DROP COLUMN "cid"`,
      `EXEC sp_rename N'"dv_src"."payload"', N'body', N'COLUMN'`,
      `ALTER TABLE "dv_src" ADD ${derivedText("cid", "body", ["customer", "id"])}`,
      `CREATE INDEX "atscript__plain__cid" ON "dv_src" ("cid")`,
    ]);
  });

  it("rebuilds a column whose IDENTITY is removed, its key and inbound foreign key lifted", async () => {
    const { driver, adapter, diff } = await setup(ss.IrItemV2, {
      columns: {
        '"ir_items"': [
          { name: "id", type: "bigint", identity: true, pk: true },
          { name: "name", type: "nvarchar", len: -1, nullable: true },
        ],
        '"ir_refs"': [
          { name: "id", type: "int", pk: true },
          { name: "itemId", type: "bigint", nullable: true },
        ],
      },
      indexes: { '"ir_items"': [{ name: "PK_ir_items", columns: ["id"], pk: true }] },
      foreignKeys: [
        {
          name: "FK_ir_refs_itemId",
          table: '"ir_refs"',
          columns: ["itemId"],
          refTable: '"ir_items"',
          refColumns: ["id"],
        },
      ],
    });
    expect(diff.defaultChanged).toEqual([
      expect.objectContaining({ oldDefault: "fn:increment", newDefault: undefined }),
    ]);
    await adapter.syncColumns(diff);
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "dbo"."ir_refs" DROP CONSTRAINT "FK_ir_refs_itemId"`,
      `ALTER TABLE "ir_items" DROP CONSTRAINT "PK_ir_items"`,
      `ALTER TABLE "ir_items" ADD "id__as_new" BIGINT NULL`,
      `UPDATE "ir_items" SET "id__as_new" = "id"`,
      `ALTER TABLE "ir_items" DROP COLUMN "id"`,
      `EXEC sp_rename N'"ir_items"."id__as_new"', N'id', N'COLUMN'`,
      `ALTER TABLE "ir_items" ALTER COLUMN "id" BIGINT NOT NULL`,
      `ALTER TABLE "ir_items" ADD CONSTRAINT "PK_ir_items" PRIMARY KEY ("id")`,
      `ALTER TABLE "dbo"."ir_refs" ADD CONSTRAINT "FK_ir_refs_itemId" FOREIGN KEY ("itemId") REFERENCES "ir_items" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });

  // WHY: the lifted key stayed dropped for `rebuildPrimaryKey`, which safe mode skips: the table
  // was left without a primary key.
  it("puts the lifted primary key back while a key change is pending; a leaving column waits for the rebuild", async () => {
    expect(await retype({ from: ["id"], to: ["id", "name"] })).toEqual([
      `ALTER TABLE "ir_items" DROP CONSTRAINT "PK_ir_items"`,
      `ALTER TABLE "ir_items" ALTER COLUMN "id" BIGINT NOT NULL`,
      `ALTER TABLE "ir_items" ADD CONSTRAINT "PK_ir_items" PRIMARY KEY ("id")`,
    ]);
    expect(await retype({ from: ["id"], to: ["name"] })).toEqual([]);
  });

  it("rolls back when a statement fails", async () => {
    const { diff } = await setup(ss.SsParentV2, v1Catalog());
    const failing = bindTable(ss.SsParentV2, {
      answer: catalogAnswer(v1Catalog()),
      execError: (sql) => (sql.includes("ALTER COLUMN") ? new Error("boom") : undefined),
    });
    await expect(failing.adapter.syncColumns(diff)).rejects.toThrow("boom");
    expect(failing.driver.commits()).toBe(0);
    expect(failing.driver.rollbacks()).toBe(1);
  });
});

describe("dropColumns / dropIndexesForColumns", () => {
  it("drops each column's default, own foreign keys and managed indexes, computed columns first", async () => {
    const { driver, adapter } = await setup(ss.SsParentV2, {
      columns: {
        '"ss_parents"': [
          { name: "id", type: "bigint", identity: true, pk: true },
          { name: "gone", type: "nvarchar", len: 255, df: ["DF_ss_parents_gone", "(N'g')"] },
          { name: "calc", type: "nvarchar", len: 255, nullable: true, computed: true },
          { name: "refId", type: "float", nullable: true },
        ],
      },
      indexes: {
        '"ss_parents"': [
          { name: "atscript__plain__gone", columns: ["gone"] },
          { name: "handmade", columns: ["gone"] },
        ],
      },
      foreignKeys: [
        {
          name: "FK_ss_parents_refId",
          table: '"ss_parents"',
          columns: ["refId"],
          refTable: '"ss_other"',
          refColumns: ["id"],
        },
      ],
    });
    await adapter.dropColumns(["gone", "calc", "refId", "missing"]);
    expect(driver.begun).toHaveLength(1);
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "ss_parents" DROP CONSTRAINT "FK_ss_parents_refId"`,
      `DROP INDEX "atscript__plain__gone" ON "ss_parents"`,
      `ALTER TABLE "ss_parents" DROP CONSTRAINT "DF_ss_parents_gone"`,
      `ALTER TABLE "ss_parents" DROP COLUMN "calc"`,
      `ALTER TABLE "ss_parents" DROP COLUMN "gone", "refId"`,
    ]);
  });

  it("drops only the managed indexes over the columns", async () => {
    const { driver, adapter } = await setup(ss.SsParentV2, {
      columns: { '"ss_parents"': [{ name: "id", type: "bigint", pk: true }] },
      indexes: {
        '"ss_parents"': [
          { name: "atscript__plain__a", columns: ["a", "b"] },
          { name: "atscript__plain__c", columns: ["c"] },
          { name: "handmade", columns: ["a"] },
        ],
      },
    });
    await adapter.dropIndexesForColumns(["a"]);
    expect(ddlOf(driver.calls)).toEqual([`DROP INDEX "atscript__plain__a" ON "ss_parents"`]);
  });
});

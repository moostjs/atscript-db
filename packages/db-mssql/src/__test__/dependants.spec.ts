import { describe, it, expect, beforeAll, vi } from "vite-plus/test";

import { liftDependants, restoreDependants } from "../sync/dependants";
import type { TMssqlSyncContext } from "../sync/context";
import { bindTable, prepareFixtures } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";
import type { TMockCatalog } from "./sync-catalog";

let ss: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  ss = await import("./fixtures/sync-stages.as");
});

const COLLATION = "SQL_Latin1_General_CP1_CI_AS";

/** `ss_parents` with every kind of dependant of `code`. */
function catalog(childLength: number): TMockCatalog {
  return {
    columns: {
      '"ss_parents"': [
        { name: "id", type: "bigint", identity: true, pk: true },
        { name: "code", type: "nvarchar", len: 255, collation: COLLATION, df: ["DF_x", "(N'z')"] },
        { name: "calc", type: "nvarchar", len: 255, nullable: true, computed: true },
      ],
      '"ss_children"': [
        { name: "id", type: "bigint", pk: true },
        {
          name: "parentCode",
          type: "nvarchar",
          len: childLength,
          nullable: true,
          collation: COLLATION,
        },
      ],
    },
    indexes: {
      '"ss_parents"': [
        { name: "PK_ss_parents", columns: ["id"], pk: true },
        { name: "atscript__unique__ss_code_uq", columns: ["code"] },
        { name: "handmade", columns: ["code"] },
        { name: "atscript__plain__calc", columns: ["calc"] },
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
      {
        name: "FK_ss_parents_code",
        table: '"ss_parents"',
        columns: ["code"],
        refTable: '"ss_other"',
        refColumns: ["id"],
      },
    ],
    computed: { '"ss_parents"': [{ col: "calc", def: "([code]+N'!')", reads: ["code"] }] },
  };
}

function context(childLength: number) {
  const warn = vi.fn();
  const bound = bindTable(
    ss.SsParentV2,
    { answer: catalogAnswer(catalog(childLength)) },
    {
      warn,
      log() {},
      error() {},
    },
  );
  const ctx = (bound.adapter as any)._syncContext() as TMssqlSyncContext;
  return { ...bound, ctx, warn };
}

describe("lift and restore", () => {
  it("drops the adapter's dependants in order, never a hand-made index", async () => {
    const { driver, ctx } = context(100);
    const lifted = await liftDependants(ctx, ["code"], "alter");
    expect(lifted.defaults).toEqual([{ name: "DF_x", col: "code", def: "(N'z')" }]);
    expect(lifted.indexes).toEqual(["atscript__plain__calc", "atscript__unique__ss_code_uq"]);
    expect(lifted.ownForeignKeys.map((f) => f.name)).toEqual(["FK_ss_parents_code"]);
    expect(lifted.inboundForeignKeys.map((f) => [f.fk.name, f.fits])).toEqual([
      ["FK_ss_children_parentCode", true],
    ]);
    expect(lifted.computed).toEqual([{ col: "calc", def: "([code]+N'!')", persisted: true }]);
    expect(lifted.pk).toBeUndefined();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "dbo"."ss_children" DROP CONSTRAINT "FK_ss_children_parentCode"`,
      `ALTER TABLE "ss_parents" DROP CONSTRAINT "FK_ss_parents_code"`,
      `DROP INDEX "atscript__plain__calc" ON "ss_parents"`,
      `ALTER TABLE "ss_parents" DROP COLUMN "calc"`,
      `DROP INDEX "atscript__unique__ss_code_uq" ON "ss_parents"`,
      `ALTER TABLE "ss_parents" DROP CONSTRAINT "DF_x"`,
    ]);

    driver.calls.length = 0;
    await restoreDependants(ctx, lifted);
    expect(ddlOf(driver.calls)).toEqual([
      // the default as it was (a default change is the caller's)
      `ALTER TABLE "ss_parents" ADD CONSTRAINT "DF_x" DEFAULT (N'z') FOR "code"`,
      // a computed column the model does not have comes back as it was
      `ALTER TABLE "ss_parents" ADD "calc" AS ([code]+N'!') PERSISTED`,
      // the model's index; the model has neither the computed column's index nor FK_ss_parents_code
      `CREATE UNIQUE INDEX "atscript__unique__ss_code_uq" ON "ss_parents" ("code")`,
      `ALTER TABLE "dbo"."ss_children" ADD CONSTRAINT "FK_ss_children_parentCode" FOREIGN KEY ("parentCode") REFERENCES "ss_parents" ("code") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });

  it("leaves out the defaults the caller replaces", async () => {
    const { driver, ctx } = context(100);
    const lifted = await liftDependants(ctx, ["code"], "alter");
    driver.calls.length = 0;
    await restoreDependants(ctx, lifted, new Set(["code"]));
    expect(ddlOf(driver.calls).some((s) => s.includes("DF_x"))).toBe(false);
  });

  it("leaves an inbound foreign key dropped, with a warning, when its column no longer matches", async () => {
    const { driver, ctx, warn } = context(255);
    const lifted = await liftDependants(ctx, ["code"], "alter");
    expect(lifted.inboundForeignKeys.map((f) => f.fits)).toEqual([false]);
    driver.calls.length = 0;
    await restoreDependants(ctx, lifted);
    expect(ddlOf(driver.calls).some((s) => s.includes("FK_ss_children_parentCode"))).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      `[atscript/db-mssql] foreign key "FK_ss_children_parentCode" of "dbo.ss_children" is left dropped: its columns no longer match "ss_parents" (code). The sync of "ss_children" re-adds it once they match; else re-add it with: ALTER TABLE "dbo"."ss_children" ADD CONSTRAINT "FK_ss_children_parentCode" FOREIGN KEY ("parentCode") REFERENCES "ss_parents" ("code") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  });

  // WHY: `sp_rename` refuses a column that a filtered index's filter names (4922), and a unique
  // index over an optional field is filtered: renaming it failed at every run.
  it("a rename lift takes the managed indexes and the computed columns, and puts back only the model's", async () => {
    const { driver, ctx } = context(100);
    const lifted = await liftDependants(ctx, ["code"], "rename");
    expect(ddlOf(driver.calls)).toEqual([
      `DROP INDEX "atscript__plain__calc" ON "ss_parents"`,
      `DROP INDEX "atscript__unique__ss_code_uq" ON "ss_parents"`,
      `ALTER TABLE "ss_parents" DROP COLUMN "calc"`,
    ]);
    driver.calls.length = 0;
    await restoreDependants(ctx, lifted);
    expect(ddlOf(driver.calls)).toEqual([
      `CREATE UNIQUE INDEX "atscript__unique__ss_code_uq" ON "ss_parents" ("code")`,
    ]);
  });
});

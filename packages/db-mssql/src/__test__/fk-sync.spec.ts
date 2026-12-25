import { describe, it, expect, beforeAll } from "vite-plus/test";

import { bindTable, prepareFixtures } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";
import type { TMockCatalog } from "./sync-catalog";

let fx: Record<string, any>;
let crud: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/sync-objects.as");
  crud = await import("./fixtures/crud.as");
});

const children = (fks: TMockCatalog["foreignKeys"]): TMockCatalog => ({
  columns: { '"fk_children"': [{ name: "id", type: "float", pk: true }] },
  foreignKeys: fks,
});

describe("foreign-key sync", () => {
  it("adds a missing foreign key NO ACTION and drops one the model does not declare", async () => {
    const { driver, adapter } = bindTable(fx.FkChildByCode, {
      answer: catalogAnswer(
        children([
          {
            name: "FK_fk_children_parentId",
            table: '"fk_children"',
            columns: ["parentId"],
            refTable: '"fk_parents"',
            refColumns: ["id"],
          },
        ]),
      ),
    });
    expect(await adapter.planForeignKeys()).toEqual([
      { fields: ["parentId"], action: "drop" },
      { fields: ["parentCode"], targetTable: "fk_parents", action: "add" },
    ]);
    expect(ddlOf(driver.calls)).toEqual([]);
    await adapter.syncForeignKeys();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "fk_children" DROP CONSTRAINT "FK_fk_children_parentId"`,
      `ALTER TABLE "fk_children" ADD CONSTRAINT "FK_fk_children_parentCode" FOREIGN KEY ("parentCode") REFERENCES "fk_parents" ("code") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });

  it("adds a cascading foreign key as NO ACTION (Atscript DB runs the cascade)", async () => {
    const { driver, adapter } = bindTable(fx.FkChildCascade, {
      answer: catalogAnswer(children([])),
    });
    await adapter.syncForeignKeys();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "fk_children" ADD CONSTRAINT "FK_fk_children_parentId" FOREIGN KEY ("parentId") REFERENCES "fk_parents" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });

  it("drops foreign keys by their sorted local columns", async () => {
    const { driver, adapter } = bindTable(fx.FkChild, {
      answer: catalogAnswer(
        children([
          {
            name: "FK_one",
            table: '"fk_children"',
            columns: ["parentId"],
            refTable: '"p"',
            refColumns: ["id"],
          },
          {
            name: "FK_two",
            table: '"fk_children"',
            columns: ["b", "a"],
            refTable: '"p"',
            refColumns: ["x", "y"],
          },
        ]),
      ),
    });
    await adapter.dropForeignKeys(["a,b"]);
    expect(ddlOf(driver.calls)).toEqual([`ALTER TABLE "fk_children" DROP CONSTRAINT "FK_two"`]);
  });

  // WHY: rule 22 — the target's unique index is plain while a foreign key points at it.
  it("adds a foreign key to a unique field that may be empty", async () => {
    const { driver, adapter } = bindTable(crud.MsRefSource, { answer: catalogAnswer({}) });
    await adapter.syncForeignKeys();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "ms_ref_sources" ADD CONSTRAINT "FK_ms_ref_sources_targetCode" FOREIGN KEY ("targetCode") REFERENCES "ms_ref_targets" ("code") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });
});

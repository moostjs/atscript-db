import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { MssqlAdapter } from "../mssql-adapter";
import { readExistingObjects } from "../sync/catalog";
import { bindTable, createMockDriver, prepareFixtures } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";
import type { TMockCatalog } from "./sync-catalog";

let ss: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  ss = await import("./fixtures/sync-stages.as");
});

/** A space over a mock driver answering from `catalog` (its administrative adapter needs no table). */
function adminSpace(catalog: TMockCatalog = {}) {
  const driver = createMockDriver({ answer: catalogAnswer(catalog) });
  return { driver, space: new DbSpace(() => new MssqlAdapter(driver)) };
}

describe("tables and views by name", () => {
  it("drops a table or a view by name, in a schema too", async () => {
    const { driver, space } = adminSpace();
    await space.dropTableByName("t");
    await space.dropTableByName("t", "app");
    await space.dropViewByName("v", "app");
    expect(ddlOf(driver.calls)).toEqual([
      `DROP TABLE IF EXISTS "t"`,
      `DROP TABLE IF EXISTS "app"."t"`,
      `DROP VIEW IF EXISTS "app"."v"`,
    ]);
  });

  it("drops a cycle's foreign keys first, then its tables, in one transaction", async () => {
    const { driver, space } = adminSpace({
      foreignKeys: [
        { name: "FK_a_b", table: '"a"', columns: ["bId"], refTable: '"b"', refColumns: ["id"] },
        { name: "FK_b_a", table: '"b"', columns: ["aId"], refTable: '"a"', refColumns: ["id"] },
        { name: "FK_c_a", table: '"c"', columns: ["aId"], refTable: '"a"', refColumns: ["id"] },
      ],
    });
    await space.dropTablesByName(["a", "b"]);
    expect(driver.begun).toHaveLength(1);
    expect(driver.commits()).toBe(1);
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "dbo"."a" DROP CONSTRAINT "FK_a_b"`,
      `ALTER TABLE "dbo"."b" DROP CONSTRAINT "FK_b_a"`,
      `DROP TABLE IF EXISTS "a", "b"`,
    ]);
  });

  it("tells a table, a view and nothing apart on an administrative adapter", async () => {
    const { space } = adminSpace({ kinds: { '"t"': "U ", '"app"."v"': "V " } });
    const admin = (space as any)._getAdminAdapter() as MssqlAdapter;
    expect(await admin.getObjectKind("t")).toBe("table");
    expect(await admin.getObjectKind("v", "app")).toBe("view");
    expect(await admin.getObjectKind("none")).toBeUndefined();
  });

  it("lists the foreign keys referencing a table, one per constraint", async () => {
    const { space } = adminSpace({
      foreignKeys: [
        {
          name: "FK_c_ab",
          table: '"c"',
          columns: ["a", "b"],
          refTable: '"p"',
          refColumns: ["x", "y"],
        },
        { name: "FK_d_x", table: '"d"', columns: ["px"], refTable: '"p"', refColumns: ["x"] },
      ],
    });
    expect(await space.getReferencingForeignKeys("p")).toEqual([
      { table: "c", fields: ["a", "b"], targetFields: ["x", "y"] },
      { table: "d", fields: ["px"], targetFields: ["x"] },
    ]);
  });
});

describe("readExistingObjects", () => {
  // WHY: two parameters per name in one statement: past about 1,050 names the server's limit of
  // 2,100 parameters refused it.
  it("reads one parameter per name, in statements under the parameter limit", async () => {
    const names = Array.from({ length: 4500 }, (_, i) => `"DF_t_c${i}"`);
    const driver = createMockDriver({
      answer: catalogAnswer({ objects: [names[0]!, names[4499]!] }),
    });
    expect(await readExistingObjects(driver, names)).toEqual(new Set([names[0], names[4499]]));
    const reads = driver.calls.filter((c) => c.method === "all");
    expect(reads.map((c) => c.params?.length)).toEqual([2000, 2000, 500]);
    expect(await readExistingObjects(driver, [])).toEqual(new Set());
  });
});

describe("renameTable", () => {
  it("renames the table and the PK_ / DF_ / FK_ constraints named after it", async () => {
    const { driver, adapter } = bindTable(ss.SsParentV3, {
      answer: catalogAnswer({
        columns: {
          '"ss_mothers"': [
            { name: "id", type: "bigint", identity: true, pk: true },
            { name: "label", type: "nvarchar", len: 255, df: ["DF_ss_parents_label", "(N'y')"] },
            { name: "note", type: "nvarchar", len: 255, df: ["handmade_df", "(N'n')"] },
          ],
        },
        foreignKeys: [
          {
            name: "FK_ss_parents_refId",
            table: '"ss_mothers"',
            columns: ["refId"],
            refTable: '"x"',
            refColumns: ["id"],
          },
        ],
        objects: [
          '"ss_parents"',
          '"PK_ss_parents"',
          '"DF_ss_parents_label"',
          '"FK_ss_parents_refId"',
        ],
      }),
    });
    await adapter.renameTable("ss_parents");
    expect(driver.begun).toHaveLength(1);
    expect(ddlOf(driver.calls)).toEqual([
      `EXEC sp_rename N'"ss_parents"', N'ss_mothers'`,
      `EXEC sp_rename N'"PK_ss_parents"', N'PK_ss_mothers', N'OBJECT'`,
      `EXEC sp_rename N'"DF_ss_parents_label"', N'DF_ss_mothers_label', N'OBJECT'`,
      `EXEC sp_rename N'"FK_ss_parents_refId"', N'FK_ss_mothers_refId', N'OBJECT'`,
    ]);
  });

  it("does nothing when only the new name exists", async () => {
    const { driver, adapter } = bindTable(ss.SsParentV3, {
      answer: catalogAnswer({ columns: { '"ss_mothers"': [{ name: "id", type: "bigint" }] } }),
    });
    await adapter.renameTable("ss_parents");
    expect(ddlOf(driver.calls)).toEqual([]);
  });
});

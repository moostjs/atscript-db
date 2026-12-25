import { describe, it, expect, beforeAll, afterEach, vi } from "vite-plus/test";

import { bindTable, prepareFixtures } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/recreate.as");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = 1_700_000_000_000;
const TMP = `rc_projects__tmp_${NOW.toString(36)}`;

describe("recreateTable", () => {
  it("rebuilds under a temporary name in one transaction and swaps it in", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { driver, adapter } = bindTable(fx.RcProjectV2, {
      answer: catalogAnswer({
        columns: {
          '"rc_projects"': [
            { name: "id", type: "bigint", identity: true, pk: true },
            { name: "title", type: "nvarchar", len: -1 },
            {
              name: "status",
              type: "nvarchar",
              len: 255,
              df: ["DF_rc_projects_status", "(N'active')"],
            },
            { name: "priority", type: "float", nullable: true },
          ],
          '"rc_tasks"': [
            { name: "id", type: "bigint", pk: true },
            { name: "projectId", type: "bigint", nullable: true },
          ],
        },
        indexes: { '"rc_projects"': [{ name: "PK_rc_projects", columns: ["id"], pk: true }] },
        foreignKeys: [
          {
            name: "FK_rc_tasks_projectId",
            table: '"rc_tasks"',
            columns: ["projectId"],
            refTable: '"rc_projects"',
            refColumns: ["id"],
          },
        ],
        // the temporary table's constraints, once created
        objects: [`"PK_${TMP}"`, `"DF_${TMP}_status"`],
      }),
    });
    await adapter.recreateTable();
    expect(driver.begun).toHaveLength(1);
    expect(driver.commits()).toBe(1);
    const t = `"${TMP}"`;
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "dbo"."rc_tasks" DROP CONSTRAINT "FK_rc_tasks_projectId"`,
      `IF OBJECT_ID(N'${t}', N'U') IS NULL CREATE TABLE ${t} (` +
        `"id" BIGINT IDENTITY(1, 1) NOT NULL, "title" NVARCHAR(MAX) NOT NULL, ` +
        `"status" NVARCHAR(255) NOT NULL CONSTRAINT "DF_${TMP}_status" DEFAULT (N'active'), ` +
        `"priority" NVARCHAR(MAX) NULL, CONSTRAINT "PK_${TMP}" PRIMARY KEY ("id"))`,
      `SET IDENTITY_INSERT ${t} ON; INSERT INTO ${t} ("id", "title", "status", "priority") ` +
        `SELECT "id", COALESCE("title", ''), COALESCE("status", N'active'), CASE WHEN CAST(FORMAT("priority", 'R', 'en-US') AS FLOAT) = "priority" THEN FORMAT("priority", 'R', 'en-US') ELSE FORMAT("priority", 'G17', 'en-US') END FROM "rc_projects"; ` +
        `SET IDENTITY_INSERT ${t} OFF`,
      `DECLARE @last NUMERIC(38, 0) = (SELECT CONVERT(NUMERIC(38, 0), last_value) FROM sys.identity_columns WHERE object_id = OBJECT_ID(N'"rc_projects"')); ` +
        `DECLARE @cur NUMERIC(38, 0) = (SELECT CONVERT(NUMERIC(38, 0), last_value) FROM sys.identity_columns WHERE object_id = OBJECT_ID(N'${t}')); ` +
        `DECLARE @next NUMERIC(38, 0) = @last + 1; ` +
        `IF @last IS NOT NULL BEGIN ` +
        `IF @cur IS NULL DBCC CHECKIDENT (N'${t}', RESEED, @next) WITH NO_INFOMSGS ` +
        `ELSE IF @last > @cur DBCC CHECKIDENT (N'${t}', RESEED, @last) WITH NO_INFOMSGS END`,
      `DROP TABLE "rc_projects"`,
      `EXEC sp_rename N'${t}', N'rc_projects'`,
      `EXEC sp_rename N'"PK_${TMP}"', N'PK_rc_projects', N'OBJECT'`,
      `EXEC sp_rename N'"DF_${TMP}_status"', N'DF_rc_projects_status', N'OBJECT'`,
      `ALTER TABLE "dbo"."rc_tasks" ADD CONSTRAINT "FK_rc_tasks_projectId" FOREIGN KEY ("projectId") REFERENCES "rc_projects" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    ]);
  });

  it("leaves a self-reference out of the new table and needs no IDENTITY_INSERT without an identity", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { driver, adapter } = bindTable(fx.RcNode, {
      answer: catalogAnswer({
        columns: {
          '"rc_nodes"': [
            { name: "id", type: "int", pk: true },
            { name: "parentId", type: "int", nullable: true },
            { name: "label", type: "nvarchar", len: -1, nullable: true },
          ],
        },
        foreignKeys: [
          {
            name: "FK_rc_nodes_parentId",
            table: '"rc_nodes"',
            columns: ["parentId"],
            refTable: '"rc_nodes"',
            refColumns: ["id"],
          },
        ],
      }),
    });
    await adapter.recreateTable();
    const ddl = ddlOf(driver.calls);
    // the self-reference is not lifted, and not in the new table
    expect(ddl[0]).toMatch(/^IF OBJECT_ID\(.*CREATE TABLE/);
    expect(ddl[0]).not.toContain("FOREIGN KEY");
    expect(ddl[1]).toBe(
      `INSERT INTO "rc_nodes__tmp_${NOW.toString(36)}" ("id", "parentId", "label") SELECT "id", "parentId", "label" FROM "rc_nodes"`,
    );
    expect(ddl.some((s) => s.includes("IDENTITY_INSERT") || s.includes("CHECKIDENT"))).toBe(false);
  });
});

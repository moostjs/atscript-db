import { describe, it, expect, beforeAll, afterEach, vi } from "vite-plus/test";

import { triggerTextNamed } from "../sync/own-objects";
import { bindTable, prepareFixtures, serverError } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";
import type { TMockColumn } from "./sync-catalog";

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

/** The live columns of `RcNode`'s table. */
const NODE_COLUMNS: TMockColumn[] = [
  { name: "id", type: "int", pk: true },
  { name: "parentId", type: "int", nullable: true },
  { name: "label", type: "nvarchar", len: -1, nullable: true },
];

/** `RcNode`'s live table, with `own` answering the reads of its own objects (by a substring of their SQL). */
const nodeTable = (own: Record<string, unknown[]>, options: TMockDriverOptions = {}) => {
  const catalog = catalogAnswer({
    columns: {
      '"rc_nodes"': NODE_COLUMNS,
    },
  });
  return bindTable(fx.RcNode, {
    ...options,
    answer: (sql, params) =>
      Object.entries(own).find(([part]) => sql.includes(part))?.[1] ?? catalog(sql, params),
  });
};

/** A row of the read of the own indexes: a key column of a plain nonclustered index. */
const INDEX_ROW = {
  type: 2,
  typeDesc: "NONCLUSTERED",
  unique: 0,
  constraint: 0,
  ignoreDupKey: 0,
  disabled: 0,
  filter: null,
  desc: 0,
  included: 0,
};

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

  it("makes the triggers, CHECKs and indexes added by hand again after the swap", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { driver, adapter } = nodeTable({
      "i.is_unique_constraint": [
        { ...INDEX_ROW, name: "ix_label", filter: "([id]>(0))", col: "label", desc: 1 },
        { ...INDEX_ROW, name: "ix_label", filter: "([id]>(0))", col: "id", included: 1 },
        { ...INDEX_ROW, name: "uq_label", unique: 1, constraint: 1, col: "parentId" },
        {
          ...INDEX_ROW,
          name: "ix_off",
          type: 1,
          unique: 1,
          disabled: 1,
          ignoreDupKey: 1,
          col: "id",
        },
      ],
      "sys.check_constraints": [
        {
          name: "ck_id",
          definition: "([id]>(0))",
          disabled: 0,
          untrusted: 0,
          notForReplication: 0,
        },
        {
          name: "ck_off",
          definition: "([id]<(9))",
          disabled: 1,
          untrusted: 1,
          notForReplication: 1,
        },
      ],
      "sys.triggers": [
        {
          schema: "dbo",
          name: "tr_keep",
          definition: "CREATE TRIGGER tr_keep ON rc_nodes AFTER DELETE AS THROW 50000, 'no', 1",
          disabled: 1,
          quotedIdentifier: 1,
          ansiNulls: 1,
          order: "First DELETE,Last INSERT",
        },
        // made before a rename of the table (its text keeps the old name)
        {
          schema: "dbo",
          name: "tr_old",
          definition:
            '/* x */ CREATE   TRIGGER dbo.tr_old ON dbo.old_nodes AFTER UPDATE AS PRINT "x"',
          disabled: 0,
          quotedIdentifier: 0,
          ansiNulls: 1,
          order: null,
        },
        // renamed, a comment in its head
        {
          schema: "dbo",
          name: "tr_now",
          definition:
            "CREATE TRIGGER dbo.tr_was /* audit */ ON dbo.rc_nodes AFTER INSERT AS PRINT 1",
          disabled: 0,
          quotedIdentifier: 1,
          ansiNulls: 1,
          order: null,
        },
      ],
      "sys.change_tracking_tables": [{ cdc: 0, trackColumnsUpdated: 1 }],
    });
    await adapter.recreateTable();
    const ddl = ddlOf(driver.calls);
    const at = ddl.indexOf(`EXEC sp_rename N'"rc_nodes__tmp_${NOW.toString(36)}"', N'rc_nodes'`);
    expect(at).toBeGreaterThan(0);
    expect(ddl.slice(at + 1)).toEqual([
      `CREATE INDEX "ix_label" ON "rc_nodes" ("label" DESC) INCLUDE ("id") WHERE ([id]>(0))`,
      `ALTER TABLE "rc_nodes" ADD CONSTRAINT "uq_label" UNIQUE ("parentId")`,
      `CREATE UNIQUE CLUSTERED INDEX "ix_off" ON "rc_nodes" ("id") WITH (IGNORE_DUP_KEY = ON)`,
      `ALTER INDEX "ix_off" ON "rc_nodes" DISABLE`,
      `ALTER TABLE "rc_nodes" WITH CHECK ADD CONSTRAINT "ck_id" CHECK ([id]>(0))`,
      `ALTER TABLE "rc_nodes" WITH NOCHECK ADD CONSTRAINT "ck_off" CHECK NOT FOR REPLICATION ([id]<(9))`,
      `ALTER TABLE "rc_nodes" NOCHECK CONSTRAINT "ck_off"`,
      `EXEC sp_executesql N'CREATE TRIGGER [dbo].[tr_keep] ON [dbo].[rc_nodes] AFTER DELETE AS THROW 50000, ''no'', 1'`,
      `EXEC sp_settriggerorder @triggername = N'[dbo].[tr_keep]', @order = N'First', @stmttype = N'DELETE'`,
      `EXEC sp_settriggerorder @triggername = N'[dbo].[tr_keep]', @order = N'Last', @stmttype = N'INSERT'`,
      `DISABLE TRIGGER [dbo].[tr_keep] ON [dbo].[rc_nodes]`,
      `EXEC sp_executesql N'SET QUOTED_IDENTIFIER OFF; SET ANSI_NULLS ON; EXEC sp_executesql @text', N'@text NVARCHAR(MAX)', @text = N'/* x */ CREATE   TRIGGER [dbo].[tr_old] ON [dbo].[rc_nodes] AFTER UPDATE AS PRINT "x"'`,
      `EXEC sp_executesql N'CREATE TRIGGER [dbo].[tr_now] /* audit */ ON [dbo].[rc_nodes] AFTER INSERT AS PRINT 1'`,
      `ALTER TABLE "rc_nodes" ENABLE CHANGE_TRACKING WITH (TRACK_COLUMNS_UPDATED = ON)`,
    ]);
    expect(driver.commits()).toBe(1);
  });

  it("names the object that does not fit the new table, and rolls the rebuild back", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { driver, adapter } = nodeTable(
      {
        "sys.check_constraints": [
          {
            name: "ck_gone",
            definition: "([gone]>(0))",
            disabled: 0,
            untrusted: 0,
            notForReplication: 0,
          },
        ],
      },
      {
        execError: (sql) =>
          sql.includes("ck_gone") ? serverError(207, "Invalid column name 'gone'.") : undefined,
      },
    );
    await expect(adapter.recreateTable()).rejects.toThrow(
      `The CHECK constraint "ck_gone" of "rc_nodes" is not in the model and does not fit the new table: Invalid column name 'gone'. Drop it, then sync again.`,
    );
    expect(driver.rollbacks()).toBe(1);
    expect(driver.commits()).toBe(0);
  });

  it.each([
    [
      "a login without VIEW DEFINITION on it",
      // (a DENY, a trigger's text: hidden from it)
      { "VIEW DEFINITION": [{ granted: 0 }], "sys.database_permissions": [] },
      `The login can't see all of "rc_nodes" (it has no VIEW DEFINITION on it), so a rebuild can't tell what the new table must keep: a DENY, a trigger's text. Grant its user VIEW DEFINITION on the table, its schema or the database, and sync again.`,
    ],
    [
      "a security policy",
      { "sys.security_predicates": [{ schema: "dbo", name: "pol" }] },
      `"rc_nodes" is under the security policy "dbo.pol" (row-level security), which a new table would not be. Change the columns by hand, or take the table out of the policy, sync, and add it back.`,
    ],
    [
      "masked columns",
      { "sys.masked_columns": [{ name: "label" }, { name: "parentId" }] },
      `"rc_nodes" has the masked columns "label", "parentId" (dynamic data masking), which a new table would not have, and a copy by a login without UNMASK would store the masked values. Remove the masks, sync, and add them back.`,
    ],
    [
      "a DENY on it or a column",
      {
        "sys.database_permissions": [
          { permission: "SELECT", principal: "app_reader", column: "label" },
          { permission: "UPDATE", principal: "clerks", column: null },
        ],
      },
      `"rc_nodes" has DENY SELECT on "label" to "app_reader", DENY UPDATE to "clerks", which a rebuilt table would not have: what is denied would be allowed. Revoke them, sync, and deny them again.`,
    ],
    [
      "one DENY",
      {
        "sys.database_permissions": [{ permission: "DELETE", principal: "app", column: null }],
      },
      `"rc_nodes" has DENY DELETE to "app", which a rebuilt table would not have: what is denied would be allowed. Revoke it, sync, and deny it again.`,
    ],
    [
      "a ledger table",
      {
        "sys.change_tracking_tables": [
          { ledger: 3, ledgerType: "APPEND_ONLY_LEDGER_TABLE", cdc: 0, trackColumnsUpdated: null },
        ],
      },
      `"rc_nodes" is a ledger table (APPEND_ONLY_LEDGER_TABLE), which a rebuilt table would not be, and a table can't become one later. Change its columns by hand.`,
    ],
    [
      "change data capture",
      { "sys.change_tracking_tables": [{ cdc: 1, trackColumnsUpdated: null }] },
      `"rc_nodes" is tracked by change data capture, whose capture instance a rebuild would drop (enabling it again needs sp_cdc_enable_table and its msdb jobs). Disable it for the table, sync, and enable it again.`,
    ],
    [
      "an encrypted trigger",
      {
        "sys.triggers": [
          {
            schema: "dbo",
            name: "tr_secret",
            definition: null,
            disabled: 0,
            quotedIdentifier: null,
            ansiNulls: null,
            order: null,
          },
        ],
      },
      `The trigger "tr_secret" of "rc_nodes" is not in the model, and its text can't be read (an encrypted or CLR trigger), so a rebuilt table would not have it. Drop it, sync, and create it again.`,
    ],
    [
      "a trigger whose head can't be read",
      {
        "sys.triggers": [
          {
            schema: "dbo",
            name: "tr_nested",
            definition:
              "/* a /* nested */ b */ CREATE TRIGGER tr_nested ON rc_nodes AFTER INSERT AS PRINT 1",
            disabled: 0,
            quotedIdentifier: 1,
            ansiNulls: 1,
            order: null,
          },
        ],
      },
      `The trigger "tr_nested" of "rc_nodes" is not in the model, and the head of its text (CREATE TRIGGER <name> ON <table>) can't be read to name the table as it is now, so a rebuilt table would not have it. Drop it, sync, and create it again.`,
    ],
    [
      "an XML index",
      {
        "i.is_unique_constraint": [
          { ...INDEX_ROW, name: "ix_xml", type: 3, typeDesc: "XML", col: "label" },
        ],
      },
      `The XML index "ix_xml" of "rc_nodes" is not in the model, and a rebuild can't make one again, so a rebuilt table would not have it. Drop it, sync, and create it again.`,
    ],
    [
      "a full-text index of another catalog",
      {
        "sys.fulltext_indexes": [
          { catalog: "docs", stoplist: 0, col: "label", lang: 1033, key: "id" },
        ],
      },
      `The full-text index (catalog "docs") of "rc_nodes" is not in the model, and SQL Server makes no full-text index inside the rebuild's transaction, so a rebuilt table would not have it. Drop it, sync, and create it again.`,
    ],
  ])("refuses %s before any change", async (_, own, message) => {
    const { driver, adapter } = nodeTable(own);
    await expect(adapter.recreateTable()).rejects.toThrow(message);
    expect(ddlOf(driver.calls)).toEqual([]);
    expect(driver.rollbacks()).toBe(1);
  });

  it("re-adds an inbound foreign key untrusted or disabled, as it was", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const child = [
      { name: "id", type: "bigint", pk: true },
      { name: "nodeId", type: "int", nullable: true },
    ];
    const { driver, adapter } = bindTable(fx.RcNode, {
      answer: catalogAnswer({
        columns: {
          '"rc_nodes"': NODE_COLUMNS,
          '"rc_off"': child,
          '"rc_unchecked"': child,
        },
        foreignKeys: [
          {
            name: "fk_off",
            table: '"rc_off"',
            columns: ["nodeId"],
            refTable: '"rc_nodes"',
            refColumns: ["id"],
            disabled: true,
          },
          {
            name: "fk_unchecked",
            table: '"rc_unchecked"',
            columns: ["nodeId"],
            refTable: '"rc_nodes"',
            refColumns: ["id"],
            untrusted: true,
          },
        ],
      }),
    });
    await adapter.recreateTable();
    const references = `FOREIGN KEY ("nodeId") REFERENCES "rc_nodes" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION`;
    expect(ddlOf(driver.calls).slice(-3)).toEqual([
      `ALTER TABLE "dbo"."rc_off" WITH NOCHECK ADD CONSTRAINT "fk_off" ${references}`,
      `ALTER TABLE "dbo"."rc_off" NOCHECK CONSTRAINT "fk_off"`,
      `ALTER TABLE "dbo"."rc_unchecked" WITH NOCHECK ADD CONSTRAINT "fk_unchecked" ${references}`,
    ]);
    expect(driver.commits()).toBe(1);
  });

  it("leaves a self-reference out of the new table and needs no IDENTITY_INSERT without an identity", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { driver, adapter } = bindTable(fx.RcNode, {
      answer: catalogAnswer({
        columns: {
          '"rc_nodes"': NODE_COLUMNS,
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

describe("triggerTextNamed", () => {
  const name = "[dbo].[tr]";
  const on = "[dbo].[t]";
  const named = (text: string) => triggerTextNamed(text, name, on);

  it.each([
    // a comment glued to the table's name stays a comment
    [
      "CREATE TRIGGER g ON dbo.old--was: WITH EXECUTE AS OWNER\nAFTER INSERT AS RETURN",
      "CREATE TRIGGER [dbo].[tr] ON [dbo].[t]--was: WITH EXECUTE AS OWNER\nAFTER INSERT AS RETURN",
    ],
    [
      "CREATE TRIGGER g ON dbo.old--audit the changes\r\nAFTER INSERT AS RETURN",
      "CREATE TRIGGER [dbo].[tr] ON [dbo].[t]--audit the changes\r\nAFTER INSERT AS RETURN",
    ],
    [
      "CREATE TRIGGER g ON dbo.old/* x */ AFTER INSERT AS RETURN",
      "CREATE TRIGGER [dbo].[tr] ON [dbo].[t]/* x */ AFTER INSERT AS RETURN",
    ],
    // an empty part
    [
      "CREATE TRIGGER g ON shop..old AFTER INSERT AS RETURN",
      "CREATE TRIGGER [dbo].[tr] ON [dbo].[t] AFTER INSERT AS RETURN",
    ],
    // no blank next to a quoted name
    [
      "create or alter trigger[g]ON[old] for update as return",
      "create or alter trigger[dbo].[tr]ON[dbo].[t] for update as return",
    ],
    [
      'CREATE TRIGGER "s"."g ""x""" ON "s"."a]b" AFTER DELETE AS RETURN',
      "CREATE TRIGGER [dbo].[tr] ON [dbo].[t] AFTER DELETE AS RETURN",
    ],
    // comments before and inside the head, blanks around the dot, CREATE OR ALTER as the server keeps it
    [
      "/* a */\r\n-- CREATE TRIGGER x ON y\r\nCREATE   TRIGGER g -- on z\r\n ON dbo . old WITH EXECUTE AS OWNER AFTER INSERT AS RETURN",
      "/* a */\r\n-- CREATE TRIGGER x ON y\r\nCREATE   TRIGGER [dbo].[tr] -- on z\r\n ON [dbo].[t] WITH EXECUTE AS OWNER AFTER INSERT AS RETURN",
    ],
  ])("%j", (text, expected) => {
    expect(named(text)).toBe(expected);
  });

  it("can't read a head after a nested block comment, or none", () => {
    expect(named("/* a /* nested */ b */ CREATE TRIGGER g ON t AFTER INSERT AS RETURN")).toBe(
      undefined,
    );
    expect(named("CREATE TRIGGER g AFTER INSERT AS RETURN")).toBe(undefined);
  });

  it("reads a head after many comments at once, and gives up at once", () => {
    const comments = "/* line */\n".repeat(30);
    const start = performance.now();
    expect(named(`${comments}CREATE TRIGGER [g] ON [t] AFTER INSERT AS RETURN`)).toBe(
      `${comments}CREATE TRIGGER [dbo].[tr] ON [dbo].[t] AFTER INSERT AS RETURN`,
    );
    expect(named(`${comments}CREATE TRIGGER [g]`)).toBe(undefined);
    expect(named(`CREATE TRIGGER g${" /* c */".repeat(30)} OF t`)).toBe(undefined);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

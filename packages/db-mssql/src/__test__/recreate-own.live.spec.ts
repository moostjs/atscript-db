import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { mssqlStringLiteral } from "../dialect";
import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import type { TMssqlDriver, TMssqlTransaction } from "../types";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectInSync, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// A rebuild ('recreate') keeps what somebody added to the table by hand:
// triggers (enabled, disabled, first for its event, one created with
// QUOTED_IDENTIFIER OFF), CHECK constraints (trusted, untrusted, disabled),
// indexes and a unique constraint, change tracking, made again on the new
// table in the rebuild's transaction. One that does not fit stops the
// rebuild and leaves the table as it was; a table under a security policy,
// with a masked column or a DENY, a ledger table, a trigger whose head
// can't be read, a login that can't see all of the table are refused. A comment glued to the table's name in a
// trigger's head stays a comment; inbound foreign keys keep their state.

const DB = "atscript_sk_recreate_own";
const T = `"ro_s"."ro_items"`;

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const sync = (type: string) => new SchemaSync(space).run([fx[type]], { onError: "silent" });
const errors = (result: { entries: Array<{ errors: string[] }> }) =>
  result.entries.flatMap((e) => e.errors).join("\n");

/** The `object_id` of `table`: the same one after a rebuild that did not happen. */
const objectId = async (table = T) =>
  (await driver.get<{ id: number }>(`SELECT OBJECT_ID(?) AS "id"`, [table]))!.id;

const triggers = () =>
  driver.all(
    `SELECT tr.name AS "name", tr.is_disabled AS "disabled", m.uses_quoted_identifier AS "quotedIdentifier", ` +
      `CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.trigger_events te WHERE te.object_id = tr.object_id AND te.is_first = 1) THEN 1 ELSE 0 END AS BIT) AS "first" ` +
      `FROM sys.triggers tr JOIN sys.sql_modules m ON m.object_id = tr.object_id ` +
      `WHERE tr.parent_id = OBJECT_ID(?) ORDER BY tr.name`,
    [T],
  );

const checks = () =>
  driver.all(
    `SELECT name AS "name", definition AS "definition", is_not_trusted AS "untrusted", is_disabled AS "disabled" ` +
      `FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(?) ORDER BY name`,
    [T],
  );

const columnsOf = (flag: string) =>
  `(SELECT STRING_AGG(CONCAT(c.name, CASE ic.is_descending_key WHEN 1 THEN ' DESC' ELSE '' END), ', ') ` +
  `WITHIN GROUP (ORDER BY ic.key_ordinal, ic.index_column_id) FROM sys.index_columns ic ` +
  `JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id ` +
  `WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ${flag})`;

const indexes = () =>
  driver.all(
    `SELECT i.name AS "name", i.is_unique AS "unique", i.is_unique_constraint AS "constraint", ` +
      `i.ignore_dup_key AS "ignoreDupKey", i.filter_definition AS "filter", ` +
      `${columnsOf("ic.key_ordinal > 0")} AS "keys", ${columnsOf("ic.is_included_column = 1")} AS "included" ` +
      `FROM sys.indexes i WHERE i.object_id = OBJECT_ID(?) AND i.type > 0 AND i.is_primary_key = 0 ORDER BY i.name`,
    [T],
  );

const codeType = async (table = T) =>
  (
    await driver.get<{ t: string }>(
      `SELECT TYPE_NAME(c.system_type_id) AS "t" FROM sys.columns c WHERE c.object_id = OBJECT_ID(?) AND c.name = N'code'`,
      [table],
    )
  )?.t;

/** Change tracking of the table: `TRACK_COLUMNS_UPDATED`, `undefined` when off. */
const tracking = async () =>
  (
    await driver.get<{ columns: boolean }>(
      `SELECT is_track_columns_updated_on AS "columns" FROM sys.change_tracking_tables WHERE object_id = OBJECT_ID(?)`,
      [T],
    )
  )?.columns;

const rowCount = async () =>
  (await driver.get<{ n: number }>(`SELECT COUNT(*) AS "n" FROM ${T}`))!.n;

/** Tables left from a rebuild. */
const leftovers = async () =>
  (
    await driver.all<{ name: string }>(
      `SELECT name AS "name" FROM sys.tables WHERE name LIKE N'ro\\_items\\_\\_tmp%' ESCAPE '\\'`,
    )
  ).map((r) => r.name);

/**
 * `driver` whose transactions read as the database user `user` (`EXECUTE AS
 * USER` around each `all` / `get`): a rebuild sees the catalog as that
 * user's login would.
 */
const readingAs = (user: string): TMssqlDriver => {
  const as = (sql: string) => `EXECUTE AS USER = N'${user}'; ${sql}; REVERT`;
  return {
    run: (sql, params) => driver.run(sql, params),
    all: (sql, params) => driver.all(sql, params),
    get: (sql, params) => driver.get(sql, params),
    exec: (sql) => driver.exec(sql),
    begin: async (isolation) => {
      const tx = await driver.begin(isolation);
      return {
        isolation: tx.isolation,
        get ended() {
          return tx.ended;
        },
        run: (sql, params) => tx.run(sql, params),
        all: (sql, params) => tx.all(as(sql), params),
        get: (sql, params) => tx.get(as(sql), params),
        exec: (sql) => tx.exec(sql),
        commit: () => tx.commit(),
        rollback: () => tx.rollback(),
      } as TMssqlTransaction;
    },
    serverInfo: () => driver.serverInfo(),
    knownServerInfo: () => driver.knownServerInfo(),
    close: async () => undefined,
  } as TMssqlDriver;
};

/** `sql` run as a batch created with QUOTED_IDENTIFIER OFF. */
const quotedOff = (sql: string) =>
  `EXEC sp_executesql N'SET QUOTED_IDENTIFIER OFF; EXEC sp_executesql @text', N'@text NVARCHAR(MAX)', @text = ${mssqlStringLiteral(sql)}`;

const OWN_TRIGGERS = [
  { name: "ro_keep", disabled: true, quotedIdentifier: true, first: false },
  { name: "ro_no_insert", disabled: false, quotedIdentifier: true, first: true },
  { name: "ro_quoted", disabled: false, quotedIdentifier: false, first: false },
];

const OWN_CHECKS = [
  { name: "ck_ro_name", definition: "([name]<>N'')", untrusted: true, disabled: false },
  { name: "ck_ro_qty", definition: "([qty]>=(0))", untrusted: false, disabled: false },
  { name: "ck_ro_qty_cap", definition: "([qty]<(1000))", untrusted: true, disabled: true },
];

const OWN_INDEXES = [
  {
    name: "ix_ro_name",
    unique: false,
    constraint: false,
    ignoreDupKey: false,
    filter: "([qty]>(0))",
    keys: "name DESC",
    included: "qty",
  },
  {
    name: "uq_ro_name",
    unique: true,
    constraint: true,
    ignoreDupKey: false,
    filter: null,
    keys: "name",
    included: null,
  },
  {
    name: "ux_ro_qty",
    unique: true,
    constraint: false,
    ignoreDupKey: true,
    filter: null,
    keys: "qty, id",
    included: null,
  },
];

/** The table's triggers, CHECKs and indexes as read back, and as they were made by hand. */
const ownObjects = async () => [await triggers(), await checks(), await indexes()];
const OWN = [OWN_TRIGGERS, OWN_CHECKS, OWN_INDEXES];

describe.skipIf(!reachable)("[mssql live] a rebuild keeps what was added by hand", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/recreate-own.as");
    ({ driver, space } = await openMssqlSpace(DB));
    expect((await sync("RoItemV1")).status).toBe("synced");
    await driver.exec(
      `INSERT INTO ${T} ("id", "name", "qty", "note", "code") VALUES (1, N'a', 1, N'x', 1), (2, N'b', 2, NULL, 2), (3, N'c', 0, N'y', NULL)`,
    );
    // refuses every INSERT: fired by the copy, it would stop the rebuild
    await driver.exec(
      `CREATE TRIGGER ro_s.ro_no_insert ON ro_s.ro_items AFTER INSERT AS BEGIN THROW 50000, 'no inserts', 1; END`,
    );
    // renamed: its text keeps the name it was made with
    await driver.exec(
      `CREATE TRIGGER ro_s.ro_keep_was ON ro_s.ro_items AFTER DELETE AS BEGIN THROW 50000, 'rows stay', 1; END`,
    );
    await driver.exec(`EXEC sp_rename N'ro_s.ro_keep_was', N'ro_keep'`);
    // "-" is a string only with QUOTED_IDENTIFIER OFF
    await driver.exec(
      quotedOff(
        `CREATE TRIGGER ro_s.ro_quoted ON ro_s.ro_items AFTER UPDATE AS BEGIN IF EXISTS (SELECT 1 FROM inserted WHERE name = "-") THROW 50000, "no dash", 1; END`,
      ),
    );
    await driver.exec(
      `EXEC sp_settriggerorder @triggername = N'ro_s.ro_no_insert', @order = N'First', @stmttype = N'INSERT'`,
    );
    await driver.exec(`DISABLE TRIGGER ro_s.ro_keep ON ro_s.ro_items`);
    await driver.exec(`ALTER TABLE ${T} ADD CONSTRAINT ck_ro_qty CHECK (qty >= 0)`);
    await driver.exec(
      `ALTER TABLE ${T} WITH NOCHECK ADD CONSTRAINT ck_ro_name CHECK (name <> N'')`,
    );
    await driver.exec(`ALTER TABLE ${T} ADD CONSTRAINT ck_ro_qty_cap CHECK (qty < 1000)`);
    await driver.exec(`ALTER TABLE ${T} NOCHECK CONSTRAINT ck_ro_qty_cap`);
    await driver.exec(`CREATE INDEX ix_ro_name ON ${T} (name DESC) INCLUDE (qty) WHERE qty > 0`);
    await driver.exec(`ALTER TABLE ${T} ADD CONSTRAINT uq_ro_name UNIQUE (name)`);
    await driver.exec(`CREATE UNIQUE INDEX ux_ro_qty ON ${T} (qty, id) WITH (IGNORE_DUP_KEY = ON)`);
    await driver.exec(
      `ALTER DATABASE [${DB}] SET CHANGE_TRACKING = ON (CHANGE_RETENTION = 1 DAYS, AUTO_CLEANUP = ON)`,
    );
    await driver.exec(`ALTER TABLE ${T} ENABLE CHANGE_TRACKING WITH (TRACK_COLUMNS_UPDATED = ON)`);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("makes the triggers, CHECKs and indexes again on the new table, as they were", async () => {
    expect(await ownObjects()).toEqual(OWN);
    expect(await tracking()).toBe(true);
    const before = await objectId();
    const result = await sync("RoItemV2");
    expect([result.status, errors(result), result.entries[0]!.recreated]).toEqual([
      "synced",
      "",
      true,
    ]);
    expect(await objectId()).not.toBe(before);
    expect(await codeType()).toBe("float");
    expect(await rowCount()).toBe(3);
    expect(await leftovers()).toEqual([]);
    expect(await ownObjects()).toEqual(OWN);
    expect(await tracking()).toBe(true);
    // they work
    await expect(
      driver.exec(`INSERT INTO ${T} ("id", "name", "qty") VALUES (9, N'z', 1)`),
    ).rejects.toThrow("no inserts");
    await expect(driver.exec(`UPDATE ${T} SET "name" = N'-' WHERE "id" = 1`)).rejects.toThrow(
      "no dash",
    );
    await expect(driver.exec(`UPDATE ${T} SET "qty" = -1 WHERE "id" = 1`)).rejects.toThrow(
      /ck_ro_qty/,
    );
    await expectInSync(space, [fx.RoItemV2]);
  });

  it("an object that does not fit stops the rebuild and leaves the table as it was", async () => {
    const before = await objectId();
    const unchanged = async () => {
      expect(await objectId()).toBe(before);
      expect(await codeType()).toBe("float");
      expect(await rowCount()).toBe(3);
      expect(await leftovers()).toEqual([]);
      expect(await triggers()).toEqual(OWN_TRIGGERS);
    };

    // an index over the column the model drops
    await driver.exec(`CREATE INDEX ix_ro_note ON ${T} (note)`);
    let result = await sync("RoItemV3");
    expect(result.status).toBe("failed");
    expect(errors(result)).toContain(
      `The index "ix_ro_note" of "ro_items" is not in the model and does not fit the new table`,
    );
    await unchanged();
    expect((await indexes()).map((i: any) => i.name)).toContain("ix_ro_note");
    await driver.exec(`DROP INDEX ix_ro_note ON ${T}`);

    // a trigger that reads it
    await driver.exec(
      `CREATE TRIGGER ro_s.ro_note ON ro_s.ro_items AFTER UPDATE AS BEGIN DECLARE @n NVARCHAR(50); SELECT @n = note FROM inserted; END`,
    );
    result = await sync("RoItemV3");
    expect(result.status).toBe("failed");
    expect(errors(result)).toMatch(
      /The trigger "ro_note" of "ro_items" is not in the model and does not fit the new table: .*note/,
    );
    await driver.exec(`DROP TRIGGER ro_s.ro_note`);
    await unchanged();
  });

  it("a table under a security policy, or with a masked column, is refused, unchanged", async () => {
    await driver.exec(
      `EXEC(N'CREATE FUNCTION ro_s.ro_visible(@id INT) RETURNS TABLE WITH SCHEMABINDING AS RETURN SELECT 1 AS ok WHERE @id > 0')`,
    );
    await driver.exec(
      `CREATE SECURITY POLICY ro_s.ro_policy ADD FILTER PREDICATE ro_s.ro_visible(id) ON ro_s.ro_items WITH (STATE = ON)`,
    );
    const before = await objectId();
    const result = await sync("RoItemV3");
    expect(result.status).toBe("failed");
    expect(errors(result)).toContain(
      `"ro_items" is under the security policy "ro_s.ro_policy" (row-level security), which a new table would not be`,
    );
    expect(await objectId()).toBe(before);
    expect(await codeType()).toBe("float");
    expect(await leftovers()).toEqual([]);

    await driver.exec(`DROP SECURITY POLICY ro_s.ro_policy`);

    // a masked column
    await driver.exec(
      `ALTER TABLE ${T} ALTER COLUMN "note" ADD MASKED WITH (FUNCTION = 'default()')`,
    );
    const masked = await sync("RoItemV3");
    expect(masked.status).toBe("failed");
    expect(errors(masked)).toContain(
      `"ro_items" has the masked columns "note" (dynamic data masking), which a new table would not have`,
    );
    expect(await objectId()).toBe(before);
    await driver.exec(`ALTER TABLE ${T} ALTER COLUMN "note" DROP MASKED`);

    // without them, the rebuild goes on
    const done = await sync("RoItemV3");
    expect([done.status, errors(done)]).toEqual(["synced", ""]);
    expect(await codeType()).toBe("nvarchar");
    expect(await rowCount()).toBe(3);
    expect(await triggers()).toEqual(OWN_TRIGGERS);
    expect(await indexes()).toEqual(OWN_INDEXES);
    expect(await tracking()).toBe(true);
    await expectInSync(space, [fx.RoItemV3]);
  });

  describe("its own tables", () => {
    const M = `"dbo"."ro_more"`;

    beforeAll(async () => {
      expect((await sync("RoMoreV1")).status).toBe("synced");
      await driver.exec(`INSERT INTO ${M} ("id", "qty", "code") VALUES (1, 1, 1), (2, 2, NULL)`);
    });

    it("a DENY on it or a column is refused, unchanged", async () => {
      await driver.exec(`CREATE USER ro_reader WITHOUT LOGIN`);
      await driver.exec(`DENY SELECT ON ${M} ("code") TO ro_reader`);
      await driver.exec(`DENY DELETE ON ${M} TO ro_reader`);
      const before = await objectId(M);
      const result = await sync("RoMoreV2");
      expect(result.status).toBe("failed");
      expect(errors(result)).toContain(
        `"ro_more" has DENY DELETE to "ro_reader", DENY SELECT on "code" to "ro_reader", which a rebuilt table would not have: what is denied would be allowed. Revoke them, sync, and deny them again.`,
      );
      expect(await objectId(M)).toBe(before);
      expect(await codeType(M)).toBe("int");
      await driver.exec(`REVOKE SELECT ON ${M} ("code") FROM ro_reader`);
      await driver.exec(`REVOKE DELETE ON ${M} FROM ro_reader`);
    });

    it("a login without VIEW DEFINITION (db_ddladmin, db_datareader, db_datawriter) is refused, unchanged: it would not see a DENY", async () => {
      await driver.exec(`CREATE USER ro_ddl WITHOUT LOGIN`);
      for (const role of ["db_ddladmin", "db_datareader", "db_datawriter"]) {
        await driver.exec(`ALTER ROLE ${role} ADD MEMBER ro_ddl`);
      }
      await driver.exec(`CREATE USER ro_denied WITHOUT LOGIN`);
      await driver.exec(`DENY DELETE ON ${M} TO ro_denied`);
      const asDdl = new DbSpace(() => new MssqlAdapter(readingAs("ro_ddl")));
      const syncAsDdl = () => new SchemaSync(asDdl).run([fx.RoMoreV2], { onError: "silent" });
      const before = await objectId(M);
      const refused = await syncAsDdl();
      expect(refused.status).toBe("failed");
      expect(errors(refused)).toContain(
        `The login can't see all of "ro_more" (it has no VIEW DEFINITION on it), so a rebuild can't tell what the new table must keep: a DENY, a trigger's text. Grant its user VIEW DEFINITION on the table, its schema or the database, and sync again.`,
      );
      expect(await objectId(M)).toBe(before);
      // granted, it sees the DENY
      await driver.exec(`GRANT VIEW DEFINITION TO ro_ddl`);
      const seen = await syncAsDdl();
      expect(errors(seen)).toContain(
        `"ro_more" has DENY DELETE to "ro_denied", which a rebuilt table`,
      );
      expect(await objectId(M)).toBe(before);
      expect(await codeType(M)).toBe("int");
      await driver.exec(`REVOKE VIEW DEFINITION FROM ro_ddl`);
      await driver.exec(`REVOKE DELETE ON ${M} FROM ro_denied`);
    });

    it("a trigger whose head can't be read is refused, unchanged", async () => {
      await driver.exec(
        `/* a /* nested */ comment */ CREATE TRIGGER ro_nested ON ro_more AFTER INSERT AS BEGIN SET NOCOUNT ON; END`,
      );
      const before = await objectId(M);
      const result = await sync("RoMoreV2");
      expect(result.status).toBe("failed");
      expect(errors(result)).toContain(
        `The trigger "ro_nested" of "ro_more" is not in the model, and the head of its text (CREATE TRIGGER <name> ON <table>) can't be read to name the table as it is now`,
      );
      expect(await objectId(M)).toBe(before);
      await driver.exec(`DROP TRIGGER ro_nested`);
    });

    it("keeps comments glued to the table's name in a trigger's head, and the state of inbound foreign keys", async () => {
      // the comment hides the option: the trigger runs as its caller
      await driver.exec(
        `CREATE TRIGGER ro_glued ON dbo.ro_more--was: WITH EXECUTE AS OWNER\nAFTER INSERT AS BEGIN SET NOCOUNT ON; END`,
      );
      await driver.exec(
        `CREATE TRIGGER ro_block ON dbo.ro_more/* audit */ AFTER UPDATE AS BEGIN SET NOCOUNT ON; END`,
      );
      await driver.exec(
        `CREATE TRIGGER ro_dots ON ${DB}..ro_more AFTER DELETE AS BEGIN SET NOCOUNT ON; END`,
      );
      // an orphan row under each: neither key could be checked again
      for (const child of ["ro_untrusted", "ro_off"]) {
        await driver.exec(`CREATE TABLE ${child} ("id" INT PRIMARY KEY, "moreId" INT NULL)`);
        await driver.exec(`INSERT INTO ${child} VALUES (1, 99)`);
        await driver.exec(
          `ALTER TABLE ${child} WITH NOCHECK ADD CONSTRAINT fk_${child} FOREIGN KEY ("moreId") REFERENCES ${M} ("id")`,
        );
      }
      await driver.exec(`ALTER TABLE ro_off NOCHECK CONSTRAINT fk_ro_off`);
      const heads = () =>
        driver.all(
          `SELECT tr.name AS "name", m.execute_as_principal_id AS "executeAs", ` +
            `CAST(CASE WHEN m.definition LIKE N'%--was: WITH EXECUTE AS OWNER%' OR m.definition LIKE N'%/* audit */%' THEN 1 ELSE 0 END AS BIT) AS "comment" ` +
            `FROM sys.triggers tr JOIN sys.sql_modules m ON m.object_id = tr.object_id ` +
            `WHERE tr.parent_id = OBJECT_ID(?) ORDER BY tr.name`,
          [M],
        );
      const fks = () =>
        driver.all(
          `SELECT name AS "name", is_disabled AS "disabled", is_not_trusted AS "untrusted" ` +
            `FROM sys.foreign_keys WHERE referenced_object_id = OBJECT_ID(?) ORDER BY name`,
          [M],
        );
      const HEADS = [
        { name: "ro_block", executeAs: null, comment: true },
        { name: "ro_dots", executeAs: null, comment: false },
        { name: "ro_glued", executeAs: null, comment: true },
      ];
      const FKS = [
        { name: "fk_ro_off", disabled: true, untrusted: true },
        { name: "fk_ro_untrusted", disabled: false, untrusted: true },
      ];
      expect([await heads(), await fks()]).toEqual([HEADS, FKS]);
      const before = await objectId(M);
      const result = await sync("RoMoreV2");
      expect([result.status, errors(result), result.entries[0]!.recreated]).toEqual([
        "synced",
        "",
        true,
      ]);
      expect(await objectId(M)).not.toBe(before);
      expect(await codeType(M)).toBe("float");
      expect([await heads(), await fks()]).toEqual([HEADS, FKS]);
      await expectInSync(space, [fx.RoMoreV2]);
    });

    it("a ledger table is refused, unchanged", async () => {
      await driver.exec(
        `CREATE TABLE ro_ledger ("id" INT NOT NULL CONSTRAINT "PK_ro_ledger" PRIMARY KEY, "qty" INT NOT NULL, "code" INT NULL) WITH (LEDGER = ON (APPEND_ONLY = ON))`,
      );
      await driver.exec(`INSERT INTO ro_ledger ("id", "qty", "code") VALUES (1, 1, 1)`);
      const result = await sync("RoLedger");
      expect(result.status).toBe("failed");
      expect(errors(result)).toContain(
        `"ro_ledger" is a ledger table (APPEND_ONLY_LEDGER_TABLE), which a rebuilt table would not be, and a table can't become one later. Change its columns by hand.`,
      );
      const ledger = await driver.get<{ ledger: number }>(
        `SELECT ledger_type AS "ledger" FROM sys.tables WHERE object_id = OBJECT_ID(N'ro_ledger')`,
      );
      expect(ledger).toEqual({ ledger: 3 });
    });
  });
});

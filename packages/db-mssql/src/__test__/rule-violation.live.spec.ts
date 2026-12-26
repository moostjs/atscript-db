import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// A rule of the database refuses a write: a trigger's THROW, its RAISERROR
// and ROLLBACK, a CHECK. RULE_VIOLATION with the rule's own text, nothing
// written; inside a transaction too, which the trigger's refusal ends on the
// server: what comes after it in that transaction fails the same way.

const DB = "atscript_rv_rule_violation";

const reachable = await mssqlReachable();

let driver: MssqlDriver;
let space: DbSpace;
let t: any;

/** The rows as `[id, qty]`, by id. */
const rows = async () =>
  ((await t.findMany({ filter: {}, controls: { $sort: { id: 1 } } })) as any[]).map((r) => [
    r.id,
    r.qty,
  ]);

const NEGATIVE = { code: "RULE_VIOLATION", message: "rv:negative" };

/** `rv_catch`: a trigger whose CATCH runs `handler` after a THROW of `rv:caught` (3616). */
const catching = (handler: string) =>
  `CREATE OR ALTER TRIGGER rv_catch ON rv_items AFTER INSERT AS BEGIN SET NOCOUNT ON; ` +
  `BEGIN TRY IF EXISTS (SELECT 1 FROM inserted WHERE qty > 100) THROW 50001, 'rv:caught', 1; END TRY ` +
  `BEGIN CATCH ${handler} END CATCH END`;

describe.skipIf(!reachable)("[mssql live] RULE_VIOLATION", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx = await import("./fixtures/rule-violation.as");
    ({ driver, space } = await openMssqlSpace(DB));
    t = space.getTable(fx.RvItem as any);
    await t.ensureTable();
    await driver.exec(`ALTER TABLE rv_items ADD CONSTRAINT short_name CHECK (LEN(name) < 9)`);
    await driver.exec(
      `CREATE TRIGGER rv_rule ON rv_items AFTER INSERT, UPDATE AS BEGIN SET NOCOUNT ON; ` +
        `IF EXISTS (SELECT 1 FROM inserted WHERE qty < 0) THROW 50000, 'rv:negative', 1; END`,
    );
    await driver.exec(
      `CREATE TRIGGER rv_keep ON rv_items AFTER DELETE AS BEGIN RAISERROR('rows stay', 16, 1); ROLLBACK TRANSACTION; END`,
    );
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    await driver.exec(`DISABLE TRIGGER rv_keep ON rv_items`);
    await driver.exec(`DELETE FROM rv_items`);
    await driver.exec(`ENABLE TRIGGER rv_keep ON rv_items`);
    await t.insertOne({ id: 1, qty: 5, name: "a" });
  });

  it("a trigger's THROW: its own text; nothing written", async () => {
    for (const write of [
      () => t.insertOne({ id: 2, qty: -1 }),
      () =>
        t.insertMany([
          { id: 3, qty: 1 },
          { id: 4, qty: -1 },
        ]),
      () => t.updateOne({ id: 1, qty: -1 }),
      () => t.replaceOne({ id: 1, qty: -1 }),
    ]) {
      const error = await caught(write());
      expect(error).toMatchObject(NEGATIVE);
      expect(error.errors).toEqual([{ path: "", message: "rv:negative" }]);
      expect(error.cause).toMatchObject({ number: 50000 });
      expect(await rows()).toEqual([[1, 5]]);
    }
  });

  it("a trigger's RAISERROR and ROLLBACK: its own text, not SQL Server's 3609", async () => {
    const error = await caught(t.deleteOne(1));
    expect(error).toMatchObject({ code: "RULE_VIOLATION", message: "rows stay" });
    expect(await rows()).toEqual([[1, 5]]);
  });

  it("a CHECK: the server's text and the constraint's name", async () => {
    for (const write of [
      () => t.insertOne({ id: 2, qty: 1, name: "much too long" }),
      () => t.updateOne({ id: 1, name: "much too long" }),
    ]) {
      const error = await caught(write());
      expect(error.code).toBe("RULE_VIOLATION");
      expect(error.errors).toEqual([
        {
          path: "",
          message: expect.stringContaining('CHECK constraint "short_name"'),
          params: { constraint: "short_name" },
        },
      ]);
      expect(error.cause).toMatchObject({ number: 547 });
    }
    expect(await rows()).toEqual([[1, 5]]);
  });

  it("inside a transaction: RULE_VIOLATION, nothing of the transaction written", async () => {
    const error = await caught(
      t.getAdapter().withTransaction(async () => {
        await t.insertOne({ id: 10, qty: 1 });
        await t.insertOne({ id: 11, qty: -1 });
      }),
    );
    expect(error).toMatchObject(NEGATIVE);
    expect(await rows()).toEqual([[1, 5]]);
    await t.insertOne({ id: 12, qty: 1 });
    expect(await rows()).toEqual([
      [1, 5],
      [12, 1],
    ]);
  });

  it("writes started together with one a trigger refuses: each answers RULE_VIOLATION, none is stored", async () => {
    let settled: PromiseSettledResult<unknown>[] = [];
    const error = await caught(
      t.getAdapter().withTransaction(async () => {
        settled = await Promise.allSettled([
          t.insertOne({ id: 10, qty: -1 }),
          t.insertOne({ id: 11, qty: 1 }),
          t.updateOne({ id: 1, qty: 9 }),
        ]);
      }),
    );
    expect(error).toMatchObject(NEGATIVE);
    expect(settled.map((s) => s.status === "rejected" && (s.reason as any).code)).toEqual([
      "RULE_VIOLATION",
      "RULE_VIOLATION",
      "RULE_VIOLATION",
    ]);
    expect(await rows()).toEqual([[1, 5]]);
  });

  // WHY: the trigger's refusal ends the transaction on the server; a caught refusal surfaced again
  // at the next statement or at COMMIT as the driver's error.
  it("caught and gone on: the next statement, or the COMMIT, fails with RULE_VIOLATION", async () => {
    const refuse = async () => {
      await t.insertOne({ id: 10, qty: 1 });
      expect(await caught(t.insertOne({ id: 11, qty: -1 }))).toMatchObject(NEGATIVE);
    };
    const next = await caught(
      t.getAdapter().withTransaction(async () => {
        await refuse();
        await t.insertOne({ id: 12, qty: 1 });
      }),
    );
    expect(next).toMatchObject(NEGATIVE);
    const commit = await caught(t.getAdapter().withTransaction(refuse));
    expect(commit).toMatchObject(NEGATIVE);
    expect(await rows()).toEqual([[1, 5]]);

    // a CHECK refuses its statement only: the transaction goes on
    await t.getAdapter().withTransaction(async () => {
      await t.insertOne({ id: 20, qty: 1 });
      await caught(t.insertOne({ id: 21, qty: 1, name: "much too long" }));
    });
    expect(await rows()).toEqual([
      [1, 5],
      [20, 1],
    ]);
  });

  // A limit of SQL Server: an AFTER trigger's RAISERROR does not undo the statement.
  it("a trigger's RAISERROR alone: RULE_VIOLATION, but SQL Server keeps the row", async () => {
    await driver.exec(
      `CREATE TRIGGER rv_raise ON rv_items AFTER INSERT AS BEGIN SET NOCOUNT ON; ` +
        `IF EXISTS (SELECT 1 FROM inserted WHERE qty > 100) RAISERROR('rv:big', 16, 1); END`,
    );
    try {
      const error = await caught(t.insertOne({ id: 2, qty: 101 }));
      expect(error).toMatchObject({ code: "RULE_VIOLATION", message: "rv:big" });
      expect(await rows()).toEqual([
        [1, 5],
        [2, 101],
      ]);
    } finally {
      await driver.exec(`DROP TRIGGER rv_raise`);
    }
  });

  // 3616: an error in a trigger dooms the transaction; its CATCH raises it again, or swallows it
  it("a trigger's CATCH that raises again (3616): its own text, the transaction ended there", async () => {
    await driver.exec(
      catching(`DECLARE @m NVARCHAR(200) = ERROR_MESSAGE(); RAISERROR(@m, 16, 1);`),
    );
    try {
      const CAUGHT = { code: "RULE_VIOLATION", message: "rv:caught" };
      const error = await caught(t.insertOne({ id: 2, qty: 101 }));
      expect(error).toMatchObject(CAUGHT);
      expect(error.cause).toMatchObject({ number: 50000 });
      expect(await rows()).toEqual([[1, 5]]);
      const commit = await caught(
        t.getAdapter().withTransaction(async () => {
          await t.insertOne({ id: 10, qty: 1 });
          expect(await caught(t.insertOne({ id: 11, qty: 101 }))).toMatchObject(CAUGHT);
          expect(await caught(t.insertOne({ id: 12, qty: 1 }))).toMatchObject(CAUGHT);
        }),
      );
      expect(commit).toMatchObject(CAUGHT);
      expect(await rows()).toEqual([[1, 5]]);

      // swallowed: SQL Server's own text
      await driver.exec(catching(`DECLARE @x INT = 1;`));
      const swallowed = await caught(t.insertOne({ id: 2, qty: 101 }));
      expect(swallowed).toMatchObject({
        code: "RULE_VIOLATION",
        message: expect.stringContaining("An error was raised during trigger execution"),
      });
      expect(swallowed.cause).toMatchObject({ number: 3616 });
      expect(await rows()).toEqual([[1, 5]]);
    } finally {
      await driver.exec(`DROP TRIGGER rv_catch`);
    }
  });
});

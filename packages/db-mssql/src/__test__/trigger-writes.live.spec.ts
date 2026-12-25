import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Triggers added by hand to a table with an identity. An insert reads the
// keys it generated back (an OUTPUT without INTO is refused on a table with
// an enabled trigger, 334), and a write counts its own rows only: without
// SET NOCOUNT ON, the statements of a trigger (and of the trigger it fires
// in turn) report their counts too; a trigger's SELECT returns its rows
// before the statement's own.

const DB = "atscript_sk_trigger_writes";

const reachable = await mssqlReachable();

let driver: MssqlDriver;
let space: DbSpace;
let t: any;

/** `[qty, version]` of the row `id`. */
const row = async (id: number) => {
  const found = await t.findById(id);
  return found && [found.qty, found.version];
};

/**
 * `tw_count`, on every write of `tw_items`: two audit inserts, one of the
 * row count, and an update of none. `tw_audit`'s own trigger (nested) adds
 * three rows more, never with NOCOUNT.
 */
const countingTrigger = (nocount: boolean) =>
  `CREATE OR ALTER TRIGGER tw_count ON tw_items AFTER INSERT, UPDATE, DELETE AS BEGIN ` +
  (nocount ? "SET NOCOUNT ON; " : "") +
  `INSERT INTO tw_audit (what) SELECT N'new' FROM inserted UNION ALL SELECT N'old' FROM deleted; ` +
  `INSERT INTO tw_audit (what) VALUES (N'a'), (N'b'); ` +
  `UPDATE tw_audit SET what = what WHERE 1 = 0; END`;

describe.skipIf(!reachable)("[mssql live] an identity table under triggers", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx = await import("./fixtures/trigger-writes.as");
    ({ driver, space } = await openMssqlSpace(DB));
    t = space.getTable(fx.TwItem as any);
    await t.ensureTable();
    await driver.exec(`CREATE TABLE tw_audit (id INT IDENTITY PRIMARY KEY, what NVARCHAR(10))`);
    await driver.exec(`CREATE TABLE tw_audit2 (id INT IDENTITY PRIMARY KEY, n INT)`);
    await driver.exec(
      `CREATE TRIGGER tw_nested ON tw_audit AFTER INSERT AS INSERT INTO tw_audit2 (n) VALUES (1), (2), (3)`,
    );
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  describe.each([
    ["without SET NOCOUNT ON", false],
    ["with SET NOCOUNT ON", true],
  ])("a trigger %s", (_, nocount) => {
    beforeEach(async () => {
      await driver.exec(countingTrigger(nocount));
      await t.deleteMany({});
    });

    it("inserts read their generated keys back, in the rows' order", async () => {
      const one = await t.insertOne({ qty: 1 });
      expect(await row(one.insertedId)).toEqual([1, 0]);

      const many = await t.insertMany([{ qty: 2 }, { qty: 3 }, { qty: 4 }]);
      expect(many.insertedCount).toBe(3);
      for (const [i, id] of many.insertedIds.entries()) expect(await row(id)).toEqual([2 + i, 0]);

      // an explicit id, then a generated one
      const mixed = await t.insertMany([{ id: 1000, qty: 5 }, { qty: 6 }]);
      expect(mixed.insertedIds[0]).toBe(1000);
      expect(await row(mixed.insertedIds[1])).toEqual([6, 0]);

      // past the 1,000 rows of one statement
      const wide = await t.insertMany(Array.from({ length: 1200 }, (_, i) => ({ qty: i })));
      const qtyById = new Map(
        (await driver.all<{ id: number; qty: number }>(`SELECT "id", "qty" FROM tw_items`)).map(
          (r) => [r.id, r.qty],
        ),
      );
      expect(wide.insertedIds.map((id: number) => qtyById.get(id))).toEqual(
        Array.from({ length: 1200 }, (_, i) => i),
      );

      // conflict-ignoring: the repeated id is skipped, the other row's key read back
      const ignored = await t.insertMany([{ id: 1000, qty: 9 }, { qty: 7 }], {
        onConflict: "ignore",
      });
      expect(ignored.insertedCount).toBe(1);
      expect(await row(ignored.insertedIds[0])).toEqual([7, 0]);
      expect(await row(1000)).toEqual([5, 0]);
    });

    it("an update or delete of a missing row writes 0 rows; of an existing one, its own count", async () => {
      const {
        insertedIds: [a, b],
      } = await t.insertMany([{ qty: 1 }, { qty: 2 }]);
      expect(await t.updateOne({ id: 999_999, qty: 9 })).toMatchObject({ matchedCount: 0 });
      expect(await t.replaceOne({ id: 999_999, qty: 9 })).toMatchObject({ matchedCount: 0 });
      expect(await t.deleteOne(999_999)).toMatchObject({ deletedCount: 0 });
      expect(await t.updateOne({ id: a, qty: 10 })).toMatchObject({
        matchedCount: 1,
        modifiedCount: 1,
      });
      expect(await t.updateMany({ qty: { $gte: 0 } }, { note: "n" })).toMatchObject({
        matchedCount: 2,
      });
      // a bounded write (TOP (n) CTE)
      expect(await t.updateMany({}, { note: "m" }, { limit: 1, sort: { id: 1 } })).toMatchObject({
        matchedCount: 1,
      });
      expect(await t.deleteMany({ qty: 999 })).toMatchObject({ deletedCount: 0 });
      expect(await t.deleteOne(a)).toMatchObject({ deletedCount: 1 });
      // in a transaction, at a level whose prefix runs before each statement
      await t.getAdapter().withTransaction(
        async () => {
          expect(await t.updateOne({ id: a, qty: 9 })).toMatchObject({ matchedCount: 0 });
          expect(await t.deleteOne(a)).toMatchObject({ deletedCount: 0 });
          expect(await t.updateOne({ id: b, qty: 20 })).toMatchObject({ matchedCount: 1 });
        },
        { isolation: "repeatable read" },
      );
      expect(await t.deleteMany({})).toMatchObject({ deletedCount: 1 });
    });

    it("a version check sees the update's own count", async () => {
      const { insertedId: id } = await t.insertOne({ qty: 1 });
      expect(await t.updateOne({ id, qty: 2, $cas: { version: 0 } })).toMatchObject({
        matchedCount: 1,
      });
      expect(await row(id)).toEqual([2, 1]);
      expect(await t.updateOne({ id, qty: 3, $cas: { version: 0 } })).toMatchObject({
        matchedCount: 0,
      });
      expect(await row(id)).toEqual([2, 1]);
    });
  });

  it("a trigger that returns rows: an insert reads its own keys, once, and a write counts its own rows", async () => {
    await driver.exec(
      `CREATE OR ALTER TRIGGER tw_count ON tw_items AFTER INSERT, UPDATE AS SELECT N'hello' AS msg`,
    );
    await t.deleteMany({});
    const one = await t.insertOne({ qty: 1 });
    expect(await row(one.insertedId)).toEqual([1, 0]);
    // the ordered insert of generated keys
    const many = await t.insertMany([{ qty: 2 }, { qty: 3 }]);
    for (const [i, id] of many.insertedIds.entries()) expect(await row(id)).toEqual([2 + i, 0]);
    // an explicit id (IDENTITY_INSERT), then a generated one
    const mixed = await t.insertMany([{ id: 2000, qty: 4 }, { qty: 5 }]);
    expect(mixed.insertedIds[0]).toBe(2000);
    expect(await row(mixed.insertedIds[1])).toEqual([5, 0]);
    expect(await t.updateOne({ id: one.insertedId, qty: 9 })).toMatchObject({
      matchedCount: 1,
      modifiedCount: 1,
    });
    expect(await t.count()).toBe(5);
  });
});

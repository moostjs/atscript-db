import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// A type change keeps every stored value or fails as a whole: a fraction
// going to an integer and a number other than 0 / 1 going to a boolean are
// refused (as on PostgreSQL); a required column's fallback is written in the
// new type; a float becomes the text that reads back as the same number.

const DB = "atscript_p2_conversions";
const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const sync = (type: string) => new SchemaSync(space).run([fx[type]], { onError: "silent" });
const errorsOf = (result: Awaited<ReturnType<typeof sync>>) =>
  [result.status, ...result.entries.flatMap((e) => e.errors)].join(" | ");
const typeOf = async (table: string, column: string) =>
  (
    await driver.get<{ t: string }>(
      `SELECT TYPE_NAME(system_type_id) AS "t" FROM sys.columns WHERE object_id = OBJECT_ID(?) AND name = ?`,
      [table, column],
    )
  )?.t;

describe.skipIf(!reachable)("[mssql live] type changes over stored values", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/conversions.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  // WHY: SQL Server cuts a fraction going to an integer and turns any number but 0 into 1 going to
  // BIT: 1.7 became 1 and 2 became true, silently.
  it("refuses a change that would alter a stored value, and makes it once the values fit", async () => {
    expectSynced(await sync("CvNumV1"));
    await driver.exec(
      `INSERT INTO "cv_nums" ("qty", "n", "price") VALUES (1.7, 2, 3.5), (-2, 0, 4)`,
    );
    expect(errorsOf(await sync("CvNumV2"))).toMatch(
      /failed \| .*Column "qty" holds a value with a fraction, which INT would cut/,
    );
    expect(await typeOf("cv_nums", "qty")).toBe("float");
    expect(
      (await driver.get<{ qty: number }>(`SELECT "qty" FROM "cv_nums" WHERE "id" = 1`))!.qty,
    ).toBe(1.7);

    await driver.exec(`UPDATE "cv_nums" SET "qty" = 2 WHERE "id" = 1`);
    expect(errorsOf(await sync("CvNumV2"))).toMatch(
      /Column "n" holds a number other than 0 and 1, which BIT would turn into 1/,
    );
    await driver.exec(`UPDATE "cv_nums" SET "n" = 1 WHERE "id" = 1`);
    expect(errorsOf(await sync("CvNumV2"))).toMatch(/Column "price" holds a value with a fraction/);
    await driver.exec(`UPDATE "cv_nums" SET "price" = 3 WHERE "id" = 1`);
    expectSynced(await sync("CvNumV2"));
    const rows = await space.getTable(fx.CvNumV2).findMany({ controls: { $sort: { id: 1 } } });
    expect(rows).toEqual([
      { id: 1, qty: 2, n: true, price: 3 },
      { id: 2, qty: -2, n: false, price: 4 },
    ]);
  });

  it("refuses it in a rebuilt table too, which stays as it was", async () => {
    expectSynced(await sync("CvRebuiltV1"));
    await driver.exec(`INSERT INTO "cv_rebuilt" ("qty") VALUES (1.5)`);
    expect(errorsOf(await sync("CvRebuiltV2"))).toMatch(
      /Column "qty" holds a value with a fraction/,
    );
    expect(await typeOf("cv_rebuilt", "qty")).toBe("float");
    expect(
      (await driver.all(`SELECT name FROM sys.tables WHERE name LIKE N'cv\\_rebuilt%' ESCAPE '\\'`))
        .length,
    ).toBe(1);
  });

  // WHY: the backfill ran before the type change: a NULL of a float column became "0", not "", and
  // a text default could not be written into the float column at all.
  it("fills a column that becomes required in its new type", async () => {
    expectSynced(await sync("CvFillV1"));
    await driver.exec(`INSERT INTO "cv_fills" ("v", "w") VALUES (NULL, NULL), (1.5, 2.5)`);
    expectSynced(await sync("CvFillV2"));
    expect(await driver.all(`SELECT "v", "w" FROM "cv_fills" ORDER BY "id"`)).toEqual([
      { v: "none", w: "" },
      { v: "1.5", w: "2.5" },
    ]);

    expectSynced(await sync("CvRefillV1"));
    await driver.exec(`INSERT INTO "cv_refills" ("n") VALUES (NULL), (7)`);
    const rebuilt = await sync("CvRefillV2");
    expectSynced(rebuilt);
    expect(rebuilt.entries[0]!.recreated).toBe(true);
    expect(await driver.all(`SELECT "n" FROM "cv_refills" ORDER BY "id"`)).toEqual([
      { n: "" },
      { n: "7" },
    ]);
  });

  // WHY: safe mode hands no nullability or default change over: the type change restated the
  // column NOT NULL and with the model's default all the same.
  it("changes only the type in safe mode, the nullability and the default after", async () => {
    const column = async (name: string) =>
      driver.get<{ t: string; nullable: boolean; df: string | null }>(
        `SELECT TYPE_NAME(c.system_type_id) AS "t", c.is_nullable AS "nullable", dc.definition AS "df" FROM sys.columns c LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id WHERE c.object_id = OBJECT_ID(N'cv_safe') AND c.name = ?`,
        [name],
      );
    expectSynced(await sync("CvSafeV1"));
    await driver.exec(`INSERT INTO "cv_safe" ("w", "d") VALUES (NULL, 3), (2.5, NULL)`);
    const safe = await new SchemaSync(space).run([fx.CvSafeV2], { safe: true, onError: "silent" });
    expect(safe.entries[0]!.errors).toEqual([]);
    expect(safe.entries[0]!.skipped).toContain("nullable-defaults");
    expect(await column("w")).toEqual({ t: "nvarchar", nullable: true, df: null });
    expect(await column("d")).toEqual({ t: "int", nullable: true, df: "((5))" });

    expectSynced(await sync("CvSafeV2"));
    expect(await column("w")).toEqual({ t: "nvarchar", nullable: false, df: null });
    expect(await column("d")).toEqual({ t: "int", nullable: true, df: "((7))" });
    expect(await driver.all(`SELECT "w", "d" FROM "cv_safe" ORDER BY "id"`)).toEqual([
      { w: "", d: 3 },
      { w: "2.5", d: null },
    ]);
  });

  // WHY: FORMAT(x, 'R') misses some values (1 in about 20,000) on the server's runtime.
  it("turns floats into texts that read back as the same numbers", async () => {
    const values = [-3.1839259334743303e-7, -5.330190423039871e-13, 0.1, 1 / 3, 1e21, 12];
    expectSynced(await sync("CvTextV1"));
    await space.getTable(fx.CvTextV1).insertMany(values.map((x, id) => ({ id, x })));
    expectSynced(await sync("CvTextV2"));
    const rows = await driver.all<{ x: string }>(`SELECT "x" FROM "cv_texts" ORDER BY "id"`);
    expect(rows.map((r) => Number(r.x))).toEqual(values);
    expect(rows[0]!.x).toBe("-3.1839259334743303E-07");
  });
});

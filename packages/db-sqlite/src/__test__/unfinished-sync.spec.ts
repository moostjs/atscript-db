import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync, type TSyncOptions } from "@atscript/db/sync";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

// A run that stops half-way (its unique index hits duplicate rows, after the
// column got its new name): the database matches neither model.
describe("SQLite: a sync that failed half-way", () => {
  let driver: BetterSqlite3Driver;
  let sync: SchemaSync;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/unfinished-sync.as");
  });

  beforeEach(async () => {
    driver = new BetterSqlite3Driver(":memory:");
    const space = new DbSpace(() => new SqliteAdapter(driver));
    sync = new SchemaSync(space);
    await run(fx.UsOld);
    await space.getTable(fx.UsOld).insertMany([
      { id: 1, code: "dup", note: "a" },
      { id: 2, code: "dup" },
    ]);
  });

  afterEach(() => driver.close());

  const run = (type: any, opts?: TSyncOptions) =>
    sync.run([type, fx.UsOther], { onError: "silent", ...opts });
  const columns = (table = "us_items") =>
    driver.all<{ name: string }>(`PRAGMA table_info("${table}")`).map((c) => c.name);
  const values = (column: string, table = "us_items") =>
    driver.all(`SELECT "${column}" AS v FROM "${table}" ORDER BY id`).map((r) => r.v);
  const tables = () =>
    driver
      .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .map((t) => t.name)
      .filter((n) => n.startsWith("us_"))
      .toSorted();
  const failHalfWay = async (type = fx.UsNew) => {
    const failed = await run(type);
    expect(failed.status).toBe("failed");
  };

  it.each([false, true])(
    "the old model gets its column and values back (safe: %s)",
    async (safe) => {
      await failHalfWay();
      expect(columns()).toContain("sku");

      const plan = await sync.plan([fx.UsOld, fx.UsOther], { safe });
      expect(plan.status).toBe("changes-needed");
      const planned = plan.entries.find((e) => e.name === "us_items")!;
      expect(planned.columnsToRename).toEqual([{ from: "sku", to: "code" }]);
      expect(planned.columnsToAdd).toEqual([]);

      const back = await run(fx.UsOld, { safe });
      expect(back.status).toBe("synced");
      expect(values("code")).toEqual(["dup", "dup"]);
      expect(columns()).toEqual(safe ? ["id", "code", "note", "extra"] : ["id", "code", "note"]);
      expect((await run(fx.UsOld, { safe })).status).toBe("up-to-date");
    },
  );

  it("back and forth, each time failing, keeps the values", async () => {
    await failHalfWay();
    await failHalfWay();
    await run(fx.UsOld);
    await failHalfWay();
    expect(values("sku")).toEqual(["dup", "dup"]);
    await run(fx.UsOld);
    expect(values("code")).toEqual(["dup", "dup"]);
  });

  it("another new name in the next model takes the values along", async () => {
    await failHalfWay();
    expect((await run(fx.UsThird)).status).toBe("synced");
    expect(columns()).toEqual(["id", "article", "note"]);
    expect(values("article")).toEqual(["dup", "dup"]);
  });

  it("a model with both names keeps the renamed column and adds an empty one", async () => {
    await failHalfWay();
    expect((await run(fx.UsBoth)).status).toBe("synced");
    expect(values("sku")).toEqual(["dup", "dup"]);
    expect(values("code")).toEqual([null, null]);
  });

  it("a renamed table goes back to its old name with its rows", async () => {
    await failHalfWay(fx.UsMoved);
    expect(tables()).toEqual(["us_goods", "us_others"]);

    const back = await run(fx.UsOld);
    expect(back.status).toBe("synced");
    expect(back.entries.find((e) => e.name === "us_items")!.renamedFrom).toBe("us_goods");
    expect(tables()).toEqual(["us_items", "us_others"]);
    expect(columns()).toEqual(["id", "code", "note"]);
    expect(values("code")).toEqual(["dup", "dup"]);
    expect((await run(fx.UsOld)).status).toBe("up-to-date");
  });

  it("two failed models with two new names: the old one and the next find the values", async () => {
    await failHalfWay();
    await failHalfWay(fx.UsFourth);
    expect(columns()).toEqual(["id", "ean", "note"]);
    await run(fx.UsOld);
    expect(values("code")).toEqual(["dup", "dup"]);

    await failHalfWay();
    await failHalfWay(fx.UsFourth);
    expect((await run(fx.UsThird)).status).toBe("synced");
    expect(values("article")).toEqual(["dup", "dup"]);
  });

  it("two failed table renames: the old table comes back with its rows", async () => {
    await failHalfWay(fx.UsMoved);
    await failHalfWay(fx.UsMovedOn);
    expect(tables()).toEqual(["us_others", "us_things"]);
    expect((await run(fx.UsOld)).status).toBe("synced");
    expect(tables()).toEqual(["us_items", "us_others"]);
    expect(values("code")).toEqual(["dup", "dup"]);
  });

  it("a table rename that did not run after a column rename that did", async () => {
    await failHalfWay();
    const rename = vi
      .spyOn(SqliteAdapter.prototype, "renameTable")
      .mockRejectedValue(new Error("locked"));
    await failHalfWay(fx.UsMoved);
    rename.mockRestore();
    expect(tables()).toEqual(["us_items", "us_others"]);

    expect((await run(fx.UsOld)).status).toBe("synced");
    expect(values("code")).toEqual(["dup", "dup"]);
  });

  /** A run of `type` that stops with its process, after the DDL of the tables. */
  const die = async (type: any) => {
    const recorded = vi
      .spyOn((sync as any).store, "writeTrackedList")
      .mockRejectedValue(new Error("process gone"));
    await expect(run(type)).rejects.toThrow("process gone");
    recorded.mockRestore();
  };

  it("a run that dies after renaming a column is seen as unfinished too", async () => {
    await die(fx.UsNew);
    expect(columns()).toContain("sku");
    expect((await run(fx.UsOld)).status).toBe("synced");
    expect(values("code")).toEqual(["dup", "dup"]);
  });

  it.each(["UsOld", "UsThird", "UsMoved", "UsMovedOn"])(
    "a run that dies after renaming a table loses no rows: %s next",
    async (next) => {
      await die(fx.UsMoved);
      expect(tables()).toEqual(["us_goods", "us_others"]);
      driver.exec(`UPDATE us_goods SET sku = 'x' || id`);
      expect((await run(fx[next])).status).toBe("synced");
      const [table, column] = {
        UsOld: ["us_items", "code"],
        UsThird: ["us_items", "article"],
        UsMoved: ["us_goods", "sku"],
        UsMovedOn: ["us_things", "ean"],
      }[next]!;
      expect(tables()).toEqual([table, "us_others"].toSorted());
      expect(values(column!, table)).toEqual(["x1", "x2"]);
      expect((await run(fx[next])).status).toBe("up-to-date");
    },
  );

  it("a run that succeeds forgets the renames", async () => {
    await failHalfWay();
    driver.exec(`UPDATE us_items SET sku = 'x' || id`);
    expect((await run(fx.UsNew)).status).toBe("synced");
    expect(
      driver.all(`SELECT _id FROM __atscript_control WHERE _id = 'unfinished_renames'`),
    ).toEqual([]);
  });
});

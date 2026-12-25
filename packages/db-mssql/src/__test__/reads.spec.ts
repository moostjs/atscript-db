import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace, UniquSelect } from "@atscript/db";

import { decimalReads, restoreDecimals } from "../decimal-read";
import { MssqlAdapter } from "../mssql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/crud.as");
});

function bind(type: unknown, options?: TMockDriverOptions) {
  const driver = createMockDriver(options);
  const space = new DbSpace(() => new MssqlAdapter(driver));
  const table = space.getTable(type as any);
  void table.fieldDescriptors; // builds the metadata (the adapter hooks run)
  return { driver, table, adapter: table.getAdapter() as MssqlAdapter };
}

describe("decimal reads", () => {
  it("cast every decimal column without a projection, the selected ones with one", () => {
    const columns = new Set(["price", "big"]);
    expect(decimalReads(columns)).toEqual({
      extra: `CONVERT(VARCHAR(48), "price") AS "__as_d0", CONVERT(VARCHAR(48), "big") AS "__as_d1"`,
      aliases: [
        ["__as_d0", "price"],
        ["__as_d1", "big"],
      ],
    });
    expect(decimalReads(columns, new UniquSelect(["id", "big"]))?.aliases).toEqual([
      ["__as_d0", "big"],
    ]);
    expect(decimalReads(columns, new UniquSelect(["id"]))).toBeUndefined();
    expect(decimalReads(new Set())).toBeUndefined();
  });

  it("swap the exact text in and drop the extra columns", () => {
    const rows = [{ id: 1, price: 12.5, __as_d0: "12.50" }];
    expect(restoreDecimals(rows, decimalReads(new Set(["price"])))).toEqual([
      { id: 1, price: "12.50" },
    ]);
  });
});

describe("findMany / findOne / count", () => {
  it("$limit: 0 sends no statement", async () => {
    const { driver, adapter } = bind(fx.MsItem);
    expect(await adapter.findMany({ filter: {}, controls: { $limit: 0 } })).toEqual([]);
    expect(
      await adapter.findManyPerPartition({ filter: {}, controls: { $limit: 0 } }, ["id"]),
    ).toEqual([]);
    expect(driver.calls).toEqual([]);
  });

  it("pages with OFFSET / FETCH, ORDER BY (SELECT NULL) without a sort, decimals read as text", async () => {
    const { driver, adapter } = bind(fx.MsItem, {
      all: [["FROM", [{ id: 1, price: 12.5, __as_d0: "12.50" }]]],
    });
    const rows = await adapter.findMany({
      filter: { active: true },
      controls: { $limit: 10, $skip: 20 },
    });
    expect(rows).toEqual([{ id: 1, price: "12.50" }]);
    expect(driver.calls[0]).toMatchObject({
      sql: `SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0" FROM "ms_items" WHERE "active" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      params: [true, 20, 10],
    });
  });

  it("sorts with NULL placement, and pages a skip without a limit", async () => {
    const { driver, adapter } = bind(fx.MsCode);
    await adapter.findMany({
      filter: {},
      controls: { $sort: { note: -1 }, $nulls: { note: "first" }, $skip: 5 },
    });
    expect(driver.calls[0]).toMatchObject({
      sql: `SELECT * FROM "ms_codes" WHERE 1=1 ORDER BY CASE WHEN "note" IS NULL THEN 1 ELSE 0 END DESC, "note" DESC OFFSET ? ROWS`,
      params: [5],
    });
  });

  it("findOne reads one row", async () => {
    const { driver, adapter } = bind(fx.MsCode, { all: [["FROM", [{ code: "a" }]]] });
    expect(await adapter.findOne({ filter: { code: "a" }, controls: {} })).toEqual({ code: "a" });
    expect(driver.calls[0]!.sql).toBe(
      `SELECT * FROM "ms_codes" WHERE "code" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
    );
    expect(driver.calls[0]!.params).toEqual(["a", 0, 1]);
  });

  it("counts with COUNT_BIG", async () => {
    const { driver, adapter } = bind(fx.MsCode, { all: [["COUNT_BIG", [{ cnt: 7 }]]] });
    expect(await adapter.count({ filter: { note: "x" }, controls: {} })).toBe(7);
    expect(driver.calls[0]!.sql).toBe(
      `SELECT COUNT_BIG(*) AS "cnt" FROM "ms_codes" WHERE "note" = ?`,
    );
  });

  it("pages per partition with ROW_NUMBER(), decimals cast inside", async () => {
    const { driver, adapter } = bind(fx.MsItem, {
      all: [["ROW_NUMBER", [{ id: 1, price: 1, __as_d0: "1.00", __atscript_rn: 1 }]]],
    });
    const rows = await adapter.findManyPerPartition({ filter: {}, controls: { $limit: 2 } }, [
      "categoryId",
    ]);
    expect(rows).toEqual([{ id: 1, price: "1.00" }]);
    expect(driver.calls[0]!.sql).toBe(
      `SELECT * FROM (SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0", ROW_NUMBER() OVER (PARTITION BY "categoryId" ORDER BY (SELECT NULL)) AS "__atscript_rn" FROM "ms_items" WHERE 1=1) AS "__atscript_p" WHERE "__atscript_rn" > ? AND "__atscript_rn" <= ? ORDER BY "__atscript_rn"`,
    );
  });
});

describe("value formatters", () => {
  it("writes a geo point as WKT and reads the driver's geography as [lng, lat]", async () => {
    const rt = await import("./fixtures/round-trips.as");
    const { adapter, table } = bind(rt.RtValue);
    const spot = table.fieldDescriptors.find((f) => f.path === "spot")!;
    const pair = adapter.formatValue(spot) as { toStorage: Function; fromStorage: Function };
    expect(pair.toStorage("[4.89,52.37]")).toBe("POINT(4.89 52.37)");
    expect(pair.fromStorage({ srid: 4326, points: [{ lat: 52.37, lng: 4.89 }] })).toEqual([
      4.89, 52.37,
    ]);
    const mixed = table.fieldDescriptors.find((f) => f.path === "mixed")!;
    const text = adapter.formatValue(mixed) as (v: unknown) => unknown;
    expect([text(1.23456789012345), text(true), text("a"), text(null)]).toEqual([
      "1.23456789012345",
      "true",
      "a",
      null,
    ]);
    const title = table.fieldDescriptors.find((f) => f.path === "text")!;
    expect(adapter.formatValue(title)).toBeUndefined();
  });
});

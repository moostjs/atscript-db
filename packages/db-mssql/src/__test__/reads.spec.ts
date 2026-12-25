import { describe, it, expect, beforeAll } from "vite-plus/test";
import { UniquSelect } from "@atscript/db";

import { decimalReads, decimalTextSql, restoreDecimals } from "../decimal-read";
import { bindTable, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/crud.as");
});

describe("decimal reads", () => {
  it("cast every decimal column without a projection, the selected ones with one", () => {
    const columns = new Map([
      ["price", "DECIMAL(10,2)"],
      ["big", "DECIMAL(38,18)"],
    ]);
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
    expect(decimalReads(new Map())).toBeUndefined();
  });

  it("a MONEY / SMALLMONEY column is read with all 4 decimals (style 2)", () => {
    expect(decimalTextSql("m", "MONEY")).toBe(`CONVERT(VARCHAR(48), "m", 2)`);
    expect(decimalTextSql("m", " smallmoney ")).toBe(`CONVERT(VARCHAR(48), "m", 2)`);
    expect(decimalTextSql("d", "NUMERIC(20,4)")).toBe(`CONVERT(VARCHAR(48), "d")`);
  });

  it("swap the exact text in and drop the extra columns", () => {
    const rows = [{ id: 1, price: 12.5, __as_d0: "12.50" }];
    expect(restoreDecimals(rows, decimalReads(new Map([["price", "DECIMAL(10,2)"]])))).toEqual([
      { id: 1, price: "12.50" },
    ]);
  });

  it("a table reads its MONEY decimals exactly and never an ignored decimal (it has no column)", async () => {
    const rt = await import("./fixtures/round-trips.as");
    const { driver, adapter } = bindTable(rt.RtMoney);
    await adapter.findMany({ filter: {}, controls: {} });
    expect(driver.calls[0]!.sql).toBe(
      `SELECT *, CONVERT(VARCHAR(48), "amount", 2) AS "__as_d0", CONVERT(VARCHAR(48), "small", 2) AS "__as_d1", CONVERT(VARCHAR(48), "price") AS "__as_d2" FROM "rt_money" WHERE 1=1`,
    );
  });
});

describe("decimal comparands", () => {
  it("one in exponent notation binds in plain digits, cast at its scale", async () => {
    const { driver, table } = bindTable(fx.MsItem);
    await table.findMany({
      filter: { price: { $gt: "1e-3", $lt: "1.5E+2" }, id: { $in: [1] } },
      controls: {},
    });
    expect(driver.calls[0]).toMatchObject({
      sql: expect.stringContaining(
        `"price" > CAST(? AS DECIMAL(38, 3)) AND "price" < CAST(? AS DECIMAL(38, 0))`,
      ),
      params: ["0.001", "150", 1],
    });
  });
});

describe("findMany / findOne / count", () => {
  it("$limit: 0 sends no statement", async () => {
    const { driver, adapter } = bindTable(fx.MsItem);
    expect(await adapter.findMany({ filter: {}, controls: { $limit: 0 } })).toEqual([]);
    expect(
      await adapter.findManyPerPartition({ filter: {}, controls: { $limit: 0 } }, ["id"]),
    ).toEqual([]);
    expect(driver.calls).toEqual([]);
  });

  it("pages with OFFSET / FETCH, ORDER BY (SELECT NULL) without a sort, decimals read as text", async () => {
    const { driver, adapter } = bindTable(fx.MsItem, {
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
    const { driver, adapter } = bindTable(fx.MsCode);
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
    const { driver, adapter } = bindTable(fx.MsCode, { all: [["FROM", [{ code: "a" }]]] });
    expect(await adapter.findOne({ filter: { code: "a" }, controls: {} })).toEqual({ code: "a" });
    expect(driver.calls[0]!.sql).toBe(
      `SELECT * FROM "ms_codes" WHERE "code" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
    );
    expect(driver.calls[0]!.params).toEqual(["a", 0, 1]);
  });

  it("counts with COUNT_BIG", async () => {
    const { driver, adapter } = bindTable(fx.MsCode, { all: [["COUNT_BIG", [{ cnt: 7 }]]] });
    expect(await adapter.count({ filter: { note: "x" }, controls: {} })).toBe(7);
    expect(driver.calls[0]!.sql).toBe(
      `SELECT COUNT_BIG(*) AS "cnt" FROM "ms_codes" WHERE "note" = ?`,
    );
  });

  it("pages per partition with ROW_NUMBER(), decimals cast inside", async () => {
    const { driver, adapter } = bindTable(fx.MsItem, {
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
    const { adapter, table } = bindTable(rt.RtValue);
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

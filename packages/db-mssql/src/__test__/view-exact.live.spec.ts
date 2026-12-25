import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Exact view columns on a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022), read by what they hold: a MONEY column keeps
// its 4 decimals through a view, projected, aggregated in the view and
// aggregated over the view; a FLOAT sum or average declared decimal / long
// reads as its number (never CONVERT's 6-digit text); the sum of a BIGINT
// column is exact past 2^53.

const DB = "atscript_3b_view_exact";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);
const view = (type: unknown): any => space.getView(type as any);
const rows = (type: unknown, controls: object = {}) =>
  view(type).findMany({ filter: {}, controls }) as Promise<Array<Record<string, any>>>;

/** `$select` of the same aggregates on the table and on the plain view. */
const AGGREGATES = {
  $groupBy: ["grp"],
  $select: [
    { $fn: "avg", $field: "tiny", $as: "tinyAvg" },
    { $fn: "max", $field: "amt", $as: "amtMax" },
    { $fn: "sum", $field: "amt", $as: "amtSum" },
  ],
};

describe.skipIf(!reachable)("[mssql live] exact view columns", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/view-exact.as");
    ({ space } = await openMssqlSpace(DB));
    const types = [fx.VeItem, fx.VeMoney, fx.VeMoneyAgg, fx.VeFloatAgg];
    expectSynced(await new SchemaSync(space).run(types, { force: true }));
    await table(fx.VeItem).insertMany([
      {
        id: 1,
        grp: "a",
        amt: "12.3456",
        tiny: "0.00000000",
        qty: 1234567,
        price: 1234.5678,
        stamp: 4503599627370497,
      },
      {
        id: 2,
        grp: "a",
        amt: "0.0001",
        tiny: "0.00000005",
        qty: 1,
        price: 0.0001,
        stamp: 4503599627370498,
      },
    ]);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("a projected MONEY column keeps its 4 decimals, an 8-decimal one its 8", async () => {
    expect(await rows(fx.VeMoney, { $sort: { id: 1 } })).toEqual([
      { id: 1, grp: "a", amt: "12.3456", tiny: "0.00000000" },
      { id: 2, grp: "a", amt: "0.0001", tiny: "0.00000005" },
    ]);
    expect(
      (await view(fx.VeMoney).findMany({ filter: { amt: "0.0001" }, controls: {} })).map(
        (r: any) => r.id,
      ),
    ).toEqual([2]);
  });

  it("sum, min, max and avg of MONEY in a view keep 4 decimals", async () => {
    expect(await rows(fx.VeMoneyAgg)).toEqual([
      { grp: "a", total: "12.3457", low: "0.0001", high: "12.3456", mean: "6.1728" },
    ]);
  });

  it("aggregates over a view's columns follow their table fields, as on the table", async () => {
    const onTable = await table(fx.VeItem).aggregate({ filter: {}, controls: AGGREGATES });
    expect(onTable).toEqual([{ tinyAvg: "0.000000025000", amtMax: "12.3456", amtSum: "12.3457" }]);
    expect(await view(fx.VeMoney).aggregate({ filter: {}, controls: AGGREGATES })).toEqual(onTable);
  });

  it("a FLOAT sum or average declared decimal / long reads as its number; a BIGINT sum stays exact", async () => {
    expect(await rows(fx.VeFloatAgg)).toEqual([
      {
        grp: "a",
        qtyLong: "1234568",
        qtyDec: "1234568",
        priceAvg: String((1234.5678 + 0.0001) / 2),
        priceMax: "1234.5678",
        stampSum: "9007199254740995",
      },
    ]);
    const keys = await view(fx.VeFloatAgg).aggregate({
      filter: {},
      controls: {
        $groupBy: ["qtyLong"],
        $select: ["qtyLong", { $fn: "count", $field: "*", $as: "n" }],
      },
    });
    expect(keys).toEqual([{ qtyLong: "1234568", n: 1 }]);
    expect(
      (await view(fx.VeFloatAgg).findMany({ filter: { qtyLong: "1234568" }, controls: {} })).length,
    ).toBe(1);
  });
});

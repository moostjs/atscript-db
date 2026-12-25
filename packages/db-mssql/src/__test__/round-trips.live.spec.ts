import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Every column type the adapter maps, written and read back through a live
// SQL Server: one row at a time and in a multi-row insert (one VALUES column
// type across the rows).

const DB = "atscript_1b_round_trips";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;
let values: any;

const full = {
  text: "x".repeat(5000) + " ü 😀 'q' \"d\"",
  short: "trailing  ",
  letter: "é",
  ratio: 0.1,
  tiny: 255,
  small: -32768,
  count: 2147483647,
  wide: 9007199254740991,
  price: "-0.5",
  big: "12345678901234567890.123456789012345678",
  huge: "9223372036854775807",
  flag: true,
  stamp: 1_700_000_000_123,
  doc: { b: 2, a: "1" },
  tags: ["b", "a"],
  spot: [4.89, 52.37],
  mixed: 1.23456789012345,
  nested: { x: "nx", y: 1.5 },
};

describe.skipIf(!reachable)("[mssql live] round trips", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/round-trips.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.RtValue, fx.RtMoney], { force: true });
    expect(result.status).toBe("synced");
    values = space.getTable(fx.RtValue);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("creates each column with its type", async () => {
    const columns = await driver.all<{ name: string; type: string }>(
      `SELECT c.name AS "name", t.name + CASE WHEN t.name IN ('nvarchar', 'nchar') THEN '(' + IIF(c.max_length = -1, 'max', CAST(c.max_length / 2 AS VARCHAR(5))) + ')' ` +
        `WHEN t.name = 'decimal' THEN '(' + CAST(c.precision AS VARCHAR(3)) + ',' + CAST(c.scale AS VARCHAR(3)) + ')' ELSE '' END AS "type" ` +
        `FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID(N'rt_values') ORDER BY c.column_id`,
    );
    expect(Object.fromEntries(columns.map((c) => [c.name, c.type]))).toEqual({
      id: "bigint",
      text: "nvarchar(max)",
      short: "nvarchar(20)",
      token: "nchar(36)",
      letter: "nchar(1)",
      ratio: "float",
      tiny: "tinyint",
      small: "smallint",
      count: "int",
      wide: "bigint",
      price: "decimal(10,2)",
      big: "decimal(38,18)",
      huge: "bigint",
      flag: "bit",
      createdAt: "bigint",
      stamp: "bigint",
      doc: "nvarchar(max)",
      tags: "nvarchar(max)",
      spot: "geography",
      mixed: "nvarchar(max)",
      nested__x: "nvarchar(max)",
      nested__y: "float",
    });
  });

  it("reads every value back as written", async () => {
    const before = Date.now();
    const { insertedId } = await values.insertOne(full);
    const row = await values.findById(insertedId);
    expect(row).toMatchObject({
      ...full,
      price: "-0.50",
      mixed: "1.23456789012345",
    });
    expect(row.token).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.createdAt).toBeGreaterThanOrEqual(before - 5000);
    expect(Object.keys(row.doc)).toEqual(["b", "a"]);
  });

  it("a multi-row insert keeps each value exact across mixed rows", async () => {
    const rows = [
      {
        price: "12.5",
        big: "0.000000000000000001",
        huge: "-9223372036854775808",
        mixed: true,
        ratio: 1e-7,
      },
      { price: "5", huge: "42", mixed: "abc", flag: false, wide: -1 },
      { price: "1.005", mixed: 7, spot: [-0.1, 0.2], letter: "a" },
      {},
    ];
    const { insertedIds } = await values.insertMany(rows);
    const read = await values.findMany({
      filter: { id: { $in: insertedIds } },
      controls: { $sort: { id: 1 } },
    });
    expect(
      read.map((r: any) => [r.price, r.big, r.huge, r.mixed, r.ratio, r.flag, r.spot, r.letter]),
    ).toEqual([
      ["12.50", "0.000000000000000001", "-9223372036854775808", "true", 1e-7, null, null, null],
      ["5.00", null, "42", "abc", null, false, null, null],
      ["1.01", null, null, "7", null, null, [-0.1, 0.2], "a"],
      [null, null, null, null, null, null, null, null],
    ]);
    expect(new Set(read.map((r: any) => r.token)).size).toBe(4);
  });

  it("compares decimals and longs exactly", async () => {
    await values.insertMany([
      { big: "12345678901234567.890000000000000001", huge: "9007199254740993" },
      { big: "12345678901234567.89", huge: "9007199254740992" },
    ]);
    expect(await values.count({ filter: { big: "12345678901234567.890000000000000001" } })).toBe(1);
    expect(
      await values.count({
        filter: { big: { $gt: "12345678901234567.89", $lt: "12345678901234568" } },
      }),
    ).toBe(1);
    expect(await values.count({ filter: { huge: "9007199254740993" } })).toBe(1);
    expect(
      await values.count({ filter: { huge: { $gt: "9007199254740992" } } }),
    ).toBeGreaterThanOrEqual(2);
  });

  it("reads a MONEY / SMALLMONEY decimal with all 4 decimals; an ignored decimal leaves reads alone", async () => {
    const money = space.getTable(fx.RtMoney) as any;
    await money.insertMany([
      { id: 1, amount: "12.3456", small: "-214748.3648", price: "1.5", shadow: "9.99" },
      { id: 2, amount: "-922337203685477.5808", small: "0.0001" },
      { id: 3, amount: "922337203685477.5807" },
    ]);
    const rows = await money.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    expect(rows).toEqual([
      { id: 1, amount: "12.3456", small: "-214748.3648", price: "1.50" },
      { id: 2, amount: "-922337203685477.5808", small: "0.0001", price: null },
      { id: 3, amount: "922337203685477.5807", small: null, price: null },
    ]);
    expect(await money.findById(1)).toMatchObject({ amount: "12.3456" });
    expect(await money.count({ filter: { amount: { $gt: "12.3455", $lt: "12.3457" } } })).toBe(1);
  });

  it("takes a decimal comparand in exponent notation", async () => {
    const money = space.getTable(fx.RtMoney) as any;
    const ids = async (filter: Record<string, unknown>) =>
      (await money.findMany({ filter, controls: { $sort: { id: 1 } } })).map((r: any) => r.id);
    expect(await ids({ price: { $gt: "1e-3" } })).toEqual([1]);
    expect(await ids({ price: "1.5E0" })).toEqual([1]);
    expect(await ids({ small: { $lte: "1E-4" } })).toEqual([1, 2]);
    expect(await ids({ amount: { $in: ["1.23456e1", "9.223372036854775807E14"] } })).toEqual([
      1, 3,
    ]);
  });
});

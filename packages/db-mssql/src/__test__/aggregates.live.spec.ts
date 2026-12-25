import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import {
  AE_ROWS,
  LEDGER_ROWS,
  defineAggregateExprCases,
  defineDecimalAggregateCases,
} from "../../../db/test-kit/aggregate-expr-cases";
import { AL_ROWS, defineAggregateLevelCases } from "../../../db/test-kit/aggregate-levels-cases";
import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Grouped queries against a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): the shared case tables of the other adapters
// (field lists, conditions, two levels, arithmetic, first / last, decimal
// aggregates), and SQL Server's own rules — rule 7's sums and averages, exact
// decimal and long results and keys, booleans, collation, overflow.

const DB = "atscript_3a_aggregates";

const reachable = await mssqlReachable();

const MAX = "9223372036854775807";

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);
const orders = () => table(fx.AgOrder);
const run = (controls: object, filter: object = {}) =>
  orders().aggregate({ filter, controls }) as Promise<Array<Record<string, any>>>;
const insert = (rows: object[]) => orders().insertMany(rows);
/** `rows` in the text order of their `key`. */
const byKey = (rows: Array<Record<string, any>>, key: string) =>
  rows.toSorted((a, b) => String(a[key]).localeCompare(String(b[key])));

describe.skipIf(!reachable)("[mssql live] aggregates", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const levels = await import("./fixtures/agg-levels.as");
    const expr = await import("./fixtures/agg-expr.as");
    const own = await import("./fixtures/aggregates.as");
    fx = { ...levels, ...expr, ...own };
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run(
      [fx.AlSale, fx.AeIssue, fx.AeLedger, fx.AeLedgerTotals, fx.AgOrder, fx.AgShopOrder],
      { force: true },
    );
    expect(result.entries.flatMap((e: any) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    await table(fx.AlSale).insertMany(AL_ROWS);
    await table(fx.AeIssue).insertMany(AE_ROWS);
    await table(fx.AeLedger).insertMany(LEDGER_ROWS);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  defineAggregateLevelCases("SQL Server", () => table(fx.AlSale));
  defineAggregateExprCases("SQL Server", () => table(fx.AeIssue));
  defineDecimalAggregateCases(
    "SQL Server",
    () => table(fx.AeLedger),
    () => space.getView(fx.AeLedgerTotals) as never,
  );

  describe("SQL Server's own rules", () => {
    beforeEach(async () => {
      await driver.exec(`DELETE FROM "ag_orders"; DELETE FROM "ag_shop"."ag_shop_orders"`);
    });

    it("rule 7: an average of whole numbers keeps its fraction; an INT sum past 2^31 is a number", async () => {
      await insert([
        { id: 1, region: "a", qty: 2_000_000_000 },
        { id: 2, region: "a", qty: 2_000_000_001 },
        { id: 3, region: "b", qty: 1 },
        { id: 4, region: "b", qty: 2 },
      ]);
      const rows = await run({
        $groupBy: ["region"],
        $select: [
          "region",
          { $fn: "sum", $field: "qty", $as: "s" },
          { $fn: "avg", $field: "qty", $as: "a" },
        ],
        $sort: { region: 1 },
      });
      expect(rows).toEqual([
        { region: "a", s: 4_000_000_001, a: 2_000_000_000.5 },
        { region: "b", s: 3, a: 1.5 },
      ]);
    });

    it("rule 7: long and BIGINT sums are exact past 2^63; a long average has 6 decimals", async () => {
      await insert([
        { id: 1, region: "a", lg: MAX, wide: Number.MAX_SAFE_INTEGER, at: 1 },
        { id: 2, region: "a", lg: "1", wide: Number.MAX_SAFE_INTEGER, at: 2 },
        { id: 3, region: "b", lg: "9007199254740993", wide: 1, at: 3 },
        { id: 4, region: "b", lg: "2", wide: 2, at: 4 },
      ]);
      const rows = await run({
        $groupBy: ["region"],
        $select: [
          "region",
          { $fn: "sum", $field: "lg", $as: "s" },
          { $fn: "avg", $field: "lg", $as: "a" },
          { $fn: "min", $field: "lg", $as: "lo" },
          { $fn: "max", $field: "lg", $as: "hi" },
          { $fn: "sum", $field: "wide", $as: "w" },
        ],
        $sort: { region: 1 },
      });
      expect(rows).toEqual([
        {
          region: "a",
          s: "9223372036854775808",
          a: "4611686018427387904.000000",
          lo: "1",
          hi: MAX,
          w: 18014398509481982,
        },
        {
          region: "b",
          s: "9007199254740995",
          a: "4503599627370497.500000",
          lo: "2",
          hi: "9007199254740993",
          w: 3,
        },
      ]);
      // value order, not text order; a comparand past the expression's range matches nothing
      const having = async ($having: object) =>
        (
          await run({
            $groupBy: ["region"],
            $select: ["region", { $fn: "sum", $field: "lg", $as: "s" }],
            $having,
            $sort: { region: 1 },
          })
        ).map((r) => r.region);
      expect(await having({ s: "9223372036854775808" })).toEqual(["a"]);
      expect(await having({ s: { $gt: "9007199254740994" } })).toEqual(["a", "b"]);
      expect(await having({ s: { $gt: "9007199254740995" } })).toEqual(["a"]);
      expect(await having({ s: { $lt: "1".repeat(45) } })).toEqual(["a", "b"]);
    });

    it("decimal sum / avg / min / max are exact text; MONEY keeps 4 decimals", async () => {
      const big = "12345678901234567.890000000000000001";
      await insert([
        { id: 1, region: "a", big, price: "1.10", fee: "1.2345" },
        { id: 2, region: "a", big, price: "2.20", fee: "0.0001" },
      ]);
      const [row] = await run({
        $groupBy: ["region"],
        $select: [
          "region",
          { $fn: "sum", $field: "big", $as: "s" },
          { $fn: "avg", $field: "price", $as: "a" },
          { $fn: "min", $field: "price", $as: "lo" },
          { $fn: "max", $field: "big", $as: "hi" },
          { $fn: "sum", $field: "fee", $as: "f" },
        ],
      });
      expect(row).toEqual({
        region: "a",
        s: "24691357802469135.780000000000000002",
        a: "1.650000",
        lo: "1.10",
        hi: big,
        f: "1.2346",
      });
      // a comparand at a scale beyond the expression's compares by value; one past its range matches nothing
      const having = async ($having: object) =>
        (
          await run({
            $groupBy: ["region"],
            $select: ["region", { $fn: "sum", $field: "price", $as: "t" }],
            $having,
          })
        ).length;
      expect(await having({ t: "3.3" })).toBe(1);
      expect(await having({ t: "3.301" })).toBe(0);
      expect(await having({ t: { $gt: "3.299" } })).toBe(1);
      expect(await having({ t: { $gt: `1${"0".repeat(40)}` } })).toBe(0);
    });

    it("a decimal sum past DECIMAL(38, 18) is a 400, not a 500 (documented limit)", async () => {
      await insert([
        { id: 1, region: "a", big: "60000000000000000000" },
        { id: 2, region: "a", big: "60000000000000000000" },
      ]);
      const error = await caught(
        run({ $groupBy: ["region"], $select: ["region", { $fn: "sum", $field: "big", $as: "s" }] }),
      );
      expect(error.code).toBe("INVALID_QUERY");
      expect(error.errors).toEqual([{ path: "", message: "Numeric value out of range" }]);
    });

    it("decimal group keys: exact text, value order, 1.0 and 1.00 one group", async () => {
      await insert([
        { id: 1, region: "a", price: "1.0" },
        { id: 2, region: "a", price: "1.00" },
        { id: 3, region: "a", price: "9" },
        { id: 4, region: "a", price: "10" },
        { id: 5, region: "a", price: "12.5" },
        { id: 6, region: "a" },
      ]);
      const rows = await run({
        $groupBy: ["price"],
        $select: ["price", { $fn: "count", $field: "*", $as: "n" }],
        $sort: { price: 1 },
      });
      expect(rows.map((r) => [r.price, r.n])).toEqual([
        [null, 1],
        ["1.00", 2],
        ["9.00", 1],
        ["10.00", 1],
        ["12.50", 1],
      ]);
      const filtered = await run({
        $groupBy: ["price"],
        $select: ["price", { $fn: "count", $field: "*", $as: "n" }],
        $having: { price: { $gt: "9.001" } },
        $sort: { price: -1 },
        $limit: 1,
      });
      expect(filtered).toEqual([{ price: "12.50", n: 1 }]);
    });

    it("booleans: min / max read as booleans; first / last over an NVARCHAR(MAX) order key", async () => {
      await insert([
        { id: 1, region: "a", done: true, label: "b".repeat(5000), ratio: 1 },
        { id: 2, region: "a", done: false, label: "a".repeat(5000), ratio: 2 },
        { id: 3, region: "b", done: true, label: "z", ratio: 3 },
      ]);
      const rows = await run({
        $groupBy: ["region"],
        $rowOrder: { label: 1 },
        $select: [
          "region",
          { $fn: "min", $field: "done", $as: "all" },
          { $fn: "max", $field: "done", $as: "any" },
          { $fn: "first", $field: "done", $as: "firstDone" },
          { $fn: "last", $field: "ratio", $as: "lastRatio" },
        ],
        $sort: { region: 1 },
      });
      expect(rows).toEqual([
        { region: "a", all: false, any: true, firstDone: false, lastRatio: 1 },
        { region: "b", all: true, any: true, firstDone: true, lastRatio: 3 },
      ]);
    });

    it("countDistinct over a field list: case-insensitive pairs, NULLs skipped, conditional", async () => {
      await insert([
        { id: 1, region: "a", label: "Ab", qty: 1, code: "X", done: true },
        { id: 2, region: "a", label: "ab", qty: 1, code: "x", done: true },
        { id: 3, region: "a", label: "AB", qty: 2, code: "X", done: false },
        { id: 4, region: "a", qty: 3, code: "y", done: true },
        { id: 5, region: "a", label: "c", code: "y", done: true },
      ]);
      const [row] = await run({
        $groupBy: ["region"],
        $select: [
          "region",
          { $fn: "countDistinct", $field: ["label", "qty"], $as: "pairs" },
          {
            $fn: "countDistinct",
            $field: ["label", "qty"],
            $where: { done: true },
            $as: "donePairs",
          },
          { $fn: "countDistinct", $field: "code", $as: "codes" },
          { $fn: "countDistinct", $field: ["code", "region"], $as: "codePairs" },
        ],
      });
      // `code` is binary: alone it tells X from x; inside a field list it compares in the
      // database collation (documented limit)
      expect(row).toEqual({ region: "a", pairs: 2, donePairs: 1, codes: 3, codePairs: 2 });
    });

    it("$count, paging without $sort, and a table in its own schema", async () => {
      await insert([
        { id: 1, region: "a", price: "1" },
        { id: 2, region: "b", price: "2" },
        { id: 3, region: "c", price: "3" },
      ]);
      const controls = {
        $groupBy: ["region"],
        $select: ["region", { $fn: "count", $field: "*", $as: "n" }],
      };
      expect(await run({ ...controls, $count: true })).toEqual([{ count: 3 }]);
      expect(await run({ ...controls, $count: true, $having: { n: { $gt: 1 } } })).toEqual([
        { count: 0 },
      ]);
      expect(await run({ ...controls, $skip: 1, $limit: 5 })).toHaveLength(2);
      expect(await run({ ...controls, $limit: 0 })).toEqual([]);
      await table(fx.AgShopOrder).insertMany([
        { id: 1, region: "a", price: "1.25" },
        { id: 2, region: "a", price: "2.50" },
      ]);
      expect(
        await table(fx.AgShopOrder).aggregate({
          filter: {},
          controls: {
            $groupBy: ["region"],
            $select: ["region", { $fn: "sum", $field: "price", $as: "t" }],
          },
        }),
      ).toEqual([{ region: "a", t: "3.75" }]);
    });

    it("a key grouped twice is one value per row, as on the other engines", async () => {
      await insert([
        { id: 1, region: "a", price: "1.50" },
        { id: 2, region: "b", price: "2" },
      ]);
      expect(byKey(await run({ $groupBy: ["id", "id"] }), "id")).toEqual([{ id: 1 }, { id: 2 }]);
      expect(
        byKey(
          await run({
            $groupBy: ["price", "price"],
            $select: ["price", "price", { $fn: "count", $field: "*", $as: "n" }],
          }),
          "price",
        ),
      ).toEqual([
        { price: "1.50", n: 1 },
        { price: "2.00", n: 1 },
      ]);
    });

    it("$having on a pick of a text column holding numbers compares a number as text, as its filter does", async () => {
      await insert([
        { id: 1, region: "a", mixed: "text" },
        { id: 2, region: "a", mixed: 7 },
        { id: 3, region: "b", mixed: 3 },
        { id: 4, region: "c", mixed: 70 },
      ]);
      // the filter compares as text: '70' >= '5', 'text' >= '5'
      expect(
        byKey(await orders().findMany({ filter: { mixed: { $gte: 5 } } }), "id").map((r) => r.id),
      ).toEqual([1, 2, 4]);
      const grouped = await run({
        $groupBy: ["region"],
        $select: ["region", { $fn: "max", $field: "mixed", $as: "m" }],
        $having: { m: { $gte: 5 } },
      });
      expect(byKey(grouped, "region").map((r) => r.region)).toEqual(["a", "c"]);
      expect(
        await run({
          $groupBy: ["region"],
          $select: ["region", { $fn: "max", $field: "mixed", $as: "m" }],
          $having: { m: { $in: [3, 70] } },
          $count: true,
        }),
      ).toEqual([{ count: 2 }]);
    });

    it("a double overflow in an expression is 400 Arithmetic overflow", async () => {
      await insert([{ id: 1, region: "a", ratio: 1e308 }]);
      const error = await caught(
        run({
          $groupBy: ["region"],
          $select: ["region", { $fn: "sum", $expr: { $op: "*", $args: ["ratio", 10] }, $as: "x" }],
        }),
      );
      expect(error.errors).toEqual([{ path: "$select", message: "Arithmetic overflow" }]);
    });
  });
});

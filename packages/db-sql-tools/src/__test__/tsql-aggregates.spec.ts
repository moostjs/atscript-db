import { describe, it, expect } from "vite-plus/test";
import {
  UniquSelect,
  type DbControls,
  type TDbFieldMeta,
  type TViewColumnMapping,
} from "@atscript/db";

import { buildAggregateCount, buildAggregateSelect } from "../agg";
import type { TSqlFragment } from "../dialect";
import { viewAggExpr } from "../view-builder";
import { resolverIn, tsql } from "./tsql-dialect";

/**
 * Grouped queries on a T-SQL dialect: conditional aggregates without boolean
 * values (`predicateValue` / `truthy`), named derived-table columns, the
 * aggregate argument casts (`aggregateArg`) and exact results
 * (`aggregateResult`, never in ORDER BY / HAVING).
 */

const where: TSqlFragment = { sql: '"region" = ?', params: ["eu"] };
const field = (designType: string) => ({ designType }) as TDbFieldMeta;
const sources = new Map([
  ["price", field("number")],
  ["flag", field("boolean")],
  ["big", field("long")],
  ["amount", field("decimal")],
]);
const select = (items: unknown[], computed: ConstructorParameters<typeof UniquSelect>[3] = {}) =>
  new UniquSelect(items as never, undefined, undefined, { sources, ...computed });

/** An aggregate view column over `orders.amount`. */
const col = (aggFn: string, extra: Partial<TViewColumnMapping> = {}): TViewColumnMapping => ({
  viewColumn: "v",
  viewPath: "v",
  sourceTable: "orders",
  sourceColumn: "amount",
  aggFn,
  aggField: "amount",
  ...extra,
});

describe("conditional aggregates (predicateValue / truthy)", () => {
  const controls: DbControls = {
    $groupBy: ["qty"],
    $select: select([
      "qty",
      { $fn: "count", $field: "*", $where: { status: "paid" }, $as: "paid" },
      { $fn: "max", $field: "price", $where: { qty: { $gt: 5 } }, $as: "top" },
      { $fn: "countDistinct", $field: ["a", "b"], $where: { status: "paid" }, $as: "pairs" },
    ]),
  } as DbControls;

  it("flag columns are values, conditions test them with = 1", () => {
    const r = buildAggregateSelect(tsql, "orders", where, controls);
    expect(r.sql).toBe(
      'SELECT "qty", COUNT(CASE WHEN "__as_w0" = 1 THEN 1 END) AS "paid", ' +
        'MAX(CASE WHEN "__as_w1" = 1 THEN "price" END) AS "top", ' +
        'COUNT(DISTINCT CASE WHEN "__as_w2" = 1 AND "a" IS NOT NULL AND "b" IS NOT NULL THEN JSON_ARRAY("a", "b") END) AS "pairs" ' +
        'FROM (SELECT "qty", "price", "a", "b", ' +
        'CASE WHEN "status" = ? THEN 1 ELSE 0 END AS "__as_w0", ' +
        'CASE WHEN "qty" > ? THEN 1 ELSE 0 END AS "__as_w1", ' +
        'CASE WHEN "status" = ? THEN 1 ELSE 0 END AS "__as_w2" ' +
        'FROM "orders" WHERE "region" = ?) AS "__as_rows" GROUP BY "qty"',
    );
    expect(r.params).toEqual(["paid", 5, "paid", "eu"]);
  });

  it("the group count's HAVING tests the same conditions", () => {
    const r = buildAggregateCount(tsql, "orders", where, {
      ...controls,
      $having: { paid: { $gt: 0 } },
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT COUNT(*) AS "count" FROM (SELECT 1 AS "_g" FROM (SELECT "qty", "price", "a", "b", ' +
        'CASE WHEN "status" = ? THEN 1 ELSE 0 END AS "__as_w0", ' +
        'CASE WHEN "qty" > ? THEN 1 ELSE 0 END AS "__as_w1", ' +
        'CASE WHEN "status" = ? THEN 1 ELSE 0 END AS "__as_w2" ' +
        'FROM "orders" WHERE "region" = ?) AS "__as_rows" GROUP BY "qty" ' +
        'HAVING COUNT(CASE WHEN "__as_w0" = 1 THEN 1 END) > ?) AS "_groups"',
    );
    expect(r.params).toEqual(["paid", 5, "paid", "eu", 0]);
  });
});

describe("named derived-table columns", () => {
  it("names the inner columns of the group count", () => {
    const grouped = buildAggregateCount(tsql, "orders", where, {
      $groupBy: ["qty"],
      $select: select(["qty", { $fn: "count", $field: "*", $as: "n" }]),
    } as DbControls);
    expect(grouped.sql).toBe(
      'SELECT COUNT(*) AS "count" FROM (SELECT 1 AS "_g" FROM "orders" WHERE "region" = ? GROUP BY "qty") AS "_groups"',
    );
    const wholeTable = buildAggregateCount(tsql, "orders", where, {
      $select: select([{ $fn: "count", $field: "*", $as: "n" }]),
      $having: { n: { $gt: 2 } },
    } as DbControls);
    expect(wholeTable.sql).toBe(
      'SELECT COUNT(*) AS "count" FROM (SELECT COUNT(*) AS "_n" FROM "orders" WHERE "region" = ? HAVING COUNT(*) > ?) AS "_groups"',
    );
    expect(wholeTable.params).toEqual(["eu", 2]);
  });
});

describe("aggregate arguments (aggregateArg)", () => {
  it("casts single-field arguments by the source field", () => {
    const r = buildAggregateSelect(tsql, "orders", where, {
      $groupBy: ["qty"],
      $select: select([
        "qty",
        { $fn: "avg", $field: "price", $as: "avgPrice" },
        { $fn: "min", $field: "flag", $as: "anyOff" },
        { $fn: "sum", $field: "price", $as: "sumPrice" },
        { $fn: "count", $field: "*", $as: "n" },
      ]),
      $having: { avgPrice: { $gt: 1 } },
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT "qty", AVG(CAST("price" AS FLOAT)) AS "avgPrice", MIN(CAST("flag" AS TINYINT)) AS "anyOff", ' +
        'SUM("price") AS "sumPrice", COUNT(*) AS "n" FROM "orders" WHERE "region" = ? GROUP BY "qty" ' +
        'HAVING AVG(CAST("price" AS FLOAT)) > ?',
    );
  });

  it("the MIN pick of a first / last gets the source field's argument", () => {
    const r = buildAggregateSelect(tsql, "orders", where, {
      $groupBy: ["qty"],
      $select: select(["qty", { $fn: "first", $field: "flag", $as: "f" }], {
        rowOrder: [{ column: "id", desc: false }],
      }),
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT "qty", MIN(CAST("__as_fl0" AS TINYINT)) AS "f" FROM (SELECT "qty", ' +
        'FIRST_VALUE("flag") OVER (PARTITION BY "qty" ORDER BY "id" ASC) AS "__as_fl0" ' +
        'FROM "orders" WHERE "region" = ?) AS "__as_rows" GROUP BY "qty"',
    );
  });

  it("view aggregates get the mapping's exact kind (no field)", () => {
    const resolve = resolverIn("orders");
    expect(viewAggExpr(tsql, col("avg"), resolve)).toBe('AVG(CAST("orders"."amount" AS FLOAT))');
    expect(viewAggExpr(tsql, col("avg", { exact: "decimal" }), resolve)).toBe(
      'AVG(CAST("orders"."amount" AS DECIMAL(38, 6)))',
    );
    expect(viewAggExpr(tsql, col("sum", { exact: "long" }), resolve)).toBe(
      'SUM(CAST("orders"."amount" AS DECIMAL(38, 0)))',
    );
    expect(viewAggExpr(tsql, col("count", { aggField: "*" }), resolve)).toBe("COUNT(*)");
    const paid = { left: { field: "paid" }, op: "$eq", right: true } as never;
    expect(viewAggExpr(tsql, col("sum", { exact: "long", aggFilter: paid }), resolve)).toBe(
      'COALESCE(SUM(CASE WHEN "orders"."paid" = 1 THEN CAST("orders"."amount" AS DECIMAL(38, 0)) END), 0)',
    );
  });
});

describe("exact results (aggregateResult)", () => {
  it("wraps the SELECT output only; HAVING and ORDER BY read the value", () => {
    const r = buildAggregateSelect(tsql, "orders", where, {
      $groupBy: ["qty"],
      $select: select([
        "qty",
        { $fn: "sum", $field: "amount", $as: "total" },
        { $fn: "count", $field: "amount", $as: "n" },
      ]),
      $having: { total: { $gt: "10.5" } },
      $sort: { total: -1, n: 1 },
      $nulls: { total: "first" },
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT "qty", CONVERT(VARCHAR(48), SUM("amount")) AS "total", COUNT("amount") AS "n" ' +
        'FROM "orders" WHERE "region" = ? GROUP BY "qty" HAVING SUM("amount") > ? ' +
        'ORDER BY CASE WHEN SUM("amount") IS NULL THEN 1 ELSE 0 END DESC, SUM("amount") DESC, "n" ASC',
    );
    expect(r.params).toEqual(["eu", "10.5"]);
  });

  it("wraps a first / last and a long sum through the argument cast", () => {
    const r = buildAggregateSelect(tsql, "orders", where, {
      $groupBy: ["qty"],
      $select: select(
        [
          "qty",
          { $fn: "last", $field: "amount", $as: "lastAmount" },
          { $fn: "sum", $field: "big", $as: "bigSum" },
        ],
        { rowOrder: [{ column: "id", desc: false }] },
      ),
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT "qty", CONVERT(VARCHAR(48), SUM(CAST("big" AS DECIMAL(38, 0)))) AS "bigSum", ' +
        'CONVERT(VARCHAR(48), MIN("__as_fl0")) AS "lastAmount" FROM (SELECT "qty", "big", ' +
        'FIRST_VALUE("amount") OVER (PARTITION BY "qty" ORDER BY "id" DESC) AS "__as_fl0" ' +
        'FROM "orders" WHERE "region" = ?) AS "__as_rows" GROUP BY "qty"',
    );
  });

  it("a two-level aggregate wraps its outer level only", () => {
    const inner: DbControls = {
      $groupBy: ["qty", "day"],
      $select: select(["qty", "day", { $fn: "sum", $field: "amount", $as: "total" }]),
    } as DbControls;
    const r = buildAggregateSelect(tsql, "orders", where, {
      $from: inner,
      $groupBy: ["qty"],
      $select: new UniquSelect(
        ["qty", { $fn: "max", $field: "total", $as: "top" }] as never,
        undefined,
        undefined,
        {
          sources: new Map([["total", field("decimal")]]),
        },
      ),
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT "qty", CONVERT(VARCHAR(48), MAX("total")) AS "top" FROM (SELECT "qty", "day", SUM("amount") AS "total" ' +
        'FROM "orders" WHERE "region" = ? GROUP BY "qty", "day") AS "__as_inner" WHERE 1=1 GROUP BY "qty"',
    );
  });
});

describe("extra columns of the outermost level (extraColumns)", () => {
  const text = 'CONVERT(VARCHAR(48), "amount") AS "__as_d0"';

  it("appends them after the computed entries; ORDER BY keeps the bare key", () => {
    const r = buildAggregateSelect(
      tsql,
      "orders",
      where,
      {
        $groupBy: ["amount"],
        $select: select(["amount", { $fn: "count", $field: "*", $as: "n" }]),
        $sort: { amount: -1 },
        $limit: 10,
      } as DbControls,
      undefined,
      text,
    );
    expect(r.sql).toBe(
      'SELECT "amount", COUNT(*) AS "n", CONVERT(VARCHAR(48), "amount") AS "__as_d0" ' +
        'FROM "orders" WHERE "region" = ? GROUP BY "amount" ORDER BY "amount" DESC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(r.params).toEqual(["eu", 0, 10]);
  });

  it("a two-level aggregate carries them on its outer level only", () => {
    const inner: DbControls = {
      $groupBy: ["qty", "amount"],
      $select: select(["qty", "amount", { $fn: "count", $field: "*", $as: "n" }]),
    } as DbControls;
    const r = buildAggregateSelect(
      tsql,
      "orders",
      where,
      {
        $from: inner,
        $groupBy: ["amount"],
        $select: select(["amount", { $fn: "max", $field: "n", $as: "top" }]),
      } as DbControls,
      undefined,
      text,
    );
    expect(r.sql).toBe(
      'SELECT "amount", MAX("n") AS "top", CONVERT(VARCHAR(48), "amount") AS "__as_d0" ' +
        'FROM (SELECT "qty", "amount", COUNT(*) AS "n" FROM "orders" WHERE "region" = ? GROUP BY "qty", "amount") AS "__as_inner" ' +
        'WHERE 1=1 GROUP BY "amount"',
    );
  });

  it("without them, or in the group count, nothing changes", () => {
    const controls = {
      $groupBy: ["amount"],
      $select: select(["amount", { $fn: "count", $field: "*", $as: "n" }]),
    } as DbControls;
    expect(buildAggregateSelect(tsql, "orders", where, controls).sql).toBe(
      buildAggregateSelect(tsql, "orders", where, controls, undefined, "").sql,
    );
    expect(buildAggregateSelect(tsql, "orders", where, controls).sql).toBe(
      'SELECT "amount", COUNT(*) AS "n" FROM "orders" WHERE "region" = ? GROUP BY "amount"',
    );
    expect(buildAggregateCount(tsql, "orders", where, { ...controls, $count: true }).sql).toBe(
      'SELECT COUNT(*) AS "count" FROM (SELECT 1 AS "_g" FROM "orders" WHERE "region" = ? GROUP BY "amount") AS "_groups"',
    );
  });
});

import { describe, it, expect, beforeAll } from "vite-plus/test";
import { exactKindOf } from "@atscript/db";
import type { TDbFieldMeta } from "@atscript/db";
import type { TDbAggregateFn } from "@atscript/db/agg";

import { mssqlAggregateArg, mssqlAggregateResult, mssqlCountDistinctColumns } from "../aggregates";
import { MSSQL_MAX_PARAMS } from "../driver/params";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";

// Grouped queries on SQL Server (aggregates.ts and the adapter's aggregate()):
// rule 7's argument casts, exact results, field lists, exact group keys and
// $having comparands, over the mock driver.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/aggregates.as");
});

/** The `AgOrder` table over a mock driver; `last()` is the last statement. */
function bind(rows: unknown[] = []) {
  const bound = bindTable(fx.AgOrder, { all: [["SELECT", rows]] });
  return { ...bound, last: () => bound.driver.calls.at(-1)! };
}

/** The descriptor of `AgOrder.<path>`. */
function fieldOf(path: string): TDbFieldMeta {
  const { table } = bindTable(fx.AgOrder);
  return (table.fieldDescriptors as TDbFieldMeta[]).find((f) => f.path === path)!;
}

/** A view column over `AgOrder.<path>`: no annotations of its own, the table field as `viewSourceField`. */
const viewField = (path: string): TDbFieldMeta => ({
  ...fieldOf(path),
  type: { metadata: new Map() } as never,
  viewSourceField: fieldOf(path),
});

/** `mssqlAggregateArg` over the field `AgOrder.<path>`. */
const arg = (fn: TDbAggregateFn, path: string) => {
  const field = fieldOf(path);
  return mssqlAggregateArg(fn, "x", { field, exact: exactKindOf(field.designType) });
};

describe("argument casts (rule 7)", () => {
  it("sum: a long or a BIGINT column as DECIMAL(38, 0), a decimal as is, any other number as FLOAT", () => {
    expect(arg("sum", "lg")).toBe("CAST(x AS DECIMAL(38, 0))");
    expect(arg("sum", "wide")).toBe("CAST(x AS DECIMAL(38, 0))");
    expect(arg("sum", "at")).toBe("CAST(x AS DECIMAL(38, 0))");
    // @db.mssql.type 'BIGINT'
    expect(arg("sum", "tally")).toBe("CAST(x AS DECIMAL(38, 0))");
    expect(arg("sum", "price")).toBe("x");
    expect(arg("sum", "qty")).toBe("CAST(x AS FLOAT)");
    expect(arg("sum", "ratio")).toBe("CAST(x AS FLOAT)");
  });

  it("avg: a long as DECIMAL(38, 0), a decimal with 4 more decimals where 38 digits leave room, everything else as FLOAT", () => {
    expect(arg("avg", "lg")).toBe("CAST(x AS DECIMAL(38, 0))");
    // DECIMAL(24, 8): scale 12; DECIMAL(10, 2) averages at 6 anyway; DECIMAL(38, 18) has no room
    expect(arg("avg", "rate")).toBe("CAST(x AS DECIMAL(38, 12))");
    expect(arg("avg", "price")).toBe("x");
    expect(arg("avg", "big")).toBe("x");
    // MONEY averages as MONEY (4 decimals)
    expect(arg("avg", "fee")).toBe("x");
    expect(arg("avg", "wide")).toBe("CAST(x AS FLOAT)");
    expect(arg("avg", "qty")).toBe("CAST(x AS FLOAT)");
  });

  it("min / max: a boolean as TINYINT, anything else as is; counts as is", () => {
    expect(arg("min", "done")).toBe("CAST(x AS TINYINT)");
    expect(arg("max", "done")).toBe("CAST(x AS TINYINT)");
    for (const path of ["lg", "price", "qty", "label"]) {
      expect(arg("max", path)).toBe("x");
      expect(arg("count", path)).toBe("x");
      expect(arg("countDistinct", path)).toBe("x");
    }
    expect(arg("countDistinct", "done")).toBe("x");
  });

  it("without a field (a view's JSON leaf) only the exact kind decides", () => {
    expect(mssqlAggregateArg("sum", "x", { exact: "long" })).toBe("CAST(x AS DECIMAL(38, 0))");
    expect(mssqlAggregateArg("avg", "x", { exact: "decimal" })).toBe("x");
    expect(mssqlAggregateArg("sum", "x", {})).toBe("CAST(x AS FLOAT)");
    expect(mssqlAggregateArg("max", "x", {})).toBe("x");
  });
});

describe("results", () => {
  it("an exact value other than a count leaves the server as text; MONEY with its 4 decimals", () => {
    const price = { field: fieldOf("price"), exact: "decimal" as const };
    expect(mssqlAggregateResult("sum", "SUM(x)", price)).toBe("CONVERT(VARCHAR(48), SUM(x))");
    expect(mssqlAggregateResult("last", "MIN(x)", price)).toBe("CONVERT(VARCHAR(48), MIN(x))");
    expect(mssqlAggregateResult("count", "COUNT(x)", price)).toBe("COUNT(x)");
    expect(mssqlAggregateResult("countDistinct", "COUNT(DISTINCT x)", price)).toBe(
      "COUNT(DISTINCT x)",
    );
    expect(mssqlAggregateResult("avg", "AVG(x)", { field: fieldOf("lg"), exact: "long" })).toBe(
      "CONVERT(VARCHAR(48), AVG(x))",
    );
    expect(mssqlAggregateResult("sum", "SUM(x)", { field: fieldOf("fee"), exact: "decimal" })).toBe(
      "CONVERT(VARCHAR(48), SUM(x), 2)",
    );
    expect(mssqlAggregateResult("sum", "SUM(x)", { field: fieldOf("qty") })).toBe("SUM(x)");
  });
});

describe("over a view's columns", () => {
  // WHY: a view field carries neither @db.mssql.type nor @db.column.precision: a MONEY column
  // read with 2 decimals, and an average of a DECIMAL(24, 8) one was not widened
  it("casts and results follow the column's table field (viewSourceField)", () => {
    const fee = { field: viewField("fee"), exact: "decimal" as const };
    expect(mssqlAggregateResult("max", "MAX(x)", fee)).toBe("CONVERT(VARCHAR(48), MAX(x), 2)");
    expect(mssqlAggregateResult("sum", "SUM(x)", fee)).toBe("CONVERT(VARCHAR(48), SUM(x), 2)");
    const rate = { field: viewField("rate"), exact: "decimal" as const };
    expect(mssqlAggregateArg("avg", "x", rate)).toBe("CAST(x AS DECIMAL(38, 12))");
    expect(mssqlAggregateArg("sum", "x", { field: viewField("tally") })).toBe(
      "CAST(x AS DECIMAL(38, 0))",
    );
    // without a field the type is unknown: style 2 prints any exact type in full
    expect(mssqlAggregateResult("sum", "SUM(x)", { exact: "decimal" })).toBe(
      "CONVERT(VARCHAR(48), SUM(x), 2)",
    );
  });
});

describe("countDistinct over several fields", () => {
  it("distinct JSON_ARRAYs of the rows whose fields are all set; a condition first", () => {
    expect(mssqlCountDistinctColumns(['"a"', '"b"'])).toBe(
      'COUNT(DISTINCT CASE WHEN "a" IS NOT NULL AND "b" IS NOT NULL THEN JSON_ARRAY("a", "b") END)',
    );
    expect(mssqlCountDistinctColumns(['"a"', '"b"'], '"__as_w0" = 1')).toBe(
      'COUNT(DISTINCT CASE WHEN "__as_w0" = 1 AND "a" IS NOT NULL AND "b" IS NOT NULL THEN JSON_ARRAY("a", "b") END)',
    );
  });

  it("renders through aggregate(), the condition a flag column of the row source", async () => {
    const { table, last } = bind();
    await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["region"],
        $select: [
          "region",
          { $fn: "countDistinct", $field: ["label", "code"], $as: "pairs" },
          {
            $fn: "countDistinct",
            $field: ["label", "code"],
            $where: { done: true },
            $as: "finished",
          },
        ],
      },
    } as never);
    expect(last().sql).toBe(
      'SELECT "region", ' +
        'COUNT(DISTINCT CASE WHEN "label" IS NOT NULL AND "code" IS NOT NULL THEN JSON_ARRAY("label", "code") END) AS "pairs", ' +
        'COUNT(DISTINCT CASE WHEN "__as_w0" = 1 AND "label" IS NOT NULL AND "code" IS NOT NULL THEN JSON_ARRAY("label", "code") END) AS "finished" ' +
        'FROM (SELECT "region", "label", "code", CASE WHEN "done" = ? THEN 1 ELSE 0 END AS "__as_w0" ' +
        'FROM "ag_orders" WHERE 1=1) AS "__as_rows" GROUP BY "region"',
    );
    expect(last().params).toEqual([true]);
  });
});

describe("aggregate()", () => {
  it("renders a full grouped statement: casts, exact outputs and key, HAVING cast, paging", async () => {
    const { table, last } = bind();
    await table.aggregate({
      filter: { region: "eu" },
      controls: {
        $groupBy: ["price"],
        $select: [
          "price",
          { $fn: "sum", $field: "qty", $as: "q" },
          { $fn: "avg", $field: "qty", $as: "aq" },
          { $fn: "sum", $field: "price", $as: "total" },
          { $fn: "avg", $field: "lg", $as: "ab" },
          { $fn: "max", $field: "done", $as: "anyDone" },
          { $fn: "count", $field: "*", $as: "n" },
        ],
        $having: { total: { $gt: 9.5 } },
        $sort: { total: -1 },
        $limit: 10,
      },
    } as never);
    expect(last().sql).toBe(
      'SELECT "price", SUM(CAST("qty" AS FLOAT)) AS "q", AVG(CAST("qty" AS FLOAT)) AS "aq", ' +
        'CONVERT(VARCHAR(48), SUM("price")) AS "total", ' +
        'CONVERT(VARCHAR(48), AVG(CAST("lg" AS DECIMAL(38, 0)))) AS "ab", ' +
        'MAX(CAST("done" AS TINYINT)) AS "anyDone", COUNT(*) AS "n", ' +
        'CONVERT(VARCHAR(48), "price") AS "__as_d0" ' +
        'FROM "ag_orders" WHERE "region" = ? GROUP BY "price" ' +
        'HAVING SUM("price") > CAST(? AS DECIMAL(38, 1)) ' +
        'ORDER BY SUM("price") DESC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(last().params).toEqual(["eu", "9.5", 0, 10]);
  });

  it("reads a decimal group key as its text, a long one as it is", async () => {
    const { table } = bind([
      { price: 12.5, lg: 9007199254740993n.toString(), n: 1, __as_d0: "12.50" },
    ]);
    const rows = await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["price", "lg"],
        $select: ["price", "lg", { $fn: "count", $field: "*", $as: "n" }],
      },
    } as never);
    expect(rows).toEqual([{ price: "12.50", lg: "9007199254740993", n: 1 }]);
  });

  it("$having on an exact alias casts its comparand by its own scale; past 38 digits as FLOAT", async () => {
    const { table, last } = bind();
    const having = async ($having: object) => {
      await table.aggregate({
        filter: {},
        controls: {
          $groupBy: ["region"],
          $select: [
            "region",
            { $fn: "sum", $field: "big", $as: "total" },
            { $fn: "max", $field: "lg", $as: "top" },
            { $fn: "sum", $field: "qty", $as: "q" },
          ],
          $having,
        },
      } as never);
      return last().sql.slice(last().sql.indexOf(" HAVING "));
    };
    expect(await having({ total: "24691357802469135.77" })).toBe(
      ' HAVING SUM("big") = CAST(? AS DECIMAL(38, 2))',
    );
    expect(await having({ total: { $gt: "1".repeat(40) } })).toBe(
      ' HAVING SUM("big") > CAST(? AS FLOAT)',
    );
    expect(await having({ top: { $in: ["9007199254740993", 5] } })).toBe(
      ' HAVING MAX("lg") IN (CAST(? AS DECIMAL(38, 0)), CAST(? AS DECIMAL(38, 0)))',
    );
    expect(await having({ q: { $gt: 2 } })).toBe(' HAVING SUM(CAST("qty" AS FLOAT)) > ?');
  });

  it("$having on a pick of a text column holding numbers binds a number as its text, as its filter does", async () => {
    const { table, last } = bind();
    const having = async ($having: object) => {
      await table.aggregate({
        filter: { mixed: { $gte: 5 } },
        controls: {
          $groupBy: ["region"],
          $select: [
            "region",
            { $fn: "max", $field: "mixed", $as: "m" },
            { $fn: "min", $field: "mixed", $as: "lo" },
            { $fn: "count", $field: "mixed", $as: "n" },
          ],
          $having,
        },
      } as never);
      const { sql, params } = last();
      return { having: sql.slice(sql.indexOf(" HAVING ")), params };
    };
    expect(await having({ m: { $gte: 5 }, lo: 2.5 })).toEqual({
      having: ' HAVING MAX("mixed") >= ? AND MIN("mixed") = ?',
      params: ["5", "5", "2.5"],
    });
    expect(
      await having({ $or: [{ m: { $in: [1, "x"] } }, { $not: { lo: { $lt: 0 } } }], n: 3 }),
    ).toEqual({
      having: ' HAVING (MAX("mixed") IN (?, ?) OR NOT (MIN("mixed") < ?)) AND COUNT("mixed") = ?',
      params: ["5", "1", "x", "0", 3],
    });
  });

  it("a two-level aggregate: exact aliases of both levels, the outer key read as text", async () => {
    const { table, last } = bind();
    await table.aggregate({
      filter: {},
      controls: {
        $from: {
          $groupBy: ["region", "price"],
          $select: ["region", "price", { $fn: "sum", $field: "big", $as: "total" }],
        },
        $groupBy: ["total"],
        $select: ["total", { $fn: "max", $field: "price", $as: "top" }],
        $having: { top: { $gt: "1.005" } },
      },
    } as never);
    expect(last().sql).toBe(
      'SELECT "total", CONVERT(VARCHAR(48), MAX("price")) AS "top", ' +
        'CONVERT(VARCHAR(48), "total") AS "__as_d0" ' +
        'FROM (SELECT "region", "price", SUM("big") AS "total" FROM "ag_orders" WHERE 1=1 ' +
        'GROUP BY "region", "price") AS "__as_inner" WHERE 1=1 GROUP BY "total" ' +
        'HAVING MAX("price") > CAST(? AS DECIMAL(38, 3))',
    );
  });

  it("first / last: the ROWS frame, the outer MIN pick cast for a boolean", async () => {
    const { table, last } = bind();
    await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["region"],
        $rowOrder: { label: -1 },
        $select: ["region", { $fn: "first", $field: "done", $as: "f" }],
      },
    } as never);
    expect(last().sql).toBe(
      'SELECT "region", MIN(CAST("__as_fl0" AS TINYINT)) AS "f" FROM (SELECT "region", ' +
        'FIRST_VALUE("done") OVER (PARTITION BY "region" ORDER BY "label" DESC, "id" ASC ROWS UNBOUNDED PRECEDING) AS "__as_fl0" ' +
        'FROM "ag_orders" WHERE 1=1) AS "__as_rows" GROUP BY "region"',
    );
  });

  it("an expression is double arithmetic, `/` through NULLIF", async () => {
    const { table, last } = bind();
    await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["region"],
        $select: [
          "region",
          { $fn: "sum", $expr: { $op: "*", $args: ["qty", "ratio"] }, $as: "w" },
          { $fn: "count", $field: "*", $as: "n" },
          { $expr: { $op: "/", $args: ["w", "n"] }, $as: "per" },
        ],
      },
    } as never);
    expect(last().sql).toBe(
      'SELECT "region", COUNT(*) AS "n", SUM((CAST("qty" AS FLOAT) * CAST("ratio" AS FLOAT))) AS "w", ' +
        '(CAST(SUM((CAST("qty" AS FLOAT) * CAST("ratio" AS FLOAT))) AS FLOAT) / NULLIF(CAST(COUNT(*) AS FLOAT), 0)) AS "per" ' +
        'FROM "ag_orders" WHERE 1=1 GROUP BY "region"',
    );
  });

  it("$count: the group count, numbered; ungrouped aggregates count one row", async () => {
    const { table, last } = bind();
    const grouped = await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["price"],
        $select: ["price", { $fn: "count", $field: "*", $as: "n" }],
        $count: true,
      },
    } as never);
    expect(last().sql).toBe(
      'SELECT COUNT(*) AS "count" FROM (SELECT 1 AS "_g" FROM "ag_orders" WHERE 1=1 GROUP BY "price") AS "_groups"',
    );
    expect(grouped).toEqual([{ count: 0 }]);
    await table.aggregate({
      filter: {},
      controls: { $select: [{ $fn: "count", $field: "*", $as: "n" }], $count: true },
    } as never);
    expect(last().sql).toBe('SELECT 1 AS "count"');
  });

  it("$limit: 0 runs no statement; paging without $sort orders by (SELECT NULL)", async () => {
    const { table, driver, last } = bind();
    const controls = {
      $groupBy: ["region"],
      $select: ["region", { $fn: "count", $field: "*", $as: "n" }],
    };
    expect(
      await table.aggregate({ filter: {}, controls: { ...controls, $limit: 0 } } as never),
    ).toEqual([]);
    expect(driver.calls).toEqual([]);
    await table.aggregate({ filter: {}, controls: { ...controls, $skip: 2 } } as never);
    expect(last().sql).toBe(
      'SELECT "region", COUNT(*) AS "n" FROM "ag_orders" WHERE 1=1 GROUP BY "region" ORDER BY (SELECT NULL) OFFSET ? ROWS',
    );
    expect(last().params).toEqual([2]);
  });

  // WHY: aggregate() maps errors through the dialect alone: 8003 left as the driver's error (a 500)
  it("a filter of more than 2,098 values: INVALID_QUERY, grouped and $count, as reads and writes answer", async () => {
    const tooMany = serverError(
      8003,
      "The incoming request has too many parameters. The server supports a maximum of 2100 parameters.",
    );
    const { table } = bindTable(fx.AgOrder, {
      // the server's answer: 8003 past 2,098 values
      answer: (_sql, params = []) => {
        if (params.length > MSSQL_MAX_PARAMS) throw tooMany;
        return undefined;
      },
    });
    // (operator branches: equalities on one field would fold into one $in)
    const filter = { $or: Array.from({ length: 3000 }, (_, i) => ({ qty: { $gt: i } })) };
    const controls = {
      $groupBy: ["region"],
      $select: ["region", { $fn: "count", $field: "*", $as: "n" }],
    };
    for (const query of [
      { filter, controls },
      { filter, controls: { ...controls, $count: true } },
    ]) {
      const error = await caught(table.aggregate(query as never));
      expect(error.code).toBe("INVALID_QUERY");
      expect(error.message).toContain("2,100 parameters");
    }
  });

  it("reads a table in its own schema", async () => {
    const { table, driver } = bindTable(fx.AgShopOrder);
    await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["region"],
        $select: ["region", { $fn: "sum", $field: "price", $as: "t" }],
      },
    } as never);
    expect(driver.calls.at(-1)!.sql).toBe(
      'SELECT "region", CONVERT(VARCHAR(48), SUM("price")) AS "t" FROM "ag_shop"."ag_shop_orders" WHERE 1=1 GROUP BY "region"',
    );
  });

  it("advertises every aggregate capability", () => {
    const { adapter } = bind();
    expect([...adapter.aggregateFns()].toSorted()).toEqual(
      ["avg", "count", "countDistinct", "first", "last", "max", "min", "sum"].toSorted(),
    );
    expect(adapter.supportsAggregateExpressions()).toBe(true);
    expect(adapter.supportsConditionalAggregates()).toBe(true);
    expect(adapter.supportsDistinctFieldLists()).toBe(true);
    expect(adapter.supportsNestedAggregates()).toBe(true);
    expect([...adapter.calendarBucketUnits()]).toEqual([
      "hour",
      "day",
      "week",
      "month",
      "quarter",
      "year",
    ]);
  });
});

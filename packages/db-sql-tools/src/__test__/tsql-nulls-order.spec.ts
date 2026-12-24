import { describe, it, expect } from "vite-plus/test";
import { UniquSelect, type DbControls, type TDbFieldMeta } from "@atscript/db";

import { buildAggregateSelect } from "../agg";
import { nullsOrderSql, type SqlDialect, type TSqlFragment } from "../dialect";
import { buildSelect } from "../sql-builder";
import { tsql } from "./tsql-dialect";

/**
 * NULL placement on a dialect without NULLS FIRST / LAST and without boolean
 * values: `predicateValue` renders the leading NULL-ness key, and a grouped
 * ORDER BY tests a calendar bucket's expression (T-SQL resolves no SELECT
 * alias inside an expression).
 */

const where: TSqlFragment = { sql: "1=1", params: [] };

describe("NULL-ness key via predicateValue", () => {
  it("renders the NULL-ness key only where the native placement differs", () => {
    expect(nullsOrderSql(tsql, '"x"', false, "first")).toBe('"x" ASC');
    expect(nullsOrderSql(tsql, '"x"', false, "last")).toBe(
      'CASE WHEN "x" IS NULL THEN 1 ELSE 0 END ASC, "x" ASC',
    );
    expect(nullsOrderSql(tsql, '"x"', true, "first")).toBe(
      'CASE WHEN "x" IS NULL THEN 1 ELSE 0 END DESC, "x" DESC',
    );
    expect(nullsOrderSql(tsql, '"x"', true, "last")).toBe('"x" DESC');
  });

  it("buildSelect: a $nulls entry places NULL through the key", () => {
    const r = buildSelect(tsql, "t", where, {
      $sort: { name: 1 },
      $nulls: { name: "last" },
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT * FROM "t" WHERE 1=1 ORDER BY CASE WHEN "name" IS NULL THEN 1 ELSE 0 END ASC, "name" ASC',
    );
  });
});

describe("grouped ORDER BY NULL-ness keys", () => {
  const bucketDialect: SqlDialect = {
    ...tsql,
    calendarBucket: (col, b) => `BUCKET(${col}, '${b.unit}')`,
  };
  const fd = { path: "openedAt", physicalName: "opened_at" } as TDbFieldMeta;
  const controls = (extra: Partial<DbControls>): DbControls =>
    ({
      $groupBy: ["d"],
      $select: new UniquSelect(
        [
          { $bucket: "day", $field: "opened_at", $as: "d" },
          { $fn: "sum", $field: "amount", $as: "total" },
        ] as never,
        undefined,
        [
          {
            alias: "d",
            field: "opened_at",
            unit: "day",
            tz: "UTC",
            weekStart: "mon",
            weekStartIso: 1,
            fd,
          },
        ],
      ),
      ...extra,
    }) as DbControls;

  it("a bucket alias tests its bucket expression, an aggregate alias its call", () => {
    const r = buildAggregateSelect(
      bucketDialect,
      "t",
      where,
      controls({ $sort: { d: 1, total: -1 }, $nulls: { d: "last", total: "first" } } as never),
    );
    expect(r.sql).toMatch(
      / ORDER BY CASE WHEN BUCKET\("opened_at", 'day'\) IS NULL THEN 1 ELSE 0 END ASC, "d" ASC, CASE WHEN SUM\("amount"\) IS NULL THEN 1 ELSE 0 END DESC, "total" DESC$/,
    );
  });

  it("MySQL-style (bucketAliasInHaving) keeps testing the bucket alias", () => {
    const r = buildAggregateSelect(
      { ...bucketDialect, predicateValue: undefined, bucketAliasInHaving: true },
      "t",
      where,
      controls({ $sort: { d: 1 }, $nulls: { d: "last" } } as never),
    );
    expect(r.sql).toMatch(/ ORDER BY \("d" IS NULL\) ASC, "d" ASC$/);
  });
});

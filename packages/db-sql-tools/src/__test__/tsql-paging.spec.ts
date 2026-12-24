import { describe, it, expect } from "vite-plus/test";
import {
  UniquSelect,
  type DbControls,
  type TViewColumnMapping,
  type TViewPlan,
} from "@atscript/db";

import { buildAggregateSelect } from "../agg";
import type { TSqlFragment } from "../dialect";
import { buildGeoSearchSelect } from "../geo";
import { buildPartitionedSelect, buildSelect } from "../sql-builder";
import { buildVectorSearchSelect } from "../vector";
import { buildCreateView } from "../view-builder";
import { resolverIn, tsql, typeOf } from "./tsql-dialect";

/**
 * Row paging, first-row joins, unordered windows and locking reads on a
 * T-SQL dialect: `paging` (text and params, skip bound first), `limitOne`,
 * `emptyOrderBy` and `readLockHint`.
 */

const where: TSqlFragment = { sql: '"status" = ?', params: ["open"] };

describe("paging", () => {
  it("buildSelect: an ordered page binds skip, then limit", () => {
    const r = buildSelect(tsql, "orders", where, {
      $sort: { id: 1 },
      $limit: 10,
      $skip: 20,
    } as DbControls);
    expect(r.sql).toBe(
      'SELECT * FROM "orders" WHERE "status" = ? ORDER BY "id" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(r.params).toEqual(["open", 20, 10]);
  });

  it("buildSelect: an unordered page gets the dialect's stand-in ORDER BY", () => {
    const r = buildSelect(tsql, "orders", where, { $limit: 5 } as DbControls);
    expect(r.sql).toBe(
      'SELECT * FROM "orders" WHERE "status" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(r.params).toEqual(["open", 0, 5]);
  });

  it("buildSelect: a skip alone has no FETCH; a default order counts as ordered", () => {
    const rank: TSqlFragment = { sql: '"score" DESC', params: [] };
    const r = buildSelect(tsql, "orders", where, { $skip: 3 } as DbControls, undefined, rank);
    expect(r.sql).toBe(
      'SELECT * FROM "orders" WHERE "status" = ? ORDER BY "score" DESC OFFSET ? ROWS',
    );
    expect(r.params).toEqual(["open", 3]);
  });

  it("buildSelect: no limit and no skip renders no paging", () => {
    const r = buildSelect(tsql, "orders", where, { $sort: { id: -1 } } as DbControls);
    expect(r.sql).toBe('SELECT * FROM "orders" WHERE "status" = ? ORDER BY "id" DESC');
    expect(r.params).toEqual(["open"]);
  });

  it("grouped query: paging follows HAVING and ORDER BY params", () => {
    const controls: DbControls = {
      $groupBy: ["currency"],
      $select: new UniquSelect(["currency", { $fn: "count", $field: "*", $as: "n" }] as never),
      $having: { n: { $gt: 1 } },
      $limit: 10,
      $skip: 30,
    } as DbControls;
    const r = buildAggregateSelect(tsql, "orders", where, controls);
    expect(r.sql).toBe(
      'SELECT "currency", COUNT(*) AS "n" FROM "orders" WHERE "status" = ? GROUP BY "currency" HAVING COUNT(*) > ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(r.params).toEqual(["open", 1, 30, 10]);
    const sorted = buildAggregateSelect(tsql, "orders", where, { ...controls, $sort: { n: -1 } });
    expect(sorted.sql).toMatch(/ ORDER BY "n" DESC OFFSET \? ROWS FETCH NEXT \? ROWS ONLY$/);
  });

  it("geo search: always ordered by distance", () => {
    const dist: TSqlFragment = { sql: "DIST(?)", params: ["pt"] };
    const r = buildGeoSearchSelect(
      tsql,
      "places",
      where,
      dist,
      { maxDistance: 500 },
      {
        $limit: 10,
        $skip: 10,
      },
    );
    expect(r.sql).toBe(
      'SELECT * FROM (SELECT "t".*, DIST(?) AS "__atscript_distance" FROM "places" AS "t" WHERE "status" = ?) AS "_g" ' +
        'WHERE "__atscript_distance" IS NOT NULL AND "__atscript_distance" <= ? ' +
        'ORDER BY "__atscript_distance" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(r.params).toEqual(["pt", "open", 500, 10, 10]);
  });

  it("vector search: always ordered by distance, a zero skip binds 0", () => {
    const source: TSqlFragment = { sql: "SELECT * FROM src", params: [] };
    const page = buildVectorSearchSelect(tsql, source, { limit: 5, skip: 15, maxDistance: 0.5 });
    expect(page.sql).toBe(
      'SELECT * FROM (SELECT * FROM src) AS "_v" WHERE "__atscript_distance" <= ? ORDER BY "__atscript_distance" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(page.params).toEqual([0.5, 15, 5]);
    const first = buildVectorSearchSelect(tsql, source, { limit: 5, skip: 0 });
    expect(first.sql).toMatch(
      / ORDER BY "__atscript_distance" ASC OFFSET \? ROWS FETCH NEXT \? ROWS ONLY$/,
    );
    expect(first.params).toEqual([0, 5]);
  });
});

describe("unordered windows (emptyOrderBy)", () => {
  it("buildPartitionedSelect: ROW_NUMBER() gets the stand-in ORDER BY without $sort", () => {
    const r = buildPartitionedSelect(tsql, "items", where, { $limit: 2 } as DbControls, ["owner"]);
    expect(r.sql).toBe(
      'SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY "owner" ORDER BY (SELECT NULL)) AS "__atscript_rn" FROM "items" WHERE "status" = ?) AS "__atscript_p" WHERE "__atscript_rn" > ? AND "__atscript_rn" <= ? ORDER BY "__atscript_rn"',
    );
    expect(r.params).toEqual(["open", 0, 2]);
  });

  it("buildPartitionedSelect: a $sort still orders the window", () => {
    const r = buildPartitionedSelect(tsql, "items", where, { $sort: { at: -1 } } as DbControls, [
      "owner",
    ]);
    expect(r.sql).toContain('ROW_NUMBER() OVER (PARTITION BY "owner" ORDER BY "at" DESC)');
  });
});

describe("first-row joins (limitOne)", () => {
  const resolve = resolverIn("tickets");
  const plan: TViewPlan = {
    entryType: typeOf("tickets"),
    entryTable: "tickets",
    joins: [
      {
        targetType: typeOf("Oldest"),
        targetTable: "issues",
        scope: "Oldest",
        condition: {
          left: { type: typeOf("Oldest"), field: "ticketId" },
          op: "$eq",
          right: { field: "id" },
        },
        kind: "left",
        first: {
          order: [{ ref: { type: typeOf("Oldest"), field: "raisedAt" }, desc: false }],
          key: "id",
        },
      },
    ],
    materialized: false,
  } as TViewPlan;
  const columns: TViewColumnMapping[] = [
    { viewColumn: "id", viewPath: "id", sourceTable: "tickets", sourceColumn: "id" },
  ];

  it("keeps the first row with the parameter-free clause", () => {
    expect(buildCreateView(tsql, "q", plan, columns, resolve)).toBe(
      'CREATE OR ALTER VIEW "q" AS SELECT "tickets"."id" AS "id" FROM "tickets" ' +
        'LEFT JOIN "issues" AS "Oldest" ON "Oldest"."id" = (SELECT "Oldest"."id" FROM "issues" AS "Oldest" ' +
        'WHERE "Oldest"."ticketId" = "tickets"."id" ORDER BY "Oldest"."raisedAt" ASC OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY)',
    );
  });
});

const lockSql = (mode: "update" | "share", wait: "block" | "nowait" | "skipLocked") =>
  buildSelect(tsql, "jobs", where, { $limit: 1 } as DbControls, { mode, wait }).sql;

describe("locking reads (readLockHint)", () => {
  it("hints the table in FROM and renders no trailing FOR clause", () => {
    expect(lockSql("update", "block")).toBe(
      'SELECT * FROM "jobs" WITH (UPDLOCK, ROWLOCK) WHERE "status" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
    expect(lockSql("share", "block")).toContain('FROM "jobs" WITH (REPEATABLEREAD, ROWLOCK) WHERE');
    expect(lockSql("update", "nowait")).toContain("WITH (UPDLOCK, ROWLOCK, NOWAIT) WHERE");
    expect(lockSql("share", "skipLocked")).toContain(
      "WITH (REPEATABLEREAD, ROWLOCK, READPAST) WHERE",
    );
    expect(lockSql("update", "skipLocked")).not.toContain("FOR ");
  });

  it("a derived source keeps the trailing clause (locks are refused on views)", () => {
    const derived = { sql: '(SELECT * FROM "jobs") AS "v"', hint: "" };
    const r = buildSelect(tsql, derived, where, undefined, { mode: "update", wait: "block" });
    expect(r.sql).toBe('SELECT * FROM (SELECT * FROM "jobs") AS "v" WHERE "status" = ? FOR UPDATE');
  });
});

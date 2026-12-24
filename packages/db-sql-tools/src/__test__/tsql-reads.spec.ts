import { describe, it, expect } from "vite-plus/test";
import { UniquSelect, type DbControls, type TDbFieldMeta } from "@atscript/db";

import { buildAggregateSelect } from "../agg";
import { finalizeParams, type SqlDialect, type TSqlFragment } from "../dialect";
import { buildPartitionedSelect } from "../sql-builder";
import { tsql } from "./tsql-dialect";

/**
 * Reads on a T-SQL dialect: per-partition reads with extra SELECT-list items
 * (exact DECIMAL text), the frame of the `first` / `last` window
 * (`orderedWindowFrame`) and `@pN` numbering without a full dialect.
 */

const where: TSqlFragment = { sql: '"status" = ?', params: ["open"] };
const framed: SqlDialect = { ...tsql, orderedWindowFrame: " ROWS UNBOUNDED PRECEDING" };

describe("buildPartitionedSelect extraColumns", () => {
  const exact = 'CONVERT(VARCHAR(48), "price") AS "__as_d0"';

  it("appends the items after the projection, before the row number", () => {
    const r = buildPartitionedSelect(
      tsql,
      "items",
      where,
      { $select: { asArray: ["id", "price"] } as UniquSelect, $skip: 1, $limit: 2 } as DbControls,
      ["owner"],
      exact,
    );
    expect(r.sql).toBe(
      'SELECT * FROM (SELECT "id", "price", CONVERT(VARCHAR(48), "price") AS "__as_d0", ' +
        'ROW_NUMBER() OVER (PARTITION BY "owner" ORDER BY (SELECT NULL)) AS "__atscript_rn" ' +
        'FROM "items" WHERE "status" = ?) AS "__atscript_p" ' +
        'WHERE "__atscript_rn" > ? AND "__atscript_rn" <= ? ORDER BY "__atscript_rn"',
    );
    expect(r.params).toEqual(["open", 1, 3]);
  });

  it("follows a whole-row projection; absent, the SELECT list is the projection", () => {
    const controls = { $sort: { at: -1 } } as DbControls;
    const r = buildPartitionedSelect(tsql, "items", where, controls, ["owner"], exact);
    expect(r.sql).toContain(
      'SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0", ROW_NUMBER() OVER (PARTITION BY "owner" ORDER BY "at" DESC)',
    );
    expect(r.params).toEqual(["open", 0]);
    expect(buildPartitionedSelect(tsql, "items", where, controls, ["owner"]).sql).toContain(
      'SELECT *, ROW_NUMBER() OVER (PARTITION BY "owner" ORDER BY "at" DESC)',
    );
  });
});

describe("first / last window frame (orderedWindowFrame)", () => {
  const sources = new Map([["note", { designType: "string" } as TDbFieldMeta]]);
  const controls = {
    $groupBy: ["qty"],
    $select: new UniquSelect(
      [
        "qty",
        { $fn: "first", $field: "note", $as: "firstNote" },
        { $fn: "last", $field: "note", $as: "lastNote" },
      ] as never,
      undefined,
      undefined,
      { sources, rowOrder: [{ column: "title", desc: false, nulls: "last" }] },
    ),
  } as DbControls;

  it("follows the ORDER BY list of both the first and the last window", () => {
    const r = buildAggregateSelect(framed, "orders", where, controls);
    expect(r.sql).toBe(
      'SELECT "qty", MIN("__as_fl0") AS "firstNote", MIN("__as_fl1") AS "lastNote" FROM (SELECT "qty", ' +
        'FIRST_VALUE("note") OVER (PARTITION BY "qty" ORDER BY CASE WHEN "title" IS NULL THEN 1 ELSE 0 END ASC, "title" ASC ROWS UNBOUNDED PRECEDING) AS "__as_fl0", ' +
        'FIRST_VALUE("note") OVER (PARTITION BY "qty" ORDER BY CASE WHEN "title" IS NULL THEN 1 ELSE 0 END DESC, "title" DESC ROWS UNBOUNDED PRECEDING) AS "__as_fl1" ' +
        'FROM "orders" WHERE "status" = ?) AS "__as_rows" GROUP BY "qty"',
    );
    expect(r.params).toEqual(["open"]);
  });

  it("absent, the window keeps the default frame", () => {
    const r = buildAggregateSelect(tsql, "orders", where, controls);
    expect(r.sql).toContain(
      'FIRST_VALUE("note") OVER (PARTITION BY "qty" ORDER BY CASE WHEN "title" IS NULL THEN 1 ELSE 0 END ASC, "title" ASC) AS "__as_fl0"',
    );
    expect(r.sql).not.toContain("ROWS UNBOUNDED");
  });
});

describe("finalizeParams with a placeholder only", () => {
  it("numbers `?` as @pN without a dialect object", () => {
    const r = finalizeParams(
      { paramPlaceholder: (i) => `@p${i}` },
      { sql: 'SELECT N\'?\' AS "q?" WHERE "a" = ? AND "b" IN (?, ?)', params: [1, 2, 3] },
    );
    expect(r.sql).toBe('SELECT N\'?\' AS "q?" WHERE "a" = @p1 AND "b" IN (@p2, @p3)');
    expect(r.params).toEqual([1, 2, 3]);
  });
});

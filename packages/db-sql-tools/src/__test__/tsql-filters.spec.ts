import { describe, it, expect } from "vite-plus/test";
import type { DbControls, TViewColumnMapping, TViewPlan } from "@atscript/db";

import { finalizeParams, type SqlDialect } from "../dialect";
import { buildWhere } from "../filter-builder";
import { likeEscape, regexToLike, tryRegexToLike } from "../regex";
import { buildSelect } from "../sql-builder";
import { buildCreateView } from "../view-builder";
import { resolverIn, tsql, typeOf } from "./tsql-dialect";

/**
 * Filters on a T-SQL dialect: long `$in` / `$nin` lists (`inList`), boolean
 * literals in view predicates (`booleanLiteral`), regex → LIKE with `[`
 * escaped, and the driver's `?` → `@pN` numbering over T-SQL text.
 */

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("long $in / $nin lists (inList)", () => {
  it("a list the dialect keeps renders one placeholder per value", () => {
    const r = buildWhere(tsql, { id: { $in: range(200) } });
    expect(r.sql).toBe(
      `"id" IN (${range(200)
        .map(() => "?")
        .join(", ")})`,
    );
    expect(r.params).toEqual(range(200));
  });

  it("a longer list renders the dialect's one-param form", () => {
    expect(buildWhere(tsql, { id: { $in: range(201) } })).toEqual({
      sql: '"id" IN (SELECT value FROM OPENJSON(?))',
      params: [JSON.stringify(range(201))],
    });
    expect(buildWhere(tsql, { id: { $nin: range(300) } })).toEqual({
      sql: '"id" NOT IN (SELECT value FROM OPENJSON(?))',
      params: [JSON.stringify(range(300))],
    });
  });

  it("$or equalities on one field are merged into $in first", () => {
    const r = buildWhere(tsql, { $or: range(250).map((id) => ({ id })) } as never);
    expect(r).toEqual({
      sql: '("id" IN (SELECT value FROM OPENJSON(?)))',
      params: [JSON.stringify(range(250))],
    });
  });

  it("empty lists keep their constant predicates", () => {
    expect(buildWhere(tsql, { id: { $in: [] } }).sql).toBe("0=1");
    expect(buildWhere(tsql, { id: { $nin: [] } }).sql).toBe("1=1");
  });
});

describe("boolean literals in view predicates (booleanLiteral)", () => {
  const resolve = resolverIn("tasks");
  const columns: TViewColumnMapping[] = [
    { viewColumn: "id", viewPath: "id", sourceTable: "tasks", sourceColumn: "id" },
  ];

  it("renders 1 / 0 in WHERE, IN lists and join conditions", () => {
    const plan = {
      entryType: typeOf("tasks"),
      entryTable: "tasks",
      joins: [
        {
          targetType: typeOf("users"),
          targetTable: "users",
          scope: "users",
          condition: {
            $and: [
              {
                left: { type: typeOf("users"), field: "id" },
                op: "$eq",
                right: { field: "owner" },
              },
              { left: { type: typeOf("users"), field: "active" }, op: "$ne", right: false },
            ],
          },
        },
      ],
      filter: {
        $or: [
          { left: { field: "done" }, op: "$eq", right: true },
          { left: { field: "flag" }, op: "$in", right: [true, false] },
        ],
      },
      materialized: false,
    } as unknown as TViewPlan;
    expect(buildCreateView(tsql, "open_tasks", plan, columns, resolve)).toBe(
      'CREATE OR ALTER VIEW "open_tasks" AS SELECT "tasks"."id" AS "id" FROM "tasks" ' +
        'JOIN "users" ON "users"."id" = "tasks"."owner" AND "users"."active" != 0 ' +
        'WHERE ("tasks"."done" = 1 OR "tasks"."flag" IN (1, 0))',
    );
  });
});

describe("regex → LIKE", () => {
  it("escapes [ for T-SQL only when asked", () => {
    expect(regexToLike("^a\\[1\\]_%$")).toBe("a[1]\\_\\%");
    expect(regexToLike("^a\\[1\\]_%$", { brackets: true })).toBe("a\\[1]\\_\\%");
    expect(likeEscape("50%_[x]\\", { brackets: true })).toBe("50\\%\\_\\[x]\\\\");
    expect(likeEscape("50%_[x]\\")).toBe("50\\%\\_[x]\\\\");
  });

  it("tryRegexToLike answers undefined where regexToLike throws", () => {
    expect(tryRegexToLike("^Ali")).toBe("Ali%");
    expect(tryRegexToLike("son$", { brackets: true })).toBe("%son");
    for (const pattern of ["^[ab]$", "a|b", "\\d+", "x+", "trailing\\"]) {
      expect(tryRegexToLike(pattern)).toBeUndefined();
      expect(() => regexToLike(pattern)).toThrow(/regex/i);
    }
  });

  it("the dialect's $regex binds the bracket-escaped pattern", () => {
    expect(buildWhere(tsql, { code: { $regex: "^A\\[0\\]" } })).toEqual({
      sql: `"code" LIKE ? ESCAPE '\\'`,
      params: ["A\\[0]%"],
    });
  });
});

describe("driver numbering (finalizeParams with @pN)", () => {
  const numbered: SqlDialect = { ...tsql, paramPlaceholder: (i) => `@p${i}` };

  it("numbers T-SQL text, skipping N'…' literals and quoted identifiers", () => {
    const fragment = {
      sql: `SELECT "a?b" FROM "t" WHERE "c" = N'it''s ?' AND "d" = ? AND "j" = N'$."k?"' AND "e" IN (SELECT value FROM OPENJSON(?))`,
      params: [1, "[2]"],
    };
    expect(finalizeParams(numbered, fragment)).toEqual({
      sql: `SELECT "a?b" FROM "t" WHERE "c" = N'it''s ?' AND "d" = @p1 AND "j" = N'$."k?"' AND "e" IN (SELECT value FROM OPENJSON(@p2))`,
      params: [1, "[2]"],
    });
  });

  it("numbers a built statement in bind order", () => {
    const built = buildSelect(tsql, "t", buildWhere(tsql, { name: "x?" }), {
      $sort: { id: 1 },
      $skip: 5,
      $limit: 10,
    } as DbControls);
    expect(finalizeParams(numbered, built)).toEqual({
      sql: 'SELECT * FROM "t" WHERE "name" = @p1 ORDER BY "id" ASC OFFSET @p2 ROWS FETCH NEXT @p3 ROWS ONLY',
      params: ["x?", 5, 10],
    });
  });
});

import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import { ALL_VIEW_CAPABILITIES, DbSpace } from "@atscript/db";
import type { TDbFieldMeta } from "@atscript/db";

import { mssqlDialect, mssqlJsonExtract } from "../dialect";
import { MssqlAdapter } from "../mssql-adapter";
import {
  VIEW_DEFINITION_SQL,
  exactColumns,
  exactViewColumns,
  renderView,
  sameViewDefinition,
  viewCreateError,
} from "../views";
import { createMockDriver, prepareFixtures, serverError } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/views.as");
});

/** A space of `MssqlAdapter`s over a mock driver, the fixture tables registered. */
function bindSpace(options?: TMockDriverOptions) {
  const driver = createMockDriver(options);
  const space = new DbSpace(() => new MssqlAdapter(driver));
  for (const name of ["VwOrder", "VwIssue", "VwShopOrder"]) void space.getTable(fx[name]);
  return { driver, space };
}

/** The statement `ensureTable()` of view `name` runs (no stored definition). */
async function created(name: string, options?: TMockDriverOptions): Promise<string> {
  const { driver, space } = bindSpace(options);
  await space.getView(fx[name]).getAdapter().ensureTable();
  const ddl = driver.calls.filter((c) => c.method === "exec").map((c) => c.sql);
  return ddl[ddl.length - 1]!;
}

/** A column field of `designType` (no annotations). */
const field = (path: string, designType: string) =>
  ({
    path,
    physicalName: path,
    designType,
    storage: "column",
    type: { metadata: new Map() },
  }) as unknown as TDbFieldMeta;

describe("view statements", () => {
  it("first-row joins: the correlated pick with OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY, aliased", async () => {
    expect(await created("VwOrderWorst")).toBe(
      `CREATE OR ALTER VIEW "vw_order_worst" AS SELECT "vw_orders"."id" AS "id", "VwWorst"."id" AS "worstId", "VwWorst"."sev" AS "worstSev" FROM "vw_orders" LEFT JOIN "vw_issues" AS "VwWorst" ON "VwWorst"."id" = (SELECT "VwWorst"."id" FROM "vw_issues" AS "VwWorst" WHERE "VwWorst"."orderId" = "vw_orders"."id" ORDER BY "VwWorst"."sev" DESC, "VwWorst"."raisedAt" ASC, "VwWorst"."id" ASC OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY)`,
    );
    expect(await created("VwOrderWorstInner")).toContain(` FROM "vw_orders" JOIN "vw_issues" AS `);
  });

  it("aggregates follow the grouped-query rules: the source field's casts, exact sums, NULLIF computes, HAVING expressions", async () => {
    expect(await created("VwGrpTotals")).toBe(
      `CREATE OR ALTER VIEW "vw_grp_totals" AS SELECT "vw_orders"."grp" AS "grp", COUNT(*) AS "n", COUNT(DISTINCT "vw_orders"."qty") AS "kinds", ` +
        `COALESCE(SUM(CASE WHEN "vw_orders"."done" = 1 THEN CAST("vw_orders"."qty" AS FLOAT) END), 0) AS "doneQty", ` +
        `SUM(CAST("vw_orders"."qty" AS FLOAT)) AS "qtySum", AVG(CAST("vw_orders"."qty" AS FLOAT)) AS "qtyAvg", ` +
        `SUM("vw_orders"."price") AS "priceSum", AVG(CAST("vw_orders"."tiny" AS DECIMAL(38, 12))) AS "tinyAvg", ` +
        `SUM(CAST("vw_orders"."big" AS DECIMAL(38, 0))) AS "bigSum", AVG(CAST("vw_orders"."big" AS DECIMAL(38, 0))) AS "bigAvg", ` +
        `SUM(CAST("vw_orders"."stamp" AS DECIMAL(38, 0))) AS "stampSum", ` +
        `MIN(CAST("vw_orders"."done" AS TINYINT)) AS "allDone", MAX(CAST("vw_orders"."done" AS TINYINT)) AS "anyDone", ` +
        `(CAST(COALESCE(SUM(CASE WHEN "vw_orders"."done" = 1 THEN CAST("vw_orders"."qty" AS FLOAT) END), 0) AS FLOAT) / NULLIF(CAST(SUM(CAST("vw_orders"."qty" AS FLOAT)) AS FLOAT), 0)) AS "doneShare" ` +
        `FROM "vw_orders" GROUP BY "vw_orders"."grp" HAVING COUNT(*) > 0`,
    );
  });

  it("without a space (no source fields), only the exact kind decides", () => {
    const space = new DbSpace(() => new MssqlAdapter(createMockDriver()));
    const ddl = renderView(space.getView(fx.VwGrpTotals) as any, "v", mssqlDialect);
    expect(ddl).toContain(`AVG("vw_orders"."tiny") AS "tinyAvg"`);
    expect(ddl).toContain(`SUM(CAST("vw_orders"."stamp" AS FLOAT)) AS "stampSum"`);
    expect(ddl).toContain(`MIN("vw_orders"."done") AS "allDone"`);
  });

  it("a view over a view, a boolean filter as `= 1`, JSON leaves and a primitive JSON root", async () => {
    expect(await created("VwGrpBig")).toBe(
      `CREATE OR ALTER VIEW "vw_grp_big" AS SELECT "vw_grp_totals"."grp" AS "grp", "vw_grp_totals"."n" AS "n", "vw_grp_totals"."bigSum" AS "bigSum" FROM "vw_grp_totals" WHERE "vw_grp_totals"."n" > 1`,
    );
    const lax = { info: { compatibilityLevel: 160 } };
    const docs = await created("VwDoneDocs", lax);
    expect(docs).toContain(
      `TRY_CAST(JSON_VALUE("vw_orders"."doc", N'$."score"') AS FLOAT) AS "score"`,
    );
    expect(docs).toContain(
      `TRY_CAST(JSON_VALUE(N'[' + "vw_orders"."level" + N']', N'$[0]') AS FLOAT) AS "level"`,
    );
    expect(docs).toContain(` WHERE "vw_orders"."done" = 1`);
    expect(await created("VwTagTotals", lax)).toContain(
      `GROUP BY JSON_VALUE("vw_orders"."doc", N'$."nested"."tag"') HAVING JSON_VALUE("vw_orders"."doc", N'$."nested"."tag"') != N'skip' AND SUM(`,
    );
  });

  // WHY: rule 23 — at compatibility level 170 (2025, Azure SQL) a view reads JSON leaves by
  // their JSON type, so a stored "5" is no number (as-test 123.1 row 5, 123.4).
  it("JSON leaves are typed at compatibility level 170", async () => {
    const docs = await created("VwDoneDocs");
    const score = mssqlJsonExtract(`"vw_orders"."doc"`, ["score"], "number", true);
    expect(docs).toContain(`${score} AS "score"`);
    const level = mssqlJsonExtract(`"vw_orders"."level"`, [], "number", true);
    expect(docs).toContain(`${level} AS "level"`);
    const tag = mssqlJsonExtract(`"vw_orders"."doc"`, ["nested", "tag"], "string", true);
    expect(await created("VwTagTotals")).toContain(`GROUP BY ${tag} HAVING ${tag} != N'skip'`);
  });

  it("a view in a schema: the schema first, schema-qualified sources", async () => {
    const { driver, space } = bindSpace();
    await space.getView(fx.VwShopTotals).getAdapter().ensureTable();
    expect(driver.calls.filter((c) => c.method === "exec").map((c) => c.sql)).toEqual([
      `IF SCHEMA_ID(N'vw_shop') IS NULL EXEC(N'CREATE SCHEMA "vw_shop"')`,
      `CREATE OR ALTER VIEW "vw_shop"."vw_shop_totals" AS SELECT "vw_shop_orders"."grp" AS "grp", SUM("vw_shop_orders"."price") AS "total" FROM "vw_shop"."vw_shop_orders" AS "vw_shop_orders" GROUP BY "vw_shop_orders"."grp"`,
    ]);
  });

  it("a matches predicate fails before any statement", async () => {
    const { driver, space } = bindSpace();
    await expect(space.getView(fx.VwMatches).getAdapter().ensureTable()).rejects.toThrow(
      "matches is not supported in view predicates",
    );
    expect(driver.calls).toEqual([]);
  });

  it("the root of a primitive JSON column reads as the one item of an array", () => {
    expect(mssqlJsonExtract(`"c"`, [], "string")).toBe(`JSON_VALUE(N'[' + "c" + N']', N'$[0]')`);
    expect(mssqlJsonExtract(`"c"`, [], "boolean")).toBe(
      `CASE JSON_VALUE(N'[' + "c" + N']', N'$[0]') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END`,
    );
  });
});

describe("create or alter only when the definition differs", () => {
  it("compares the stored text without its CREATE [OR ALTER] VIEW prefix", () => {
    const ddl = `CREATE OR ALTER VIEW "v" AS SELECT 1 AS "a"`;
    expect(sameViewDefinition(`CREATE   VIEW "v" AS SELECT 1 AS "a"`, ddl)).toBe(true);
    expect(sameViewDefinition(`create view "v" AS SELECT 1 AS "a"`, ddl)).toBe(true);
    expect(sameViewDefinition(`CREATE   VIEW "v" AS SELECT 1  AS "a"`, ddl)).toBe(false);
    expect(sameViewDefinition(`CREATE   VIEW "v" AS SELECT 2 AS "a"`, ddl)).toBe(false);
  });

  it("runs no DDL when the stored definition matches; one CREATE OR ALTER otherwise", async () => {
    const ddl = await created("VwOrderWorst");
    const stored = ddl.replace("CREATE OR ALTER VIEW", "CREATE   VIEW");
    const { driver, space } = bindSpace({ all: [[VIEW_DEFINITION_SQL, [{ d: stored }]]] });
    const adapter = space.getView(fx.VwOrderWorst).getAdapter();
    await adapter.ensureTable();
    expect(driver.calls.map((c) => [c.method, c.sql, c.params])).toEqual([
      ["get", VIEW_DEFINITION_SQL, [`"vw_order_worst"`]],
    ]);
    const changed = bindSpace({ all: [[VIEW_DEFINITION_SQL, [{ d: `${stored} ` }]]] });
    await changed.space.getView(fx.VwOrderWorst).getAdapter().ensureTable();
    expect(changed.driver.calls.map((c) => c.method)).toEqual(["get", "exec"]);
    expect(changed.driver.calls[1]!.sql).toBe(ddl);
  });

  it("8117 (min / max of a BIT) names the view; other errors pass through", async () => {
    const bit = serverError(8117, "Operand data type bit is invalid for min operator.");
    expect((viewCreateError("v", bit) as Error).message).toBe(
      `View "v": SQL Server cannot take min / max of a boolean value (Operand data type bit is invalid for min operator.)`,
    );
    const other = serverError(208, "Invalid object name");
    expect(viewCreateError("v", other)).toBe(other);
    const { space } = bindSpace({
      execError: (sql) => (sql.startsWith("CREATE OR") ? bit : undefined),
    });
    await expect(space.getView(fx.VwOrderWorst).getAdapter().ensureTable()).rejects.toThrow(
      `View "vw_order_worst": SQL Server cannot take min / max`,
    );
  });
});

describe("reads", () => {
  it("a table's decimal columns are exact (a long reads exactly anyway)", () => {
    expect([
      ...exactColumns([field("d", "decimal"), field("l", "long"), field("n", "number")]),
    ]).toEqual([["d", "DECIMAL(10,2)"]]);
  });

  it("a view's decimal and long columns are exact by what they hold: read as text (style 2), compared through a DECIMAL cast", async () => {
    const { driver, space } = bindSpace();
    await space
      .getView(fx.VwGrpBig)
      .findMany({ filter: { bigSum: "18014398509481986" }, controls: {} });
    const [read] = driver.calls;
    expect(read!.sql).toBe(
      `SELECT *, CONVERT(VARCHAR(48), "bigSum", 2) AS "__as_d0" FROM "vw_grp_big" WHERE "bigSum" = CAST(? AS DECIMAL(38, 0))`,
    );
  });

  // WHY: a decimal / long view field over a number source holds a FLOAT, which
  // CONVERT printed with 6 digits ("1.23457e+006"); a MONEY one lost 2 decimals
  it("a view column holding a FLOAT is no exact column; a projected or aggregated MONEY is one", async () => {
    const ve = await import("./fixtures/view-exact.as");
    const space = new DbSpace(() => new MssqlAdapter(createMockDriver()));
    void space.getTable(ve.VeItem);
    const exact = (type: unknown) =>
      [...exactViewColumns(space.getView(type as never), space)].map(([name]) => name);
    expect(exact(ve.VeMoney)).toEqual(["amt", "tiny"]);
    expect(exact(ve.VeMoneyAgg)).toEqual(["total", "low", "high", "mean"]);
    // sums and averages of numbers are FLOATs; the sum of a BIGINT column is a DECIMAL(38, 0)
    expect(exact(ve.VeFloatAgg)).toEqual(["stampSum"]);
    // without the space the BIGINT source is not known
    expect([...exactViewColumns(space.getView(ve.VeFloatAgg))]).toEqual([]);
    expect(exactViewColumns(space.getView(ve.VeMoney)).get("amt")).toBe("");
  });

  it("a source the space refuses renders without its field types, with a warning", () => {
    const { space } = bindSpace();
    const totals = space.getView(fx.VwGrpTotals);
    const refusing = {
      get: () => {
        throw new Error("space closed");
      },
    } as unknown as DbSpace;
    const warn = vi.fn();
    const ddl = renderView(totals, "vw_grp_totals", mssqlDialect, refusing, { warn } as never);
    expect(ddl).toBe(renderView(totals, "vw_grp_totals", mssqlDialect));
    expect(warn.mock.calls).toEqual([
      [
        `[atscript/db-mssql] View "vw_grp_totals": its source "vw_orders" is refused by the space, so its aggregates go without the source's field types (space closed)`,
      ],
    ]);
  });
});

describe("capabilities", () => {
  it("renders computed columns and first-row joins; ensureTable stays a prototype method (the base guard wraps it)", () => {
    const { space } = bindSpace();
    const adapter = space.getView(fx.VwOrderWorst).getAdapter() as MssqlAdapter;
    expect(adapter.viewCapabilities()).toBe(ALL_VIEW_CAPABILITIES);
    expect(adapter.supportsNativeViews()).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(MssqlAdapter.prototype, "ensureTable")).toBe(true);
  });
});

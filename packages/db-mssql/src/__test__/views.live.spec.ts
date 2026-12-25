import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { VIEW_DEFINITION_SQL, renderView } from "../views";
import { mssqlDialect } from "../dialect";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Managed views on a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): first-row joins (ties, NULL order, inner),
// aggregate views (exact decimal and long columns, a decimal average with 4
// more decimals, boolean min / max, computed columns), a view over a view, a
// view in a schema, JSON leaves (rule 23: by their JSON type on 2025, lax on
// 2022 — a leaf of another JSON type converts), a primitive JSON root; an
// unchanged view is never altered, a changed one is altered in place, a
// `matches` filter creates nothing.

const DB = "atscript_3b_views";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);
const view = (type: unknown): any => space.getView(type as any);
const rows = (type: unknown, controls: object = {}, filter: object = {}) =>
  view(type).findMany({ filter, controls }) as Promise<Array<Record<string, any>>>;

/** The groups of `vw_grp_totals` that `filter` matches. */
const grps = async (filter: object) =>
  (await rows(fx.VwGrpTotals, { $sort: { grp: 1 }, $select: ["grp"] }, filter)).map((r) => r.grp);

const MANAGED = [
  "VwOrder",
  "VwIssue",
  "VwShopOrder",
  "VwOrderWorst",
  "VwOrderWorstInner",
  "VwGrpTotals",
  "VwGrpBig",
  "VwDoneDocs",
  "VwTagTotals",
  "VwShopTotals",
];

/** JSON documents written raw (no validation): as-test 123.1's rows, ids 11–18, group `j`. */
const DOCS: Array<[id: number, doc: string | null, level: string | null]> = [
  [11, `{"name":"Ann","score":10,"active":true,"nested":{"tag":"red"}}`, "9"],
  [12, `{"name":"Bob","score":2.5,"active":false,"nested":{"tag":"red"}}`, `"7"`],
  [13, `{"name":null,"score":null,"active":null,"nested":{"tag":null}}`, "null"],
  [14, `{}`, null],
  [15, `{"name":5,"score":"5","active":"true","nested":{"tag":true}}`, null],
  [16, `{"name":["Ann"],"score":{"v":1},"active":1,"nested":"blue"}`, null],
  [17, null, null],
  [18, `{"name":"","score":0,"active":false,"nested":{"tag":"skip"}}`, "0"],
];

/** `modify_date` and `object_id` of the view `name`. */
async function viewObject(name: string): Promise<{ id: number; modified: Date } | undefined> {
  const row = await driver.get<{ id: number; modified: Date }>(
    `SELECT object_id AS "id", modify_date AS "modified" FROM sys.views WHERE object_id = OBJECT_ID(?)`,
    [name],
  );
  return row ?? undefined;
}

describe.skipIf(!reachable)("[mssql live] views", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/views.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const types = MANAGED.map((name) => fx[name]);
    expectSynced(await new SchemaSync(space).run(types, { force: true }));
    await expectInSync(space, types);
    await table(fx.VwOrder).insertMany([
      {
        id: 1,
        grp: "a",
        price: "1.10",
        tiny: "0.00000000",
        big: "9007199254740993",
        qty: 2,
        stamp: 1,
        done: true,
        level: 9,
      },
      {
        id: 2,
        grp: "a",
        price: "2.20",
        tiny: "0.00000005",
        big: "9007199254740993",
        qty: 5,
        stamp: 2,
        done: false,
      },
      { id: 3, grp: "b", qty: 7, done: true },
      { id: 4, grp: "c", qty: 0, done: false },
    ]);
    for (const [id, doc, level] of DOCS) {
      await driver.run(
        `INSERT INTO "vw_orders" ("id", "grp", "qty", "done", "doc", "level") VALUES (?, N'j', 1, 1, ?, ?)`,
        [id, doc, level],
      );
    }
    await table(fx.VwIssue).insertMany([
      { id: 10, orderId: 1, sev: 2, raisedAt: 100, title: "x" },
      { id: 11, orderId: 1, sev: 3, raisedAt: 200, title: "x" },
      { id: 12, orderId: 1, sev: 3, raisedAt: 150, title: "x" },
      { id: 20, orderId: 2, raisedAt: 100, title: "x" },
      { id: 21, orderId: 2, sev: 1, raisedAt: 300, title: "x" },
      { id: 31, orderId: 3, raisedAt: 100, title: "x" },
      { id: 30, orderId: 3, raisedAt: 100, title: "x" },
    ]);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("first-row joins: severity desc (NULL last), then oldest, then the key; inner drops unmatched", async () => {
    expect(await rows(fx.VwOrderWorst, { $sort: { id: 1 } }, { id: { $lt: 5 } })).toEqual([
      { id: 1, worstId: 12, worstSev: 3 },
      { id: 2, worstId: 21, worstSev: 1 },
      { id: 3, worstId: 30, worstSev: null },
      { id: 4, worstId: null, worstSev: null },
    ]);
    expect(await rows(fx.VwOrderWorstInner, { $sort: { id: 1 } })).toEqual([
      { id: 1, worstId: 12 },
      { id: 2, worstId: 21 },
      { id: 3, worstId: 30 },
    ]);
  });

  it("aggregate view: exact decimal and long columns, booleans, computed columns", async () => {
    const totals = await rows(fx.VwGrpTotals, { $sort: { grp: 1 } }, { grp: { $ne: "j" } });
    expect(totals).toEqual([
      {
        grp: "a",
        n: 2,
        kinds: 2,
        doneQty: 2,
        qtySum: 7,
        qtyAvg: 3.5,
        priceSum: "3.30",
        tinyAvg: "0.000000025000",
        bigSum: "18014398509481986",
        bigAvg: "9007199254740993.000000",
        stampSum: 3,
        allDone: false,
        anyDone: true,
        doneShare: 2 / 7,
      },
      expect.objectContaining({ grp: "b", n: 1, doneQty: 7, qtyAvg: 7, doneShare: 1 }),
      expect.objectContaining({ grp: "c", n: 1, doneQty: 0, qtySum: 0, doneShare: null }),
    ]);
    expect(totals[1]).toMatchObject({ priceSum: null, bigSum: null, allDone: true, anyDone: true });
  });

  it("exact view columns compare by value", async () => {
    expect(await grps({ bigSum: "18014398509481986" })).toEqual(["a"]);
    expect(await grps({ bigSum: { $gt: "18014398509481985" } })).toEqual(["a"]);
    expect(await grps({ priceSum: { $gt: "3.299" } })).toEqual(["a"]);
    expect(await grps({ tinyAvg: "0.000000025" })).toEqual(["a"]);
    expect(await grps({ anyDone: true, allDone: false })).toEqual(["a"]);
  });

  it("a view over a view reads the inner view's exact long sum", async () => {
    expect(await rows(fx.VwGrpBig, { $sort: { grp: 1 } })).toEqual([
      { grp: "a", n: 2, bigSum: "18014398509481986" },
      { grp: "j", n: 8, bigSum: null },
    ]);
  });

  it("an aggregation view groups by a decimal-free key in its own schema", async () => {
    await table(fx.VwShopOrder).insertMany([
      { id: 1, grp: "x", price: "0.10" },
      { id: 2, grp: "x", price: "0.20" },
    ]);
    expect(await rows(fx.VwShopTotals)).toEqual([{ grp: "x", total: "0.30" }]);
  });

  // WHY: rule 23 — on 2025 (compatibility level 170) a leaf of another JSON type reads null, as
  // on the other databases (as-test 123.1 row 5); 2022 cannot tell "5" from 5, so it converts.
  it("JSON leaves: declared types read, containers read null, other scalars by the server", async () => {
    const typed = (await driver.serverInfo()).compatibilityLevel >= 170;
    const docs = await rows(fx.VwDoneDocs, { $sort: { id: 1 } }, { id: { $gte: 11 } });
    const pick = (id: number) => {
      const row = docs.find((r) => r.id === id)!;
      return ["name", "score", "active", "tag", "level"].map((k) => row[k] ?? null);
    };
    expect(pick(11)).toEqual(["Ann", 10, true, "red", 9]);
    // `level` holds the JSON string "7"
    expect(pick(12)).toEqual(["Bob", 2.5, false, "red", typed ? null : 7]);
    expect(pick(13)).toEqual([null, null, null, null, null]);
    expect(pick(14)).toEqual([null, null, null, null, null]);
    expect(pick(15)).toEqual(typed ? [null, null, null, null, null] : ["5", 5, true, "true", null]);
    expect(pick(16)).toEqual([null, null, null, null, null]);
    expect(pick(17)).toEqual([null, null, null, null, null]);
    expect(pick(18)).toEqual(["", 0, false, "skip", 0]);
    expect(
      await rows(
        fx.VwDoneDocs,
        { $sort: { score: -1 }, $select: ["id", "score"] },
        {
          score: { $gte: 0 },
          active: false,
        },
      ),
    ).toEqual([
      { id: 12, score: 2.5 },
      { id: 18, score: 0 },
    ]);
    // the boolean view filter: only done rows
    expect((await rows(fx.VwDoneDocs, { $select: ["id"] }, { id: { $lt: 5 } })).length).toBe(2);
  });

  // WHY: as-test 123.4 — on 2025 row 15's `true` tag and `"5"` score read null, so it makes no group.
  it("JSON leaves as GROUP BY key, SUM source and HAVING operand", async () => {
    const typed = (await driver.serverInfo()).compatibilityLevel >= 170;
    expect(await rows(fx.VwTagTotals, { $sort: { tag: 1 } })).toEqual([
      { tag: "red", total: 12.5, items: 2 },
      // lax on 2022: row 15's `true` tag and `"5"` score convert
      ...(typed ? [] : [{ tag: "true", total: 5, items: 1 }]),
    ]);
  });

  it("an unchanged view is not altered; a changed one is altered in place", async () => {
    const name = '"vw_order_worst"';
    const before = await viewObject(name);
    await view(fx.VwOrderWorst).getAdapter().ensureTable();
    expect(await viewObject(name)).toEqual(before);
    await driver.exec(`CREATE OR ALTER VIEW "vw_order_worst" AS SELECT 1 AS "id"`);
    await view(fx.VwOrderWorst).getAdapter().ensureTable();
    expect((await viewObject(name))?.id).toBe(before?.id);
    const stored = await driver.get<{ d: string }>(VIEW_DEFINITION_SQL, [name]);
    expect(stored?.d).toBe(
      renderView(view(fx.VwOrderWorst), "vw_order_worst", mssqlDialect).replace(
        "CREATE OR ALTER VIEW",
        "CREATE   VIEW",
      ),
    );
    expect(await rows(fx.VwOrderWorst, { $sort: { id: 1 } }, { id: 1 })).toEqual([
      { id: 1, worstId: 12, worstSev: 3 },
    ]);
  });

  it("a forced re-run leaves every view as it is", async () => {
    const names = ['"vw_grp_totals"', '"vw_grp_big"', '"vw_shop"."vw_shop_totals"'];
    const before = await Promise.all(names.map(viewObject));
    const types = MANAGED.map((n) => fx[n]);
    expectSynced(await new SchemaSync(space).run(types, { force: true }));
    expect(await Promise.all(names.map(viewObject))).toEqual(before);
  });

  it("a matches filter fails before any statement and creates nothing", async () => {
    await expect(view(fx.VwMatches).getAdapter().ensureTable()).rejects.toThrow(
      "matches is not supported in view predicates",
    );
    expect(await viewObject('"vw_matches"')).toBeUndefined();
  });
});

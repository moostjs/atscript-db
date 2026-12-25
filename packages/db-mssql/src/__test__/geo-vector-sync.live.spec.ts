import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import type { TMssqlDriver } from "../types";
import { as2022, dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Schema sync of geo indexes and vector fields, both servers. A spatial index
// needs a primary key of at most 895 bytes by its declared types (12016, also
// on an empty table): without one the index is skipped with a warning, also
// when a key change lifts it and the key grows past that. A vector has no
// empty value (SQL Server has none, and allows no DEFAULT on a VECTOR column):
// a recreate copies the vectors as they are, a vector becomes NOT NULL without
// a backfill, a required one is added to an empty table without a default,
// and sync refuses either where a row has no vector.

const DB = "atscript_p6f_sync";
const UPGRADE_DB = "atscript_p6f_sync_up";

const reachable = await mssqlReachable();

let gv: Record<string, any>;

const noop = () => undefined;

/** A schema-sync run of `types` over `space`. */
const run = (space: DbSpace, ...types: unknown[]) =>
  new SchemaSync(space).run(types.map((t) => t as any));

/** `column` of `table` as `sys.columns` describes it, `undefined` when it is not there. */
const column = async (on: MssqlDriver, table: string, name: string) => {
  const row = await on.get<{ t: string; len: number; nullable: boolean; df: number }>(
    `SELECT t.name AS "t", c.max_length AS "len", c.is_nullable AS "nullable", c.default_object_id AS "df" ` +
      `FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID(?) AND c.name = ?`,
    [table, name],
  );
  if (!row) return undefined;
  return {
    type: `${row.t}(${row.len === -1 ? "max" : row.len})`,
    nullable: row.nullable,
    default: row.df !== 0,
  };
};

describe.skipIf(!reachable)("[mssql live] geo index and vector sync", () => {
  let driver: MssqlDriver;
  let vectorType = false;
  /** What the last staged space's logger warned. */
  let warnings: string[] = [];

  /** A space over `over` whose warnings land in {@link warnings}. */
  const stage = (over: TMssqlDriver = driver) => {
    warnings = [];
    const warn = (message: string) => warnings.push(message);
    const logger = { error: noop, log: noop, info: noop, debug: noop, warn };
    return new DbSpace(() => new MssqlAdapter(over), { logger });
  };

  /** The spatial indexes of `name`. */
  const spatialIndexes = async (name: string) =>
    (
      await driver.all<{ name: string }>(
        `SELECT name AS "name" FROM sys.indexes WHERE object_id = OBJECT_ID(?) AND type = 4 ORDER BY name`,
        [name],
      )
    ).map((r) => r.name);

  /** The type a 2-dimension vector column has on this server. */
  const vector2 = () => (vectorType ? "vector(16)" : "nvarchar(max)");

  beforeAll(async () => {
    await prepareFixtures();
    gv = await import("./fixtures/geo-vector-sync.as");
    ({ driver } = await openMssqlSpace(DB));
    vectorType = (await driver.serverInfo()).vectorType;
  });

  afterAll(async () => {
    await driver?.close();
    await dropMssqlDatabase(DB);
  });

  // WHY: a primary key that may take over 895 bytes failed every sync (12016), also on an
  // empty table.
  it("a primary key over 895 bytes: synced without a spatial index, warned, in sync after; geo search scans", async () => {
    const space = stage();
    const types = [gv.GvWideKey, gv.GvLongKey, gv.GvFitKey];
    expectSynced(await run(space, ...types));
    expect(await spatialIndexes("gv_wide_keys")).toEqual([]);
    expect(await spatialIndexes("gv_long_keys")).toEqual([]);
    expect(await spatialIndexes("gv_fit_keys")).toEqual(["atscript__geo__geo"]);
    expect(warnings.toSorted()).toEqual([
      `[atscript/db-mssql] geo index "geo" on "gv_long_keys": SQL Server builds a spatial index only on a table with a clustered primary key of at most 895 bytes, and this one's columns take up to 896 — geo search scans the table`,
      `[atscript/db-mssql] geo index "geo" on "gv_wide_keys": SQL Server builds a spatial index only on a table with a clustered primary key of at most 895 bytes, and this one's columns take up to 1,020 — geo search scans the table`,
    ]);
    await expectInSync(space, types);
    expectSynced(await new SchemaSync(space).run(types, { force: true }));

    const table = space.getTable(gv.GvWideKey) as any;
    await table.insertMany([
      { tenant: "t", code: "far", geo: [0.05, 0] },
      { tenant: "t", code: "near", geo: [0.01, 0] },
      { tenant: "t", code: "none" },
    ]);
    const rows = await table.geoSearch([0, 0], { controls: { $maxDistance: 10_000 } });
    expect(rows.map((r: any) => r.code)).toEqual(["near", "far"]);
  });

  // WHY: the restore after a lift re-created the spatial index without index sync's
  // verdict: a key grown past 895 bytes failed the column change (12016).
  it("a key growing past 895 bytes: the lifted spatial index is not put back (warned), the rows stay", async () => {
    const v1 = stage();
    expectSynced(await run(v1, gv.GvGrowKeyV1));
    expect(await spatialIndexes("gv_grow_keys")).toEqual(["atscript__geo__geo"]);
    await (v1.getTable(gv.GvGrowKeyV1) as any).insertMany([
      { code: "b", geo: [0.02, 0] },
      { code: "a", geo: [0.01, 0] },
    ]);

    const v2 = stage();
    expectSynced(await run(v2, gv.GvGrowKeyV2));
    expect(await spatialIndexes("gv_grow_keys")).toEqual([]);
    expect(await column(driver, "gv_grow_keys", "code")).toMatchObject({ type: "nvarchar(900)" });
    expect(warnings).toEqual([
      expect.stringContaining(
        `geo index "geo" on "gv_grow_keys": SQL Server builds a spatial index only on a table with a clustered primary key of at most 895 bytes, and this one's columns take up to 900`,
      ),
    ]);
    await expectInSync(v2, [gv.GvGrowKeyV2]);
    const rows = await (v2.getTable(gv.GvGrowKeyV2) as any).geoSearch([0, 0], { controls: {} });
    expect(rows.map((r: any) => r.code)).toEqual(["a", "b"]);
  });

  // WHY: the verdict read the field's kind, not its column: a CREATE SPATIAL INDEX on an
  // NVARCHAR(MAX) column failed every sync (12002).
  it("a point column that is no GEOGRAPHY (@db.mssql.type): synced, no spatial index, no warning", async () => {
    const space = stage();
    expectSynced(await run(space, gv.GvTextPoint));
    expect(await spatialIndexes("gv_text_points")).toEqual([]);
    expect(warnings).toEqual([]);
    await expectInSync(space, [gv.GvTextPoint]);
  });

  // WHY: the copy's COALESCE(col, '[]') failed on 2025 (42211: SQL Server has no empty
  // vector), so a recreate table with a required vector could never be recreated.
  it("recreate with a required vector: the vectors are copied as they are", async () => {
    const v1 = stage();
    expectSynced(await run(v1, gv.GvVecRecreateV1));
    await (v1.getTable(gv.GvVecRecreateV1) as any).insertMany([
      { id: "a", title: "A", embedding: [1, 0] },
      { id: "b", title: "B", embedding: [0, 1] },
    ]);

    const v2 = stage();
    expectSynced(await run(v2, gv.GvVecRecreateV2));
    expect(await column(driver, "gv_vec_recreates", "title")).toMatchObject({
      type: "nvarchar(200)",
    });
    expect(await column(driver, "gv_vec_recreates", "embedding")).toEqual({
      type: vector2(),
      nullable: false,
      default: false,
    });
    await expectInSync(v2, [gv.GvVecRecreateV2]);
    const t = v2.getTable(gv.GvVecRecreateV2) as any;
    expect(await t.findMany({ filter: {}, controls: { $sort: { id: 1 } } })).toEqual([
      { id: "a", title: "A", embedding: [1, 0] },
      { id: "b", title: "B", embedding: [0, 1] },
    ]);
  });

  // WHY: the 2022 → 2025 conversion of a recreate table with a required vector failed the
  // same way (42211) and left the column JSON text.
  it("a recreate table synced on 2022 is converted to VECTOR(n) on 2025", async (ctx) => {
    if (!vectorType) ctx.skip();
    const { driver: upgrade, space: current } = await openMssqlSpace(UPGRADE_DB);
    try {
      const before = stage(as2022(upgrade));
      expectSynced(await run(before, gv.GvVecRecreateV1));
      expect(await column(upgrade, "gv_vec_recreates", "embedding")).toMatchObject({
        type: "nvarchar(max)",
      });
      await (before.getTable(gv.GvVecRecreateV1) as any).insertMany([
        { id: "a", title: "A", embedding: [1, 0] },
        { id: "b", title: "B", embedding: [0, 1] },
      ]);

      expectSynced(await run(current, gv.GvVecRecreateV1));
      expect(await column(upgrade, "gv_vec_recreates", "embedding")).toEqual({
        type: "vector(16)",
        nullable: false,
        default: false,
      });
      await expectInSync(current, [gv.GvVecRecreateV1]);
      const rows = await (current.getTable(gv.GvVecRecreateV1) as any).vectorSearch([1, 0], {
        filter: {},
        controls: {},
      });
      expect(rows.map((r: any) => [r.id, r.$score])).toEqual([
        ["a", 1],
        ["b", 0.5],
      ]);
    } finally {
      await current.close();
      await dropMssqlDatabase(UPGRADE_DB);
    }
  });

  // WHY: the backfill UPDATE … SET "embedding" = '[]' failed as it compiled on 2025 (13670),
  // also when every row had a vector; on 2022 it wrote a vector of no dimensions.
  it("an optional vector made required: refused while a row has no vector, else NOT NULL without a backfill", async () => {
    const v1 = stage();
    expectSynced(await run(v1, gv.GvVecOptional));
    const t = v1.getTable(gv.GvVecOptional) as any;
    await t.insertMany([{ id: "a", embedding: [1, 0] }, { id: "b" }]);

    const refusal = `"embedding" of gv_vec_reqs becomes required, and some rows have no vector (a vector has no empty value). Fill the vectors first, then make it required.`;
    const v2 = stage();
    const plan = await new SchemaSync(v2).plan([gv.GvVecRequired]);
    expect(plan.entries[0]!.errors).toEqual([refusal]);
    const refused = await run(v2, gv.GvVecRequired);
    expect(refused.status).toBe("failed");
    expect(refused.entries[0]!.errors).toEqual([refusal]);
    expect(await column(driver, "gv_vec_reqs", "embedding")).toMatchObject({ nullable: true });

    await t.updateOne({ id: "b", embedding: [0, 1] });
    expectSynced(await run(v2, gv.GvVecRequired));
    expect(await column(driver, "gv_vec_reqs", "embedding")).toEqual({
      type: vector2(),
      nullable: false,
      default: false,
    });
    await expectInSync(v2, [gv.GvVecRequired]);
    const rows = await (v2.getTable(gv.GvVecRequired) as any).findMany({
      filter: {},
      controls: { $sort: { id: 1 } },
    });
    expect(rows).toEqual([
      { id: "a", embedding: [1, 0] },
      { id: "b", embedding: [0, 1] },
    ]);
  });

  // WHY: the ADD … DEFAULT ('[]') failed on 2025 (1752: no DEFAULT on a VECTOR column), also
  // on an empty table; on 2022 it filled the rows with a vector of no dimensions.
  it("a required vector added: refused on a table with rows, added without a default to an empty one", async () => {
    const v1 = stage();
    expectSynced(await run(v1, gv.GvVecBase));
    const t = v1.getTable(gv.GvVecBase) as any;
    await t.insertOne({ id: "a", title: "A" });

    const refusal = `"embedding" of gv_vec_adds is a new required vector field, and the rows of the table have no vector for it (a vector has no empty value). Add it as optional, sync, fill it, then make it required.`;
    const v2 = stage();
    const plan = await new SchemaSync(v2).plan([gv.GvVecAdded]);
    expect(plan.entries[0]!.errors).toEqual([refusal]);
    const refused = await run(v2, gv.GvVecAdded);
    expect(refused.status).toBe("failed");
    expect(refused.entries[0]!.errors).toEqual([refusal]);
    expect(await column(driver, "gv_vec_adds", "embedding")).toBeUndefined();

    await t.deleteOne("a");
    expectSynced(await run(v2, gv.GvVecAdded));
    expect(await column(driver, "gv_vec_adds", "embedding")).toEqual({
      type: vector2(),
      nullable: false,
      default: false,
    });
    await expectInSync(v2, [gv.GvVecAdded]);
    const added = v2.getTable(gv.GvVecAdded) as any;
    await added.insertOne({ id: "b", title: "B", embedding: [1, 0] });
    expect(await added.findMany({ filter: {}, controls: {} })).toEqual([
      { id: "b", title: "B", embedding: [1, 0] },
    ]);
  });
});

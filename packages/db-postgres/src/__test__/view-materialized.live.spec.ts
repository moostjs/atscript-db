import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync, syncSchema } from "@atscript/db/sync";

import { PostgresAdapter } from "../postgres-adapter";
import { PgDriver } from "../pg-driver";
import { prepareFixtures, createMockDriver } from "./test-utils";
import { pgReachable, recreatePgDatabase, dropPgDatabase } from "./live-server";

// `@db.view.materialized` is a native PostgreSQL materialized view (since
// 0.1.205; before, a plain view): populated on creation, stale until
// `AtscriptDbView.refresh()`, dropped with its own statement. The live suite
// runs when a server is reachable (see live-server.ts) and creates / drops
// its own database.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DB = "r21_view_materialized_pg";
const reachable = await pgReachable();

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-materialized.as");
});

const execs = (driver: ReturnType<typeof createMockDriver>) =>
  driver.calls.filter((c) => c.method === "exec").map((c) => c.sql);

describe("PostgresAdapter — @db.view.materialized", () => {
  it("creates a native materialized view, IF NOT EXISTS; a plain view stays CREATE OR REPLACE", async () => {
    const driver = createMockDriver();
    const space = new DbSpace(() => new PostgresAdapter(driver));
    await space.getView(fx.VmBigOrder).dbAdapter.ensureTable();
    await space.getView(fx.VmBigOrderPlain).dbAdapter.ensureTable();
    const ddl = execs(driver).filter((sql) => sql.includes("VIEW"));
    expect(ddl).toHaveLength(2);
    expect(ddl[0]).toMatch(/^CREATE MATERIALIZED VIEW IF NOT EXISTS "vm_big_orders" AS SELECT /);
    expect(ddl[1]).toMatch(/^CREATE OR REPLACE VIEW "vm_big_orders" AS SELECT /);
  });

  it.each([
    ["m", `DROP MATERIALIZED VIEW IF EXISTS "vm_big_orders"`],
    ["v", `DROP VIEW IF EXISTS "vm_big_orders"`],
    [undefined, `DROP VIEW IF EXISTS "vm_big_orders"`],
  ])("drops by the live kind (relkind %s)", async (relkind, ddl) => {
    const driver = createMockDriver({
      getResult: (sql) => (relkind && sql.includes("relkind") ? { relkind } : null),
    });
    await new DbSpace(() => new PostgresAdapter(driver)).dropViewByName("vm_big_orders");
    expect(execs(driver)).toEqual([ddl]);
  });

  it("refresh() refreshes a materialized view and does nothing on a plain one", async () => {
    const driver = createMockDriver();
    const space = new DbSpace(() => new PostgresAdapter(driver));
    await space.getView(fx.VmBigOrder).refresh();
    await space.getView(fx.VmBigOrderPlain).refresh();
    expect(execs(driver)).toEqual([`REFRESH MATERIALIZED VIEW "vm_big_orders"`]);
  });

  it("only a materialized view carries the render revision — the next sync recreates those once", () => {
    const space = new DbSpace(() => new PostgresAdapter(createMockDriver()));
    expect(space.getView(fx.VmBigOrder).dbAdapter.viewRenderRevision()).toBe("1");
    expect(space.getView(fx.VmBigOrderPlain).dbAdapter.viewRenderRevision()).toBeUndefined();
    expect(space.getTable(fx.VmOrder).dbAdapter.viewRenderRevision()).toBeUndefined();
  });

  it.each([
    ["m", `DROP MATERIALIZED VIEW IF EXISTS "r21_app"."vm_app_big"`],
    ["v", `DROP VIEW IF EXISTS "r21_app"."vm_app_big"`],
  ])("drops a view of a @db.schema in it: probe and DROP (relkind %s)", async (relkind, ddl) => {
    const driver = createMockDriver({
      getResult: (sql) => (sql.includes("relkind") ? { relkind } : null),
    });
    await new DbSpace(() => new PostgresAdapter(driver)).dropViewByName("vm_app_big", "r21_app");
    expect(driver.calls[0]).toMatchObject({ method: "get", params: ["vm_app_big", "r21_app"] });
    expect(execs(driver)).toEqual([ddl]);
  });

  it("creates and refreshes a view of a @db.schema in it", async () => {
    const driver = createMockDriver();
    const view = new DbSpace(() => new PostgresAdapter(driver)).getView(fx.VmAppBig);
    await view.dbAdapter.ensureTable();
    await view.refresh();
    const ddl = execs(driver);
    expect(ddl).toContain(`CREATE SCHEMA IF NOT EXISTS "r21_app"`);
    const create = ddl.find((sql) => sql.startsWith("CREATE MATERIALIZED"));
    expect(create).toMatch(
      /^CREATE MATERIALIZED VIEW IF NOT EXISTS "r21_app"."vm_app_big" AS SELECT /,
    );
    // Its source in its own schema, addressed by its bare name (since 0.1.205)
    expect(create).toContain(` FROM "r21_app"."vm_app_orders" AS "vm_app_orders" WHERE `);
    expect(ddl.at(-1)).toBe(`REFRESH MATERIALIZED VIEW "r21_app"."vm_app_big"`);
  });

  it("reads a materialized view's columns from pg_attribute (information_schema leaves it out)", async () => {
    const driver = createMockDriver({
      allResult: (sql) =>
        sql.includes("relkind = 'm'")
          ? [
              { name: "customer", type: "text" },
              { name: "orders", type: "integer" },
            ]
          : [],
    });
    const view = new DbSpace(() => new PostgresAdapter(driver)).getView(fx.VmOrderCounts);
    expect(await view.dbAdapter.getExistingColumns!()).toEqual([
      { name: "customer", type: "TEXT", notnull: false, pk: false },
      { name: "orders", type: "INTEGER", notnull: false, pk: false },
    ]);
    expect(driver.calls.map((c) => c.params)).toEqual([
      ["vm_order_counts", null],
      ["vm_order_counts", null],
    ]);
  });
});

describe.skipIf(!reachable)("[pg live] @db.view.materialized", () => {
  let driver: PgDriver;
  const space = () => new DbSpace(() => new PostgresAdapter(driver));
  /** `m` (materialized view), `v` (view) or `undefined` (nothing) under `name` in `schema` (default: the current one). */
  const relkind = async (name = "vm_big_orders", schema: string | null = null) =>
    (
      await driver.get<{ k: string }>(
        `SELECT c.relkind AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = $1 AND n.nspname = COALESCE($2, current_schema())`,
        [name, schema],
      )
    )?.k;
  const ids = async (s: DbSpace, type: unknown) =>
    (
      (await s
        .getView(type as never)
        .findMany({ filter: {}, controls: { $sort: { id: 1 } } })) as Array<{ id: number }>
    ).map((r) => r.id);
  const order = (id: number, amount: number) => ({ id, customer: `c${id}`, amount });

  beforeEach(async () => {
    driver = new PgDriver(await recreatePgDatabase(DB));
  });

  afterEach(async () => {
    await driver?.close();
  });

  afterAll(async () => {
    await dropPgDatabase(DB);
  });

  it("is stale until refresh(), then fresh; an unchanged model keeps it and its rows", async () => {
    const s = space();
    expect((await syncSchema(s, [fx.VmOrder, fx.VmBigOrder])).status).toBe("synced");
    expect(await relkind()).toBe("m");
    const orders = s.getTable(fx.VmOrder);
    const view = s.getView(fx.VmBigOrder);
    await orders.insertMany([order(1, 50), order(2, 200)]);
    // Populated when created — over the then-empty table
    expect(await ids(s, fx.VmBigOrder)).toEqual([]);
    await view.refresh();
    expect(await ids(s, fx.VmBigOrder)).toEqual([2]);
    await orders.insertOne(order(3, 300));
    expect(await ids(s, fx.VmBigOrder)).toEqual([2]);
    await view.refresh();
    expect(await ids(s, fx.VmBigOrder)).toEqual([2, 3]);

    expect((await syncSchema(space(), [fx.VmOrder, fx.VmBigOrder])).status).toBe("up-to-date");
    // Even a forced run neither recreates nor refreshes it
    await orders.insertOne(order(4, 400));
    const forced = await new SchemaSync(space()).run([fx.VmOrder, fx.VmBigOrder], {
      force: true,
    });
    expect(forced.status).toBe("synced");
    expect(forced.entries.find((e) => e.name === "vm_big_orders")!.status).toBe("in-sync");
    expect(await relkind()).toBe("m");
    expect(await ids(s, fx.VmBigOrder)).toEqual([2, 3]);
  });

  it("is recreated when its definition changes, turns into a plain view and back, and is dropped when removed", async () => {
    const s = space();
    expect((await syncSchema(s, [fx.VmOrder, fx.VmBigOrder])).status).toBe("synced");
    await s.getTable(fx.VmOrder).insertMany([order(1, 200), order(2, 600)]);

    const changed = await syncSchema(space(), [fx.VmOrder, fx.VmBigOrderV2]);
    expect(changed.status).toBe("synced");
    expect(changed.entries.find((e) => e.name === "vm_big_orders")).toMatchObject({
      status: "alter",
      recreated: true,
      viewType: "M",
    });
    expect(await relkind()).toBe("m");
    // Populated when created
    expect(await ids(s, fx.VmBigOrderV2)).toEqual([2]);

    // Materialized → plain: always live, refresh() a no-op
    expect((await syncSchema(space(), [fx.VmOrder, fx.VmBigOrderPlain])).status).toBe("synced");
    expect(await relkind()).toBe("v");
    await s.getTable(fx.VmOrder).insertOne(order(3, 700));
    await s.getView(fx.VmBigOrderPlain).refresh();
    expect(await ids(s, fx.VmBigOrderPlain)).toEqual([2, 3]);

    // Plain → materialized (a plain view where a materialized one is declared)
    expect((await syncSchema(space(), [fx.VmOrder, fx.VmBigOrderV2])).status).toBe("synced");
    expect(await relkind()).toBe("m");
    expect(await ids(s, fx.VmBigOrderV2)).toEqual([2, 3]);

    // Removed from the model
    expect((await syncSchema(space(), [fx.VmOrder])).status).toBe("synced");
    expect(await relkind()).toBeUndefined();
  });
  it("in a @db.schema: a view over a table there, probed, recreated, renamed and dropped there — never a same-named object of the current schema", async () => {
    /** Synced without errors (the errors shown when not). */
    const synced = async (types: unknown[]) => {
      const result = await syncSchema(space(), types as never[], { onError: "silent" });
      expect(result.entries.flatMap((e) => e.errors)).toEqual([]);
      expect(result.status).toBe("synced");
    };
    const s = space();
    await synced([fx.VmAppOrder, fx.VmAppBig]);
    expect(await relkind("vm_app_orders", "r21_app")).toBe("r");
    expect(await relkind("vm_app_big", "r21_app")).toBe("m");
    // Same-named objects in the connection's current schema
    await driver.exec(`CREATE VIEW vm_app_big AS SELECT 1 AS x`);
    await driver.exec(`CREATE TABLE vm_app_orders (x int)`);
    await s.getTable(fx.VmAppOrder).insertMany([
      { id: 1, amount: 200 },
      { id: 2, amount: 600 },
    ]);
    await s.getView(fx.VmAppBig).refresh();
    expect(await ids(s, fx.VmAppBig)).toEqual([1, 2]);

    await synced([fx.VmAppOrder, fx.VmAppBigV2]);
    expect(await relkind("vm_app_big", "r21_app")).toBe("m");
    expect(await ids(s, fx.VmAppBigV2)).toEqual([2]);
    expect(await relkind("vm_app_big")).toBe("v");

    // The view removed, then the table renamed, then removed — all in r21_app
    await synced([fx.VmAppOrder]);
    expect(await relkind("vm_app_big", "r21_app")).toBeUndefined();
    await synced([fx.VmAppOrderRenamed]);
    expect(await relkind("vm_app_orders2", "r21_app")).toBe("r");
    expect(await relkind("vm_app_orders", "r21_app")).toBeUndefined();
    await synced([fx.VmOrder]);
    expect(await relkind("vm_app_orders2", "r21_app")).toBeUndefined();
    // The current schema's objects are untouched
    expect([await relkind("vm_app_big"), await relkind("vm_app_orders")]).toEqual(["v", "r"]);
  });

  it("an external view over a materialized view passes the external-view check", async () => {
    expect((await syncSchema(space(), [fx.VmOrder])).status).toBe("synced");
    await driver.exec(
      `CREATE MATERIALIZED VIEW vm_order_counts AS
         SELECT customer, COUNT(*)::int AS orders FROM vm_orders GROUP BY customer`,
    );
    const result = await syncSchema(space(), [fx.VmOrder, fx.VmOrderCounts], {
      onError: "silent",
    });
    expect(result.entries.find((e) => e.name === "vm_order_counts")).toMatchObject({
      status: "in-sync",
      errors: [],
    });
    expect(result.status).toBe("synced");
  });
});

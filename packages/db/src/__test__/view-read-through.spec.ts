import { beforeAll, describe, expect, it } from "vite-plus/test";

import { BaseDbAdapter, DbSpace } from "../index";
import { computeViewSnapshot } from "../schema/schema-hash";
import { planViewSync } from "../schema/sync-executor";
import { ViewReadThroughAdapter } from "../table/view-read-through";
import type { DbQuery, TDbDefaultFn } from "../types";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// Read-through views (since 0.1.205): a backend without native views
// (`supportsNativeViews()` false — the memory adapter) serves a managed
// PROJECTION view by reading its entry table through the entry's adapter.
// Every other view is refused when the space hands it out, with one message.
// Row semantics against a real engine: db-memory's `view-read-through.spec`.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-read-through.as");
});

/** A document-style backend without native views. */
class NoViewsAdapter extends NestedMockAdapter {
  override supportsNativeViews(): boolean {
    return false;
  }
}

/** A backend without native views whose store assigns keys (`@db.default.store`). */
class StoreKeyedNoViewsAdapter extends NoViewsAdapter {
  override nativeDefaultFns(): ReadonlySet<TDbDefaultFn> {
    return new Set([...super.nativeDefaultFns(), "store"]);
  }
}

const problems = (type: unknown, nested = false) =>
  new DbSpace(() => (nested ? new NestedMockAdapter() : new MockAdapter()))
    .getView(type as never)
    .readThroughProblems();

/** The read-through refusal of `view` on {@link NoViewsAdapter}. */
const refusal = (view: string, problem: string) =>
  `View "${view}": NoViewsAdapter has no native views, so the view is read through its entry table — that works for projection views only (no joins, aggregates, computed columns or renamed fields): ${problem}`;

/** A no-native-views space, the entry table's adapter, and the last query it received. */
function readThrough() {
  const space = new DbSpace(() => new NoViewsAdapter());
  const entry = space.getTable(fx.RtTask).dbAdapter as NoViewsAdapter;
  const last = (method: string): DbQuery =>
    entry.calls.findLast((c) => c.method === method)!.args[0] as DbQuery;
  return { space, entry, last };
}

const OPEN_FILTER = { $and: [{ status: { $ne: "done" } }, { status: { $ne: null } }] };
const OPEN_COLUMNS = ["id", "title", "status", "priority", "points", "customerId"];

describe("readThroughProblems — the projection-view rule", () => {
  it("a thin view with a filter and an @db.ignore field is a projection: it reads its entry's own columns", () => {
    expect(problems(fx.RtOpenTasks)).toEqual([]);
    expect(problems(fx.RtOpenTasks, true)).toEqual([]);
  });

  it("explicit same-name fields (a chain ref, an untyped field) are a projection too", () => {
    expect(problems(fx.RtTaskTitles)).toEqual([]);
  });

  it("T1: a materialized view is refused — read through, it could not be a stored snapshot", () => {
    expect(problems(fx.RtMaterialized)).toEqual(["it is @db.view.materialized"]);
  });

  it("T1: an external view has no definition to read through", () => {
    expect(problems(fx.RtExternal)).toEqual(["it is an external view — its definition is unknown"]);
  });

  it("T2: a view over a view is refused — only a table holds the rows", () => {
    expect(problems(fx.RtOverView)).toEqual([`its entry "rt_open_tasks" is a view, not a table`]);
  });

  it("T3: joins, aggregates and computed columns need a view engine", () => {
    expect(problems(fx.RtWithCustomer)).toEqual([`it joins "rt_customers"`]);
    expect(problems(fx.RtStatusCounts)).toEqual([`"tasks" is an aggregate (@db.agg.count)`]);
    expect(problems(fx.RtDoubled)).toEqual([`"doubled" is computed (@db.compute)`]);
  });

  it("T4: a field reading another entry field, or another column, is a rename the entry cannot answer", () => {
    expect(problems(fx.RtRenamed)).toEqual([
      `"name" is a renamed field — it reads "rt_tasks.title"`,
    ]);
    expect(problems(fx.RtRecolumned)).toEqual([
      `"title" is a renamed field — it reads "rt_tasks.title"`,
    ]);
  });

  it("T4: a JSON-extracted value is not the entry's stored value", () => {
    expect(problems(fx.RtJsonPoints)).toEqual([`"points" extracts a JSON value`]);
    // A document store keeps the value as is
    expect(problems(fx.RtJsonPoints, true)).toEqual([]);
  });

  it("T6: the filter compares fields with values only — the portable filter has no field operand", () => {
    expect(problems(fx.RtFieldCompare)).toEqual([
      `its @db.view.filter compares "title" with the field "status"`,
    ]);
  });

  it("T6: `not (…)` over an optional field is refused — SQL drops its NULL rows, the portable filter keeps them", () => {
    expect(problems(fx.RtNotOptional)).toEqual([
      `its @db.view.filter negates (not …) the optional field "priority" — a SQL view drops its NULL rows, the portable filter keeps them`,
    ]);
  });

  it("T6: null in an `in` / `not in` list is refused — SQL never matches it there, the portable filter does", () => {
    expect(problems(fx.RtNullList)).toEqual([
      `its @db.view.filter lists null in an in / not in over "status" — SQL never matches it there; use exists / not exists`,
    ]);
  });
});

describe("DbSpace.getView on a backend without native views", () => {
  it("supportsNativeViews() defaults to true, so every existing adapter keeps its view objects", () => {
    expect(new MockAdapter().supportsNativeViews()).toBe(true);
    const space = new DbSpace(() => new MockAdapter());
    const view = space.getView(fx.RtWithCustomer);
    expect(view.dbAdapter).toBeInstanceOf(MockAdapter);
  });

  it("gives a projection view an adapter that reads its entry table's adapter, never rebinding it", async () => {
    const { space, entry } = readThrough();
    const view = space.getView(fx.RtOpenTasks);
    const adapter = view.dbAdapter as ViewReadThroughAdapter;
    expect(adapter).toBeInstanceOf(ViewReadThroughAdapter);
    expect(adapter.entryAdapter).toBe(entry);
    // The entry adapter still serves its table
    await space.getTable(fx.RtTask).findMany({ filter: {}, controls: {} });
    expect(entry.calls.at(-1)!.args[0]).toMatchObject({ filter: {} });
  });

  it("refuses any other managed view with one message, on every get", () => {
    const { space } = readThrough();
    const message = refusal("rt_with_customer", `it joins "rt_customers"`);
    expect(() => space.getView(fx.RtWithCustomer)).toThrow(message);
    expect(() => space.get(fx.RtWithCustomer)).toThrow(message);
    expect(() => space.getView(fx.RtOverView)).toThrow(
      refusal("rt_over_view", `its entry "rt_open_tasks" is a view, not a table`),
    );
  });

  it("keeps an external view on the backend's own adapter (a provider-backed object there)", () => {
    const { space } = readThrough();
    expect(space.getView(fx.RtExternal).dbAdapter).toBeInstanceOf(NoViewsAdapter);
  });
});

describe("ViewReadThroughAdapter", () => {
  it("ANDs the view filter into each read and selects the view's columns, so entry-only fields never leak", async () => {
    const { space, last } = readThrough();
    const view = space.getView(fx.RtOpenTasks);
    await view.findMany({ filter: { title: "a" }, controls: {} });
    const query = last("findMany");
    expect(query.filter).toEqual({ $and: [OPEN_FILTER, { title: "a" }] });
    expect(query.controls.$select?.asArray).toEqual(OPEN_COLUMNS);

    await view.findMany({ filter: {}, controls: {} });
    expect(last("findMany").filter).toEqual(OPEN_FILTER);
  });

  it("keeps the read's own $select", async () => {
    const { space, last } = readThrough();
    await space.getView(fx.RtOpenTasks).findMany({ filter: {}, controls: { $select: ["title"] } });
    expect(last("findMany").controls.$select?.asArray).toEqual(["title"]);
  });

  it("counts and aggregates over the filtered rows (no row $select)", async () => {
    const { space, last } = readThrough();
    const view = space.getView(fx.RtOpenTasks);
    await view.count({ filter: { priority: 1 } });
    expect(last("count").filter).toEqual({ $and: [OPEN_FILTER, { priority: 1 }] });
    expect(last("count").controls.$select).toBeUndefined();

    await view.aggregate({ filter: {}, controls: { $groupBy: ["status"] } } as never);
    expect(last("aggregate").filter).toEqual(OPEN_FILTER);
  });

  it("`!=` and `not in` require a value, as a SQL view's three-valued comparison does", async () => {
    const { space, last } = readThrough();
    await space.getView(fx.RtTaskTitles).findMany({ filter: {}, controls: {} });
    expect(last("findMany").filter).toEqual({
      $and: [
        { $and: [{ status: { $nin: ["done", "void"] } }, { status: { $ne: null } }] },
        { $not: { title: { $eq: "" } } },
      ],
    });
  });

  it("forwards the entry adapter's capabilities", () => {
    const { space } = readThrough();
    const adapter = space.getView(fx.RtOpenTasks).dbAdapter;
    expect(adapter.supportsNestedObjects()).toBe(true);
    expect(adapter.supportsNativeViews()).toBe(false);
    expect(adapter.aggregateFns()).toBe(new NoViewsAdapter().aggregateFns());
  });

  it("has nothing to create, and refuses writes", async () => {
    const { space } = readThrough();
    const adapter = space.getView(fx.RtOpenTasks).dbAdapter as BaseDbAdapter;
    await expect(adapter.ensureTable()).resolves.toBeUndefined();
    await expect(adapter.tableExists!()).resolves.toBe(true);
    await expect(adapter.insertOne({ id: 1 })).rejects.toThrow('View "rt_open_tasks" is read-only');
  });
});

/** A sync store holding `view`'s snapshot. */
const stored = (view: unknown) =>
  ({ readTableSnapshot: async () => computeViewSnapshot(view as never) }) as never;

describe("the view snapshot records read-through", () => {
  it("only a read-through view's snapshot carries the flag — native snapshots hash as before", () => {
    const native = computeViewSnapshot(
      new DbSpace(() => new NestedMockAdapter()).getView(fx.RtOpenTasks),
    );
    const through = computeViewSnapshot(readThrough().space.getView(fx.RtOpenTasks));
    expect(native).not.toHaveProperty("readThrough");
    const { readThrough: flag, ...rest } = through;
    expect(flag).toBe(true);
    expect(rest).toEqual(native);
  });

  it("an adapter changing sides over a kept store is a definition change — the view is recreated or its stale object dropped", async () => {
    const nativeView = new DbSpace(() => new NestedMockAdapter()).getView(fx.RtOpenTasks);
    const throughView = readThrough().space.getView(fx.RtOpenTasks);
    const tracked = new Set(["rt_open_tasks"]);
    const changed = async (view: unknown, storedFrom: unknown) =>
      (await planViewSync(view as never, tracked, stored(storedFrom))).definitionChanged;
    expect(await changed(throughView, nativeView)).toBe(true);
    expect(await changed(nativeView, throughView)).toBe(true);
    expect(await changed(throughView, throughView)).toBe(false);
  });
});

describe("the view's model checks are its entry adapter's", () => {
  it('a view over a table with a store-assigned key reads through on an adapter that lists "store"', async () => {
    const space = new DbSpace(() => new StoreKeyedNoViewsAdapter());
    const view = space.getView(fx.RtStoreKeyedRows);
    expect(view.dbAdapter.nativeDefaultFns().has("store")).toBe(true);
    await expect(view.findMany({ filter: {}, controls: {} })).resolves.toEqual([]);
  });

  it("supportsNativeForeignKeys, enforcesForeignKeyExistence and supportsNativeValueDefaults answer the entry's", () => {
    const space = new DbSpace(() => {
      const adapter = new StoreKeyedNoViewsAdapter();
      adapter.enforcesForeignKeyExistence = () => true;
      return adapter;
    });
    const view = space.getView(fx.RtStoreKeyedRows);
    const entry = space.getTable(fx.RtStoreKeyed).dbAdapter;
    expect(view.dbAdapter.supportsNativeForeignKeys()).toBe(entry.supportsNativeForeignKeys());
    expect(view.dbAdapter.enforcesForeignKeyExistence()).toBe(true);
    expect(view.dbAdapter.supportsNativeValueDefaults()).toBe(entry.supportsNativeValueDefaults());
  });
});

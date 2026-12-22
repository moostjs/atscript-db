import { randomBytes } from "node:crypto";

import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vite-plus/test";

import { MemoryAdapter, setMemoryProvider } from "../memory-adapter";
import { createTestSpace, prepareFixtures } from "./test-utils";

// Managed views on memory (since 0.1.205): memory has no native views, so a
// PROJECTION view — its entry table's rows, optionally filtered, a subset of
// its columns under their own names — is read through the entry table. Any
// other view is refused at boot and in sync pre-flight. (Before, every
// managed view silently read no rows.)

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/read-through.as");
});

const CUSTOMERS = [
  { id: 1, name: "Ann" },
  { id: 2, name: "Bob" },
];
const TASKS = [
  { id: 1, title: "a", status: "open", priority: 1, estimate: 5, note: "n1", customerId: 1 },
  { id: 2, title: "b", status: "done", priority: 2, estimate: 3, customerId: 1 },
  { id: 3, title: "c", status: "open", estimate: 8, customerId: 2 },
  {
    id: 4,
    title: "d",
    status: "review",
    priority: 3,
    estimate: 1,
    style: { color: "red", size: "L" },
  },
  { id: 5, title: "e", status: "open", priority: 2, estimate: 2, customerId: 2 },
];

let space: DbSpace;

beforeEach(async () => {
  space = createTestSpace();
  await space.getTable(fx.RtCustomer).insertMany(CUSTOMERS);
  await space.getTable(fx.RtTask).insertMany(TASKS);
});

/** `RtTaskCards` rows (the view's own fields only). */
const CARDS = [
  { id: 2, title: "b", priority: 2 },
  { id: 4, title: "d", priority: 3, style: { color: "red", size: "L" } },
  { id: 5, title: "e", priority: 2 },
];

const ids = (rows: readonly unknown[]) => rows.map((r) => (r as { id: unknown }).id);
const byId = { $sort: { id: 1 } } as const;

const refusal = (view: string, problem: string) =>
  `View "${view}": MemoryAdapter has no native views, so the view is read through its entry table — that works for projection views only (no joins, aggregates, computed columns or renamed fields): ${problem}`;

describe("memory — reading a projection view through its entry table", () => {
  it("a thin view returns its entry's rows under the view filter, with every inherited field", async () => {
    const rows = await space.getView(fx.RtOpenTasks).findMany({ filter: {}, controls: byId });
    expect(ids(rows)).toEqual([1, 3, 4, 5]);
    expect(rows[0]).toMatchObject(TASKS[0]);
    // The entry table still reads through its own adapter, unfiltered
    expect(await space.getTable(fx.RtTask).count()).toBe(5);
  });

  it("ANDs the query filter with the view filter", async () => {
    const view = space.getView(fx.RtOpenTasks);
    const rows = await view.findMany({ filter: { priority: { $gte: 2 } }, controls: byId });
    expect(ids(rows)).toEqual([4, 5]);
    expect(await view.findOne({ filter: { status: "done" }, controls: {} })).toBeNull();
    expect(await view.findById(4)).toMatchObject({ id: 4, title: "d" });
    expect(await view.findById(2)).toBeNull();
  });

  it("sorts and pages the view's rows", async () => {
    const rows = await space.getView(fx.RtOpenTasks).findMany({
      filter: {},
      controls: { $sort: { estimate: -1 }, $skip: 1, $limit: 2 },
    });
    expect(ids(rows)).toEqual([1, 5]);
  });

  it("counts the view's rows only", async () => {
    const view = space.getView(fx.RtOpenTasks);
    expect(await view.count()).toBe(4);
    expect(await view.count({ filter: { customerId: 2 } })).toBe(2);
    const page = await view.findManyWithCount({ filter: {}, controls: { ...byId, $limit: 2 } });
    expect(page.count).toBe(4);
    expect(ids(page.data)).toEqual([1, 3]);
  });

  it("aggregates over the view's rows only", async () => {
    const rows = await space.getView(fx.RtOpenTasks).aggregate({
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", { $fn: "count", $field: "*", $as: "n" }],
        $sort: { status: 1 },
      },
    } as never);
    expect(rows).toEqual([
      { status: "open", n: 3 },
      { status: "review", n: 1 },
    ]);
  });

  it("$select narrows to the chosen view fields", async () => {
    const rows = await space
      .getView(fx.RtOpenTasks)
      .findMany({ filter: {}, controls: { ...byId, $select: ["id", "title"] } });
    expect(rows).toEqual([
      { id: 1, title: "a" },
      { id: 3, title: "c" },
      { id: 4, title: "d" },
      { id: 5, title: "e" },
    ]);
  });

  it("an explicit view returns only its own fields — the entry's other columns never leak", async () => {
    const rows = await space.getView(fx.RtTaskCards).findMany({ filter: {}, controls: byId });
    expect(rows).toEqual(CARDS);
  });

  it("`!=` and `not in` over an optional field skip its NULL rows, as a SQL view does", async () => {
    // Task 3 has no priority: `priority != 1` is unknown for it in SQL, not true
    const cards = await space.getView(fx.RtTaskCards).findMany({ filter: {}, controls: byId });
    expect(ids(cards)).not.toContain(3);
    const unranked = await space
      .getView(fx.RtUnrankedTasks)
      .findMany({ filter: {}, controls: byId });
    expect(unranked).toEqual([{ id: 4, priority: 3 }]);
  });

  it("a host-computed field is allowed (T5) and its key never reaches memory — the host fills it", async () => {
    const view = space.getView(fx.RtTaskCards);
    expect(view.readThroughProblems()).toEqual([]);
    expect(view.hostComputedFields.get("badge")).toEqual(["title"]);
    const entry = space.getTable(fx.RtTask).dbAdapter;
    const reads = vi.spyOn(entry, "findMany");
    const sent = () => reads.mock.lastCall![0].controls.$select?.asArray;

    // No $select: the view's columns, the host field not among them
    expect(await view.findById(4)).toEqual(CARDS[1]);
    const rows = await view.findMany({ filter: {}, controls: byId });
    expect(sent()).toEqual(["id", "title", "priority", "style"]);
    expect(rows.every((row) => !("badge" in (row as object)))).toBe(true);

    // Selected: its input is read instead; the db layer neither fills nor strips
    const selected = await view.findMany({
      filter: {},
      controls: { ...byId, $select: ["id", "badge"] },
    });
    expect(sent()).toEqual(["id", "title"]);
    expect(selected[0]).toEqual({ id: 2, title: "b" });
  });

  it("a projection view over a provider-backed table reads the provider", async () => {
    setMemoryProvider(space, fx.RtTask, () => [TASKS[1], TASKS[3]]);
    const rows = await space.getView(fx.RtOpenTasks).findMany({ filter: {}, controls: byId });
    expect(ids(rows)).toEqual([4]);
  });
});

describe("memory — a read-through view never returns an entry-only column", () => {
  // An exclusion or empty `$select` must not widen the read to the entry row
  const cards = () => space.getView(fx.RtTaskCards);
  const read = (select: unknown) =>
    cards().findMany({ filter: {}, controls: { ...byId, $select: select } } as never);

  it("an exclusion keeps to the view's other fields", async () => {
    expect(await read({ title: 0 })).toEqual(CARDS.map(({ title: _title, ...row }) => row));
    expect(
      await cards().findOne({ filter: { id: 4 }, controls: { $select: { priority: 0 } } } as never),
    ).toEqual({ id: 4, title: "d", style: { color: "red", size: "L" } });
    const page = await cards().findManyWithCount({
      filter: {},
      controls: { ...byId, $select: { priority: 0 } },
    } as never);
    expect(page.data).toEqual(CARDS.map(({ priority: _priority, ...row }) => row));
  });

  it("an empty $select (object or array) reads the view's fields, as none does", async () => {
    expect(await read({})).toEqual(CARDS);
    expect(await read([])).toEqual(CARDS);
  });

  it("a nested exclusion reads the other leaves of its object", async () => {
    const rows = await read({ "style.size": 0 });
    expect(rows[1]).toEqual({ id: 4, title: "d", priority: 3, style: { color: "red" } });
    expect(rows).toEqual([CARDS[0], rows[1], CARDS[2]]);
  });

  it("excluding every view field is refused — an empty read would be the whole entry row", async () => {
    await expect(read({ id: 0, title: 0, priority: 0, style: 0 })).rejects.toMatchObject({
      code: "INVALID_QUERY",
    });
  });

  it("an encrypted entry-only column never reaches the view, as ciphertext or otherwise", async () => {
    const vault = new DbSpace(() => new MemoryAdapter(), {
      encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
    });
    await vault.getTable(fx.RtVault).insertOne({ id: 1, label: "x", secret: "s3cret" });
    const view = vault.getView(fx.RtVaultCards);
    expect(
      await view.findMany({ filter: {}, controls: { $select: { label: 0 } } } as never),
    ).toEqual([{ id: 1 }]);
    expect(await view.findMany({ filter: {}, controls: { $select: {} } } as never)).toEqual([
      { id: 1, label: "x" },
    ]);
  });
});

describe("memory — relations of a thin view are its entry's", () => {
  it("$with loads a `to` relation of a thin view", async () => {
    const rows = await space.getView(fx.RtOpenTasks).findMany({
      filter: { id: { $in: [1, 4] } },
      controls: { ...byId, $with: [{ name: "customer" }], $select: ["id", "customerId"] },
    } as never);
    expect(rows).toEqual([
      { id: 1, customerId: 1, customer: { id: 1, name: "Ann" } },
      { id: 4, customer: null },
    ]);
  });

  it("$with loads a `from` relation of a thin view, keyed by its entry table — as the table does", async () => {
    const query = {
      filter: {},
      controls: { ...byId, $with: [{ name: "tasks", controls: { $select: ["id"], ...byId } }] },
    } as never;
    const rows = (await space.getView(fx.RtCustomerRows).findMany(query)) as Array<{
      tasks: Array<{ id: number }>;
    }>;
    expect(rows.map((r) => r.tasks.map((task) => task.id))).toEqual([
      [1, 2],
      [3, 5],
    ]);
    expect(rows).toEqual(await space.getTable(fx.RtCustomer).findMany(query));
  });
});

describe("memory — views that need a view engine are refused", () => {
  it("a join view is refused when the space first hands it out", () => {
    const message = refusal("rt_task_customers", `it joins "rt_customers"`);
    expect(() => space.getView(fx.RtTaskCustomers)).toThrow(message);
    expect(() => space.get(fx.RtTaskCustomers)).toThrow(message);
  });
});

describe("memory — schema sync of read-through views", () => {
  it("reports a projection view in-sync and creates nothing for it", async () => {
    const db = createTestSpace();
    const sync = new SchemaSync(db);
    const types = [fx.RtCustomer, fx.RtTask, fx.RtOpenTasks, fx.RtTaskCards];
    const first = await sync.run(types, { force: true });
    expect(first.status).toBe("synced");
    const status = (name: string) => first.entries.find((e) => e.name === name)?.status;
    expect(status("rt_open_tasks")).toBe("in-sync");
    expect(status("rt_task_cards")).toBe("in-sync");
    expect(await db.getAdapter(fx.RtTask).getObjectKind!("rt_open_tasks")).toBeUndefined();

    const again = await sync.run(types, { force: true });
    expect(again.entries.filter((e) => e.viewType).map((e) => e.status)).toEqual([
      "in-sync",
      "in-sync",
    ]);
  });

  it("pre-flight refuses a join view with the read-through message", async () => {
    const db = createTestSpace();
    const result = await new SchemaSync(db).run(
      [fx.RtCustomer, fx.RtTask, fx.RtOpenTasks, fx.RtTaskCustomers],
      { force: true, onError: "silent" },
    );
    expect(result.status).toBe("refused");
    expect(result.entries.find((e) => e.name === "rt_task_customers")!.errors).toEqual([
      refusal("rt_task_customers", `it joins "rt_customers"`),
    ]);
    expect(result.entries.find((e) => e.name === "rt_open_tasks")!.errors).toEqual([]);
  });
});

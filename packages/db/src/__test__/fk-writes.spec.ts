import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { rewriteRowsStep } from "../schema/rewrite-rows-step";
import { DbSpace } from "../table/db-space";
import type { AtscriptDbTable } from "../table/db-table";
import type { TDbUpdateResult } from "../types";
import type { FilterExpr } from "@uniqu/core";
import { matchesFilter, MockAdapter, OrderedMockAdapter, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fk-writes.as");
});

/** Applies `updateOne` to its rows; all tables of a space share one store. */
class RowsAdapter extends OrderedMockAdapter {
  override async updateOne(
    filter: FilterExpr,
    data: Record<string, unknown>,
    ...rest: any[]
  ): Promise<TDbUpdateResult> {
    await super.updateOne(filter, data, ...rest);
    const row = this._rows().find((r) => matchesFilter(r, filter));
    if (row) Object.assign(row, data);
    return { matchedCount: row ? 1 : 0, modifiedCount: row ? 1 : 0 };
  }
}

type TMode = "strip" | "reject";

function setup(unwritable: TMode = "strip") {
  const store: MockAdapter["store"] = new Map();
  const calls: MockAdapter["calls"] = [];
  const space = new DbSpace(
    () => {
      const adapter = new RowsAdapter();
      adapter.store = store;
      adapter.calls = calls;
      return adapter;
    },
    { unwritable },
  );
  const table = (name: string) => space.getTable(fx[name]) as AtscriptDbTable<any>;
  // every table registered: the cascades and lookups search them
  for (const type of Object.values(fx)) if (type?.metadata?.has?.("db.table")) space.getTable(type);
  return { space, store, calls, table };
}

const path = (p: string) => ({ name: "Validation Error", errors: [{ path: p }] });

describe.each<TMode>(["strip", "reject"])("the SDK's own writes, unwritable: %s", (mode) => {
  it("onDelete 'setNull' clears a create-only foreign key", async () => {
    const { store, table } = setup(mode);
    store.set("fw_users", [{ id: 1 }, { id: 2 }]);
    store.set("fw_docs", [
      { id: 1, createdBy: 1 },
      { id: 2, createdBy: 2 },
    ]);
    await table("FwUser").deleteOne(1);
    expect(store.get("fw_docs")).toEqual([
      { id: 1, createdBy: null },
      { id: 2, createdBy: 2 },
    ]);
  });

  it("rewriteRowsStep rewrites fields only the insert writes", async () => {
    const { space, store } = setup(mode);
    const rows = [
      { id: 1, code: " a ", createdAt: 5 },
      { id: 2, code: "B", createdAt: 6000 },
    ];
    store.set("fw_docs", rows);
    const byField = rewriteRowsStep(fx.FwDoc, {
      field: "code",
      map: (v: string) => v.trim().toUpperCase(),
    });
    expect(await byField.run(space)).toEqual({ note: "rewrote 1 of 2 rows" });
    const byRow = rewriteRowsStep(fx.FwDoc, {
      map: (row: any) => ({ ...row, createdAt: row.createdAt < 1000 ? 5000 : row.createdAt }),
    });
    expect(await byRow.run(space)).toEqual({ note: "rewrote 1 of 2 rows" });
    expect(rows).toEqual([
      { id: 1, code: "A", createdAt: 5000 },
      { id: 2, code: "B", createdAt: 6000 },
    ]);
  });

  it("a caller cannot ask for it", async () => {
    const { store, table } = setup(mode);
    store.set("fw_docs", [{ id: 1, code: "a" }]);
    const opts = { _serverWrite: true, serverWrite: true } as object;
    const write = async () => {
      await table("FwDoc").bulkUpdate([{ id: 1, code: "x" }], opts);
      await table("FwDoc").updateMany({ id: 1 }, { code: "x" }, opts);
    };
    await (mode === "reject"
      ? expect(write()).rejects.toMatchObject({ code: "FIELD_NOT_WRITABLE" })
      : write());
    expect(store.get("fw_docs")).toEqual([{ id: 1, code: "a" }]);
  });
});

describe("onDelete 'setDefault' without native foreign keys", () => {
  it("sets the children to the column's default", async () => {
    const { store, table } = setup();
    store.set("fw_users", [{ id: 1 }, { id: 2 }]);
    store.set("fw_tickets", [{ id: 7, assigneeId: 2 }]);
    await table("FwUser").deleteOne(2);
    expect(store.get("fw_tickets")).toEqual([{ id: 7, assigneeId: 1 }]);
    expect(store.get("fw_users")).toEqual([{ id: 1 }]);
  });

  it("refuses to delete the default itself while children reference it", async () => {
    const { store, table } = setup();
    store.set("fw_users", [{ id: 1 }]);
    store.set("fw_tickets", [{ id: 7, assigneeId: 1 }]);
    await expect(table("FwUser").deleteOne(1)).rejects.toMatchObject({
      code: "CONFLICT",
      errors: [{ code: "FK_RESTRICT", params: { referencedBy: "fw_tickets" } }],
    });
    store.set("fw_tickets", []);
    expect(await table("FwUser").deleteOne(1)).toEqual({ deletedCount: 1 });
  });

  it("a child that another key cascades does not block it", async () => {
    const { store, table } = setup();
    store.set("fw_users", [{ id: 1 }, { id: 2 }]);
    store.set("fw_hires", [
      { id: 7, ownerId: 1, backupId: 1 },
      { id: 8, ownerId: 2, backupId: null },
    ]);
    expect(await table("FwUser").deleteOne(1)).toEqual({ deletedCount: 1 });
    expect(store.get("fw_hires")).toEqual([{ id: 8, ownerId: 2, backupId: null }]);
    // one child left that nothing cascades
    store.set("fw_users", [{ id: 1 }, { id: 2 }]);
    store.set("fw_hires", [
      { id: 7, ownerId: 1, backupId: 1 },
      { id: 8, ownerId: 2, backupId: 1 },
    ]);
    await expect(table("FwUser").deleteOne(1)).rejects.toMatchObject({
      errors: [{ params: { referencedBy: "fw_hires" } }],
    });
    expect(store.get("fw_hires")).toHaveLength(2);
  });

  it("refuses the delete when the default names no row", async () => {
    const { store, table } = setup();
    store.set("fw_users", [{ id: 2 }]);
    store.set("fw_tickets", [{ id: 7, assigneeId: 2 }]);
    await expect(table("FwUser").deleteOne(2)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.get("fw_tickets")).toEqual([{ id: 7, assigneeId: 2 }]);
  });
});

describe("a composite foreign key in a batch", () => {
  const lines = (...keys: Array<[string, number]>) =>
    keys.map(([tenant, no], i) => ({ id: i + 1, tenant, no }));

  it("is checked as a whole key, not column by column", async () => {
    const { store, table } = setup();
    store.set("fw_orders", [
      { tenant: "a", no: 1 },
      { tenant: "b", no: 2 },
    ]);
    const insert = (rows: object[]) => table("FwLine").insertMany(rows as never);
    await expect(insert(lines(["a", 1], ["a", 99]))).rejects.toMatchObject({
      code: "FK_VIOLATION",
      errors: [{ path: "tenant" }, { path: "no" }],
    });
    await expect(insert(lines(["a", 2], ["b", 1]))).rejects.toMatchObject({
      code: "FK_VIOLATION",
    });
    await insert(lines(["a", 1], ["b", 2], ["a", 1]));
    expect(store.get("fw_lines")).toHaveLength(3);
  });

  it("looks a large batch up in chunks", async () => {
    const { store, table, calls } = setup();
    const keys = Array.from({ length: 1200 }, (_, i): [string, number] => ["a", i]);
    store.set(
      "fw_orders",
      keys.map(([tenant, no]) => ({ tenant, no })),
    );
    await table("FwLine").insertMany(lines(...keys) as never);
    const counts = calls.filter((c) => c.method === "count");
    expect(counts.map((c) => c.args[0].filter.$or.length)).toEqual([500, 500, 200]);
  });
});

describe("a required foreign key", () => {
  let t: ReturnType<typeof setup>;

  beforeEach(() => {
    t = setup();
    t.store.set("fw_users", [{ id: 1, name: "u" }]);
    t.store.set("fw_projects", [{ id: 1, title: "p", ownerId: 1 }]);
    t.store.set("fw_tasks", [{ id: 1, title: "t", projectId: 1 }]);
  });

  const writes = () => t.calls.filter((c) => /^(insert|replace|update)/.test(c.method));

  it("missing from an insert or a replace is the ordinary required-field error", async () => {
    const tasks = t.table("FwTask");
    await expect(tasks.insertOne({ id: 2, title: "t" })).rejects.toMatchObject(path("projectId"));
    await expect(
      tasks.insertMany([
        { id: 2, title: "t", projectId: 1 },
        { id: 3, title: "t" },
      ] as never),
    ).rejects.toMatchObject(path("[1].projectId"));
    await expect(tasks.replaceOne({ id: 1, title: "t2" })).rejects.toMatchObject(path("projectId"));
    await expect(tasks.replaceMany({}, { title: "t2" })).rejects.toMatchObject(path("projectId"));
    expect(writes()).toEqual([]);
    // the same error as any other required number
    const failed = (row: object) =>
      tasks.insertOne(row as never).then(
        () => undefined,
        (e: { errors: Array<{ path: string }> }) => ({ ...e.errors[0]!, path: "" }),
      );
    expect(await failed({ id: 2, title: "t" })).toEqual(await failed({ title: "t", projectId: 1 }));
  });

  it("is not asked of a patch, nor when it is optional", async () => {
    const tasks = t.table("FwTask");
    await tasks.updateOne({ id: 1, title: "t2" });
    await tasks.insertOne({ id: 2, title: "t", projectId: 1 }); // no reviewerId
    expect(t.store.get("fw_tasks")).toHaveLength(2);
  });

  it("is supplied by a default, a write guard, a nested TO object or the parent", async () => {
    await t.table("FwTicket").insertOne({ id: 1 });
    const tasks = t.table("FwTask");
    await tasks.insertOne(
      { id: 2, title: "t" },
      { guard: (ctx) => void ((ctx.rows[0] as any).projectId = 1) },
    );
    await tasks.insertOne({ id: 3, title: "t", project: { id: 5, title: "p", ownerId: 1 } });
    await t.table("FwProject").insertOne({
      id: 6,
      title: "p",
      owner: { id: 9 },
      tasks: [{ id: 4, title: "t" }],
    } as never);
    const links = t.store.get("fw_tasks")!.map((r) => [r.id, r.projectId]);
    expect(links).toEqual([
      [1, 1],
      [2, 1],
      [3, 5],
      [4, 6],
    ]);
  });

  it("missing from a nested row is refused at its path, before any write", async () => {
    await expect(
      t.table("FwTask").insertOne({ id: 2, title: "t", project: { id: 5, title: "p" } } as never),
    ).rejects.toMatchObject(path("project.ownerId"));
    await expect(
      t.table("FwUser").insertOne({ id: 3 }), // no foreign key at all
    ).resolves.toBeDefined();
    expect(writes()).toHaveLength(1);
  });

  it("validateRows reports it, and accepts a nested object for it", async () => {
    const tasks = t.table("FwTask");
    const missing = { index: 0, path: "projectId" };
    expect(await tasks.validateRows([{ id: 2, title: "t" }])).toMatchObject([missing]);
    expect(await tasks.validateRows([{ id: 1, title: "t" }], "replace")).toMatchObject([missing]);
    expect(await tasks.validateRows([{ id: 1, title: "t" }], "patch")).toEqual([]);
    const project = { id: 5, title: "p", ownerId: 1 };
    expect(await tasks.validateRows([{ id: 2, title: "t", project }])).toEqual([]);
  });
});

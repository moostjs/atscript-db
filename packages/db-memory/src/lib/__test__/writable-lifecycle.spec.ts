import { describe, it, expect, beforeAll, beforeEach } from "vite-plus/test";

import { bootstrapStoredTables, createTestSpace, prepareFixtures } from "./test-utils";

// `@db.writable.create` on a document adapter (since 0.1.213): a full replace
// carries the stored create-only values over — a whole object field too —
// and a patch or replace payload cannot overwrite them.

let fx: Record<string, any>;
let orders: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/writable-lifecycle.as");
});

beforeEach(async () => {
  const space = createTestSpace();
  await bootstrapStoredTables(space, [fx.WlOrder]);
  orders = space.getTable(fx.WlOrder);
  await orders.insertOne({
    id: 1,
    code: "C1",
    address: { street: "s1", city: "c1" },
    title: "a",
    approvedBy: "x",
  });
});

const kept = { id: 1, code: "C1", address: { street: "s1", city: "c1" } };

describe("[memory] @db.writable.*", () => {
  // WHY: the insert never stores an update-only value.
  it("an insert drops update-only fields", async () => {
    expect(await orders.findById(1)).toEqual({ ...kept, title: "a" });
  });

  // WHY: a document replace rewrites the whole row — the create-only values must be carried over.
  it("replaceOne keeps create-only values, sent or not", async () => {
    await orders.replaceOne({ id: 1, title: "b" });
    expect(await orders.findById(1)).toEqual({ ...kept, title: "b" });
    await orders.replaceOne({ id: 1, code: "X", address: { street: "s", city: "c" }, title: "c" });
    expect(await orders.findById(1)).toEqual({ ...kept, title: "c" });
  });

  // WHY: patches keep them too, and write the rest.
  it("patches keep create-only values", async () => {
    await orders.updateOne({ id: 1, code: "X", title: "d", approvedBy: "me" });
    await orders.updateMany({ id: 1 }, { address: { street: "s", city: "c" } });
    expect(await orders.findById(1)).toEqual({ ...kept, title: "d", approvedBy: "me" });
  });
});

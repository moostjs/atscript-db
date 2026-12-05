import { describe, it, expect, beforeAll, beforeEach, vi } from "vite-plus/test";

import { bootstrapStoredTables, createTestSpace, prepareFixtures } from "./test-utils";

/**
 * deleteOne by an id that fits the primary key AND a unique index (since
 * 0.1.216): the key alone first when nothing else needs the pin.
 */

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/round-trips.as");
});

describe("[memory] deleteOne by an id two identifications fit", () => {
  let space: ReturnType<typeof createTestSpace>;
  const t = (type: unknown) => space.getTable(type as never) as any;
  const keys = async (type: unknown) =>
    ((await t(type).findMany({ filter: {}, controls: { $sort: { id: 1 } } })) as any[]).map(
      (r) => r.id,
    );
  /** Spies on the table's adapter: transactions, reads, deletes. */
  const spies = (type: unknown) => {
    const adapter = space.getAdapter(type as never);
    return {
      tx: vi.spyOn(adapter, "withTransaction"),
      reads: vi.spyOn(adapter, "findMany"),
      deletes: vi.spyOn(adapter, "deleteOne"),
    };
  };

  beforeEach(async () => {
    space = createTestSpace();
    await bootstrapStoredTables(space, [fx.RtUser, fx.RtOrg, fx.RtMember]);
    // "abc" / "o1" is the key of one row AND the unique value of another
    await t(fx.RtUser).insertMany([
      { id: "abc", email: "a@x", tenant: "t1" },
      { id: "zz", email: "abc", tenant: "t2" },
    ]);
    await t(fx.RtOrg).insertMany([
      { id: "o1", code: "acme" },
      { id: "o2", code: "o1" },
    ]);
    await t(fx.RtMember).insertMany([
      { id: 1, orgId: "o1" },
      { id: 2, orgId: "o2" },
    ]);
  });

  it("by the primary key: one delete, no read, no transaction", async () => {
    // WHY: the row the key names is the row the pin picks — no pin read.
    const s = spies(fx.RtUser);
    expect(await t(fx.RtUser).deleteOne("abc")).toEqual({ deletedCount: 1 });
    expect(s.tx).not.toHaveBeenCalled();
    expect(s.reads).not.toHaveBeenCalled();
    expect(s.deletes).toHaveBeenCalledTimes(1);
    expect(await keys(fx.RtUser)).toEqual(["zz"]);
  });

  it("by the unique key and under a scope: the key-first miss, then the pin", async () => {
    // WHY: a key-first miss (no such key, or the key row out of scope) falls
    // back to the pin in a transaction and deletes the row it picks.
    const s = spies(fx.RtUser);
    expect(await t(fx.RtUser).deleteOne("a@x")).toEqual({ deletedCount: 1 });
    expect(s.deletes).toHaveBeenCalledTimes(2);
    expect(s.tx).toHaveBeenCalledTimes(1);
    expect(await keys(fx.RtUser)).toEqual(["zz"]);
    await t(fx.RtUser).insertOne({ id: "abc", email: "a@x", tenant: "t1" });
    s.deletes.mockClear();
    expect(await t(fx.RtUser).deleteOne("abc", { scope: { tenant: "t2" } })).toEqual({
      deletedCount: 1,
    });
    expect(s.deletes).toHaveBeenCalledTimes(2);
    expect(await keys(fx.RtUser)).toEqual(["abc"]);
  });

  it("a table the core cascades into keeps the pin; one nothing references does not", async () => {
    // WHY: the core cascade must run for the row the delete targets, so only
    // a delete with no core cascade takes the key-first path.
    const orgs = spies(fx.RtOrg);
    expect(await t(fx.RtOrg).deleteOne("o1")).toEqual({ deletedCount: 1 });
    expect(orgs.tx).toHaveBeenCalled();
    expect(orgs.reads).toHaveBeenCalled();
    expect(await keys(fx.RtOrg)).toEqual(["o2"]);
    expect(await keys(fx.RtMember)).toEqual([2]);
    const users = spies(fx.RtUser);
    expect(await t(fx.RtUser).deleteOne("abc")).toEqual({ deletedCount: 1 });
    expect(users.tx).not.toHaveBeenCalled();
  });
});

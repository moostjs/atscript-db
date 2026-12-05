import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { prepareFixtures } from "./test-utils";

// WHY: a write to a table with relations skips every nested-write phase when
// no item carries navigation data. Each case runs the same
// nav-free item alone (the skip) and beside an item with TO / FROM / VIA data
// (the nested phases run for the call); the nav-free item must come out the
// same either way: its result, its row, its stored children and links.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/nav-free-writes.as");
});

async function seeded() {
  const driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  const t = (type: unknown) => space.getTable(type as never) as any;
  for (const type of [fx.NfOwner, fx.NfTag, fx.NfParent, fx.NfChild, fx.NfLink]) {
    await t(type).ensureTable();
  }
  await t(fx.NfTag).insertMany([{ id: 100 }, { id: 200 }, { id: 400 }]);
  await t(fx.NfOwner).insertMany([
    { id: 1, name: "o1" },
    { id: 2, name: "o2" },
  ]);
  await t(fx.NfParent).insertMany([
    { id: 1, name: "p1", ownerId: 1, children: [{ id: 10, label: "c" }], tags: [{ id: 100 }] },
    { id: 2, name: "p2", ownerId: 2 },
  ]);
  const state = async (id: number) => ({
    row: await t(fx.NfParent).findOne({ filter: { id } }),
    children: await t(fx.NfChild).findMany({
      filter: { parentId: id },
      controls: { $sort: { id: 1 } },
    }),
    links: await t(fx.NfLink).findMany({
      filter: { parentId: id },
      controls: { $select: ["tagId"], $sort: { tagId: 1 } },
    }),
  });
  return { parents: t(fx.NfParent), children: t(fx.NfChild), state };
}

/** Runs `write(extra)` alone and beside a nav-carrying item; returns both outcomes for item `id`. */
async function both(
  id: number,
  write: (parents: any, extra: Array<Record<string, unknown>>) => Promise<unknown>,
  navItem: Record<string, unknown>,
) {
  const alone = await seeded();
  const aloneResult = await write(alone.parents, []);
  const beside = await seeded();
  const besideResult = await write(beside.parents, [navItem]);
  // the nested phases did run beside
  expect(await beside.children.count({ filter: {} })).toBeGreaterThan(1);
  return {
    alone: { result: aloneResult, state: await alone.state(id) },
    beside: { result: besideResult, state: await beside.state(id) },
  };
}

/** An insert-ignore result's first two input rows (one conflict, one insert). */
const slots = (r: any) => ({
  id: r.insertedIds[0],
  inserted: r.inserted.filter((i: number) => i < 2),
  conflicts: r.conflicts,
});

describe("writes without navigation data on a table with relations", () => {
  it("insertMany", async () => {
    const out = await both(
      3,
      (p, extra) => p.insertMany([{ id: 3, name: "p3", ownerId: 2 }, ...extra]),
      { id: 4, owner: { id: 9, name: "o9" }, children: [{ id: 40 }], tags: [{ id: 400 }] },
    );
    expect((out.alone.result as any).insertedIds[0]).toBe(
      (out.beside.result as any).insertedIds[0],
    );
    expect(out.alone.state).toEqual(out.beside.state);
    expect(out.alone.state.row).toMatchObject({ id: 3, name: "p3", ownerId: 2 });
  });

  it('insertMany with onConflict: "ignore"', async () => {
    const out = await both(
      3,
      (p, extra) =>
        p.insertMany([{ id: 1, name: "dup" }, { id: 3, name: "p3" }, ...extra], {
          onConflict: "ignore",
        }),
      { id: 4, children: [{ id: 40 }] },
    );
    expect(slots(out.alone.result)).toEqual(slots(out.beside.result));
    expect(slots(out.alone.result)).toEqual({ id: 3, inserted: [1], conflicts: [0] });
    expect(out.alone.state).toEqual(out.beside.state);
  });

  it("bulkReplace keeps the stored children and links", async () => {
    const out = await both(
      1,
      (p, extra) => p.bulkReplace([{ id: 1, name: "p1b", ownerId: 2 }, ...extra]),
      {
        id: 2,
        name: "p2b",
        owner: { id: 2, name: "o2b" },
        children: [{ id: 20 }],
        tags: [{ id: 200 }],
      },
    );
    expect(out.alone.state).toEqual(out.beside.state);
    expect(out.alone.state.row).toMatchObject({ id: 1, name: "p1b", ownerId: 2 });
    expect(out.alone.state.children).toHaveLength(1);
    expect(out.alone.state.links).toEqual([{ tagId: 100 }]);
  });

  it("bulkUpdate keeps the stored children and links", async () => {
    const out = await both(1, (p, extra) => p.bulkUpdate([{ id: 1, name: "p1c" }, ...extra]), {
      id: 2,
      owner: { name: "o2c" },
      children: { $insert: [{ id: 21 }, { id: 22 }] },
    });
    expect(out.alone.state).toEqual(out.beside.state);
    expect(out.alone.state.row).toMatchObject({ id: 1, name: "p1c", ownerId: 1 });
  });
});

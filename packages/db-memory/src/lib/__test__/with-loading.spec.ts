import { DbSpace, type DbQuery } from "@atscript/db";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MemoryAdapter } from "../memory-adapter";
import { prepareFixtures } from "./test-utils";

// How the generic `$with` loader reads: in parallel outside a transaction, one
// statement at a time inside one (a transaction is one connection), and what
// it refuses in a relation's `$select`.

let fx: Record<string, any>;
let space: DbSpace;
let running = 0;
let peak = 0;

/** Counts the reads in flight. */
class CountingAdapter extends MemoryAdapter {
  override async findMany(query: DbQuery): Promise<Array<Record<string, unknown>>> {
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    try {
      return await super.findMany(query);
    } finally {
      running--;
    }
  }
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/with-controls.as");
});

beforeEach(async () => {
  space = new DbSpace(() => new CountingAdapter());
  await space.getTable(fx.WsTicket).insertMany([{ key: "K1", title: "one" }]);
  await space
    .getTable(fx.WsIssue)
    .insertMany([{ id: 1, title: "a", severity: 1, ticketKey: "K1" }]);
  await space.getTable(fx.WsLabel).insertMany([{ id: 1, name: "bug" }]);
  await space.getTable(fx.WsTicketLabel).insertMany([{ id: 1, ticketKey: "K1", labelId: 1 }]);
  peak = 0;
});

const withBoth = {
  filter: {},
  controls: {
    $with: [
      { name: "issues", filter: {}, controls: {} },
      { name: "labels", filter: {}, controls: {} },
    ],
  },
} as never;

describe("MemoryAdapter — loading $with relations", () => {
  it("reads sibling relations one after another inside a transaction", async () => {
    const tickets = space.getTable(fx.WsTicket);
    const outside = await tickets.findMany(withBoth);
    expect(peak).toBe(2);
    peak = 0;
    const inside = await tickets.dbAdapter.withTransaction(() => tickets.findMany(withBoth));
    expect(peak).toBe(1);
    expect(inside).toEqual(outside);
    expect(inside[0]).toMatchObject({ issues: [{ id: 1 }], labels: [{ id: 1 }] });
  });

  it("excluding the field a relation is joined by loads the rows without it", async () => {
    const read = async (type: unknown, name: string, $select: unknown) => {
      const rows = (await space.getTable(type as never).findMany({
        filter: {},
        controls: { $with: [{ name, filter: {}, controls: { $select } }] },
      } as never)) as Array<Record<string, any>>;
      return rows.flatMap((row) => row[name] ?? []) as Array<Record<string, unknown>>;
    };
    for (const [related, key] of [
      [await read(fx.WsIssue, "ticket", { key: 0 }), "key"],
      [await read(fx.WsTicket, "issues", { ticketKey: 0 }), "ticketKey"],
      [await read(fx.WsTicket, "labels", { id: 0 }), "id"],
    ] as const) {
      expect(related.length, key).toBeGreaterThan(0);
      for (const row of related) expect(row).not.toHaveProperty(key);
    }
  });
});

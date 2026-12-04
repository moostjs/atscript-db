import { describe, it, expect, beforeAll, afterEach } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { caught, prepareFixtures, RecordingDriver } from "./test-utils";

// `@db.writable.create` / `@db.writable.update` on stored rows (since 0.1.213):
// "strip" drops a field the write may not set and the row keeps its stored
// value (a replace included); "reject" refuses the write before anything is
// written. A create-only key that finds the row, or the foreign key a nested
// write pins a child to its parent by, is no write.

let fx: Record<string, any>;
let driver: BetterSqlite3Driver | undefined;
let recording: RecordingDriver | undefined;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/writable-lifecycle.as");
});

afterEach(() => {
  driver?.close();
  driver = undefined;
});

async function open(unwritable?: "strip" | "reject") {
  driver = new BetterSqlite3Driver(":memory:");
  const d = (recording = new RecordingDriver(driver));
  const space = new DbSpace(() => new SqliteAdapter(d), unwritable ? { unwritable } : undefined);
  const users = space.getTable(fx.WlUser) as any;
  const orders = space.getTable(fx.WlOrder) as any;
  const lines = space.getTable(fx.WlLine) as any;
  await users.ensureTable();
  await orders.ensureTable();
  await lines.ensureTable();
  await users.insertMany([
    { id: 3, name: "u3" },
    { id: 7, name: "u7" },
  ]);
  await orders.insertOne({
    id: 1,
    code: "C1",
    orderType: "std",
    address: { street: "s1", city: "c1" },
    title: "t",
    customerId: 3,
  });
  recording.statements.length = 0;
  return { users, orders, lines };
}

/** The INSERT / UPDATE / DELETE statements run since `open()`. */
const writes = () => recording!.statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql));

/** A new order `id` with the required create-only fields. */
const newOrder = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  code: `C${id}`,
  orderType: "std",
  title: "t",
  ...extra,
});

/** The stored order 1's create-only fields and title. */
async function stored(orders: any) {
  const { code, orderType, address, title } = await orders.findById(1);
  return { code, orderType, address, title };
}

const kept = { code: "C1", orderType: "std", address: { street: "s1", city: "c1" } };

async function refusal(write: Promise<unknown>): Promise<string[]> {
  const error = await caught(write);
  expect(error.code).toBe("FIELD_NOT_WRITABLE");
  return error.errors.map((e) => e.path);
}

describe('[sqlite] unwritable: "strip"', () => {
  // WHY: an insert never stores an update-only value; the column default still applies.
  it("an insert drops update-only fields", async () => {
    const { orders } = await open();
    await orders.insertOne({
      id: 2,
      code: "C2",
      orderType: "std",
      title: "t",
      approvedBy: "x",
      status: "closed",
    });
    const row = await orders.findById(2);
    expect(row.approvedBy ?? null).toBeNull();
    expect(row.status).toBe("open");
  });

  // WHY: a patch never changes a stored create-only value and writes the rest of the patch.
  it("updateOne / bulkUpdate / updateMany keep create-only values", async () => {
    const { orders } = await open();
    await orders.updateOne({
      id: 1,
      code: "X",
      orderType: "o",
      address: { street: "s2", city: "c2" },
      title: "a",
      approvedBy: "me",
    });
    expect(await stored(orders)).toEqual({ ...kept, title: "a" });
    expect((await orders.findById(1)).approvedBy).toBe("me");
    await orders.bulkUpdate([{ id: 1, orderType: "o", title: "b" }]);
    expect(await stored(orders)).toEqual({ ...kept, title: "b" });
    await orders.updateMany({ id: 1 }, { code: "X", title: "c" });
    expect(await stored(orders)).toEqual({ ...kept, title: "c" });
  });

  // WHY: a replace keeps the stored create-only columns — a flattened object's too — whether it sends them or not.
  it("replaceOne / bulkReplace / replaceMany keep create-only columns", async () => {
    const { orders } = await open();
    await orders.replaceOne({ id: 1, title: "a", status: "s" });
    expect(await stored(orders)).toEqual({ ...kept, title: "a" });
    await orders.replaceOne({
      id: 1,
      code: "X",
      orderType: "o",
      address: { street: "s2", city: "c2" },
      title: "b",
      status: "s",
    });
    expect(await stored(orders)).toEqual({ ...kept, title: "b" });
    await orders.bulkReplace([{ id: 1, orderType: "o", title: "c", status: "s" }]);
    expect(await stored(orders)).toEqual({ ...kept, title: "c" });
    await orders.replaceMany({ id: 1 }, { code: "X", title: "d", status: "s" });
    expect(await stored(orders)).toEqual({ ...kept, title: "d" });
  });

  // WHY: a create-only unique key still finds the row it identifies.
  it("a patch finds its row by a create-only unique key", async () => {
    const { orders } = await open();
    expect(await orders.updateOne({ code: "C1", title: "k" })).toMatchObject({ matchedCount: 1 });
    expect(await stored(orders)).toEqual({ ...kept, title: "k" });
  });
});

describe('[sqlite] unwritable: "reject"', () => {
  // WHY: a refused insert writes nothing.
  it("an insert with an update-only field is refused", async () => {
    const { orders } = await open("reject");
    expect(
      await refusal(
        orders.insertMany([
          { id: 2, code: "C2", orderType: "std", title: "t" },
          { id: 3, code: "C3", orderType: "std", title: "t", approvedBy: "x" },
        ]),
      ),
    ).toEqual(["[1].approvedBy"]);
    expect(await orders.count()).toBe(1);
  });

  // WHY: a refused patch or replace changes no row, the batch's other rows included.
  it("patches and replaces with a create-only field are refused", async () => {
    const { orders } = await open("reject");
    expect(await refusal(orders.updateOne({ id: 1, code: "X", title: "n" }))).toEqual(["code"]);
    expect(
      await refusal(
        orders.bulkUpdate([
          { id: 1, title: "n" },
          { id: 1, address: { street: "s2", city: "c2" } },
        ]),
      ),
    ).toEqual(["[1].address"]);
    expect(await refusal(orders.updateMany({ id: 1 }, { orderType: "o" }))).toEqual(["orderType"]);
    expect(
      await refusal(orders.replaceOne({ id: 1, orderType: "o", title: "n", status: "s" })),
    ).toEqual(["orderType"]);
    expect(
      await refusal(orders.replaceMany({ id: 1 }, { code: "X", title: "n", status: "s" })),
    ).toEqual(["code"]);
    expect(await stored(orders)).toEqual({ ...kept, title: "t" });
    // the same writes without them pass, and keep the stored values
    await orders.replaceOne({ id: 1, title: "r", status: "s" });
    await orders.updateOne({ code: "C1", approvedBy: "me" });
    expect(await stored(orders)).toEqual({ ...kept, title: "r" });
  });

  // WHY: nested writes link children by their create-only foreign key — that is no client write.
  it("nested inserts, replaces and patches keep working with a create-only foreign key", async () => {
    const { orders, lines } = await open("reject");
    await orders.insertOne({
      id: 2,
      code: "C2",
      orderType: "std",
      title: "t",
      lines: [{ id: 10, qty: 1 }],
    });
    await orders.replaceOne({
      id: 2,
      title: "r",
      status: "s",
      lines: [
        { id: 10, qty: 2 },
        { id: 11, qty: 3 },
      ],
    });
    await orders.updateOne({ id: 2, lines: { $update: [{ id: 11, qty: 4 }] } });
    const rows = await lines.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    expect(rows).toEqual([
      { id: 10, orderId: 2, qty: 2, checkedAt: null },
      { id: 11, orderId: 2, qty: 4, checkedAt: null },
    ]);
  });
});

describe("[sqlite] nested writes", () => {
  for (const mode of ["strip", "reject"] as const) {
    // WHY: a nested child is gated before validation like the root: its update-only value is no validation error.
    it(`${mode}: a nested child's update-only value is dropped or refused before validation`, async () => {
      const { orders, lines } = await open(mode);
      const insert = orders.insertOne(newOrder(2, { lines: [{ id: 10, qty: 1, checkedAt: "x" }] }));
      if (mode === "strip") {
        await insert;
        expect(await lines.findMany({ filter: {}, controls: {} })).toEqual([
          { id: 10, orderId: 2, qty: 1, checkedAt: null },
        ]);
      } else {
        expect(await refusal(insert)).toEqual(["lines.checkedAt"]);
      }
    });

    // WHY: a create form that initialises an update-only field to null must not 400 — on a nested row either.
    it(`${mode}: an insert's null update-only value is dropped, never refused`, async () => {
      const { orders, lines } = await open(mode);
      await orders.insertOne(
        newOrder(2, { approvedBy: null, lines: [{ id: 10, qty: 1, checkedAt: null }] }),
      );
      expect((await orders.findById(2)).approvedBy ?? null).toBeNull();
      expect(await lines.count()).toBe(1);
    });

    // WHY: a nested insert through a relation linked by an update-only key would store an orphan — refused at the relation, in both modes, before any write.
    it(`${mode}: a nested insert linked by an update-only foreign key is refused`, async () => {
      const { users, orders } = await open(mode);
      const failures = [
        await caught(users.insertOne({ id: 4, name: "u4", approved: [newOrder(2)] })),
        await caught(users.updateOne({ id: 3, approved: { $insert: [newOrder(2)] } })),
        await caught(users.updateOne({ id: 3, approved: { $upsert: [newOrder(2)] } })),
        await caught(users.replaceOne({ id: 3, name: "u3", approved: [newOrder(2)] })),
      ];
      for (const error of failures) {
        expect(error.code).toBe("FIELD_NOT_WRITABLE");
        expect(error.errors).toEqual([
          {
            path: "approved",
            message: expect.stringContaining('links by the update-only "approverId"'),
            params: { field: "approverId", write: "insert" },
          },
        ]);
      }
      expect(writes()).toEqual([]);
      expect(await users.count()).toBe(2);
      expect(await orders.count()).toBe(1);
    });

    // WHY: a nested TO object sets the foreign key it links by — through an update-only key that is an insert's write.
    it(`${mode}: an insert's nested object linked by an update-only key is dropped or refused`, async () => {
      const { users, orders } = await open(mode);
      const insert = orders.insertOne(newOrder(2, { approver: { id: 5, name: "u5" } }));
      if (mode === "strip") {
        await insert;
        expect((await orders.findById(2)).approverId ?? null).toBeNull();
      } else {
        expect(await refusal(insert)).toEqual(["approverId"]);
        expect(writes()).toEqual([]);
      }
      expect(await users.count()).toBe(2);
    });

    // WHY: a replace may send back the row its create-only key links (the expanded owner) — never link or rewrite another row.
    it(`${mode}: a replaced nested object linked by a create-only key must name the stored row`, async () => {
      const { users, orders } = await open(mode);
      await orders.replaceOne({ id: 1, title: "r", status: "s", customer: { id: 3, name: "u3b" } });
      expect((await users.findById(3)).name).toBe("u3b");
      const other = orders.replaceOne({
        id: 1,
        title: "r2",
        status: "s",
        customer: { id: 7, name: "x" },
      });
      if (mode === "strip") await other;
      else expect(await refusal(other)).toEqual(["customerId"]);
      expect((await users.findById(7)).name).toBe("u7");
      expect((await orders.findById(1)).customerId).toBe(3);
    });
  }

  // WHY: a nested row's refusal names its path below the relation — a TO object's as a FROM child's.
  it("reject: a nested object's update-only value is refused at its path", async () => {
    const { users, orders } = await open("reject");
    const insert = orders.insertOne(
      newOrder(2, { customer: { id: 9, name: "u9", nickname: "n" } }),
    );
    expect(await refusal(insert)).toEqual(["customer.nickname"]);
    expect(writes()).toEqual([]);
    expect(await users.count()).toBe(2);
  });

  // WHY: in reject mode a nested child's refusal comes before the root writes anything.
  it("reject: a nested child's update-only value is refused before any write", async () => {
    const { orders } = await open("reject");
    await refusal(orders.insertOne(newOrder(2, { lines: [{ id: 10, qty: 1, checkedAt: 5 }] })));
    expect(writes()).toEqual([]);
  });

  // WHY: one entry per path — an update-only key sent with the nested object linked by it is one refusal, not two.
  it("reject: an update-only key and the nested object linked by it are refused once", async () => {
    const { orders } = await open("reject");
    const insert = orders.insertOne(
      newOrder(2, { approverId: 3, approver: { id: 3, name: "u3" } }),
    );
    expect(await refusal(insert)).toEqual(["approverId"]);
  });

  // WHY: a guard is server code — its nested object naming another row by a create-only key is dropped, never a 400; the caller's is refused before the guard runs.
  it("reject: a guard's replaced nested object naming another row is dropped, the caller's refused", async () => {
    const { users, orders } = await open("reject");
    await orders.replaceOne(
      { id: 1, title: "r", status: "s" },
      { guard: (ctx: any) => void (ctx.rows[0].customer = { id: 7, name: "x" }) },
    );
    expect(await orders.findById(1)).toMatchObject({ title: "r", customerId: 3 });
    expect((await users.findById(7)).name).toBe("u7");
    let guarded = false;
    const caller = orders.replaceOne(
      { id: 1, title: "r2", status: "s", customer: { id: 7, name: "x" } },
      { guard: () => void (guarded = true) },
    );
    expect(await refusal(caller)).toEqual(["customerId"]);
    expect(guarded).toBe(false);
  });
});

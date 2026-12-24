import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// (1) The checks of the levels below a write's root do not refuse a foreign
// key to a row the same write creates — the root, a sibling, an earlier item
// of the batch: that row is checked when its level is written (MongoDB checks
// foreign keys in the SDK, mongodb-memory-server).
// (2) A keyed FROM child of a replace / `$replace` / `$upsert` that is not one
// of the parent's stored children is inserted with its key, never dropped.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/nested-written-rows.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("nested_written_rows");
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
  space = new DbSpace(() => new MongoAdapter(db, client));
  for (const type of Object.values(fx).filter((v) => typeof v === "function")) {
    const adapter = space.getAdapter(type as never);
    await adapter.ensureTable();
    await adapter.syncIndexes();
  }
});

const t = (type: unknown) => space.getTable(type as never) as any;
const all = (type: unknown) => t(type).findMany({ filter: {} });
const byKey = (rows: Array<Record<string, unknown>>, key: string) =>
  [...rows].toSorted((a, b) => String(a[key]).localeCompare(String(b[key])));
const refused = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e,
  );

describe("nested rows that reference rows the same write creates", () => {
  it("P1: a VIA target with a foreign key to the root", async () => {
    await t(fx.WfUser).insertOne({ id: "u1", groups: [{ title: "g", createdBy: "u1" }] });
    expect(await all(fx.WfGroup)).toMatchObject([{ title: "g", createdBy: "u1" }]);
    expect(await all(fx.WfUserGroup)).toHaveLength(1);
  });

  it("P2: a grandchild with a foreign key to the root", async () => {
    await t(fx.WfUser).insertOne({
      id: "u1",
      orders: [{ code: "o1", notes: [{ text: "n", authorId: "u1" }] }],
    });
    expect(await all(fx.WfNote)).toMatchObject([{ orderCode: "o1", authorId: "u1" }]);
  });

  it("P5: a later item's grandchild with a foreign key to an earlier root", async () => {
    await t(fx.WfUser).insertMany([
      { id: "u1" },
      { id: "u2", orders: [{ code: "o2", notes: [{ text: "n", authorId: "u1" }] }] },
    ]);
    expect(await all(fx.WfNote)).toMatchObject([{ orderCode: "o2", authorId: "u1" }]);
  });

  it("a foreign key to a row nobody writes is still refused", async () => {
    const error = await refused(
      t(fx.WfUser).insertOne({
        id: "u1",
        orders: [{ code: "o1", notes: [{ text: "n", authorId: "nobody" }] }],
      }),
    );
    expect(error?.code).toBe("FK_VIOLATION");
  });
});

describe("keyed FROM children that are not stored yet", () => {
  beforeEach(async () => {
    await t(fx.WfUser).insertOne({ id: "u1", orders: [{ code: "o1", label: "first" }] });
  });

  it("replace: a new natural key is inserted, a stored one replaced", async () => {
    const result = await t(fx.WfUser).replaceOne({
      id: "u1",
      orders: [
        { code: "o1", label: "again" },
        { code: "o2", label: "new" },
      ],
    });
    expect(result.matchedCount).toBe(1);
    expect(byKey(await all(fx.WfOrder), "code")).toMatchObject([
      { code: "o1", ownerId: "u1", label: "again" },
      { code: "o2", ownerId: "u1", label: "new" },
    ]);
  });

  it("$replace: new keys inserted, unlisted children removed", async () => {
    await t(fx.WfUser).updateOne({
      id: "u1",
      orders: { $replace: [{ code: "o3", label: "three" }] },
    });
    expect(await all(fx.WfOrder)).toMatchObject([{ code: "o3", ownerId: "u1", label: "three" }]);
  });

  it("$upsert: a stored key is updated, a new one inserted", async () => {
    await t(fx.WfUser).updateOne({
      id: "u1",
      orders: {
        $upsert: [
          { code: "o1", label: "updated" },
          { code: "o4", label: "upserted" },
        ],
      },
    });
    expect(byKey(await all(fx.WfOrder), "code")).toMatchObject([
      { code: "o1", ownerId: "u1", label: "updated" },
      { code: "o4", ownerId: "u1", label: "upserted" },
    ]);
  });

  it("a composite key holding the parent's key: new lines inserted, stored ones replaced", async () => {
    await t(fx.WfOrder).replaceOne({
      code: "o1",
      ownerId: "u1",
      lines: [{ lineNo: 1, qty: 1 }],
    });
    await t(fx.WfOrder).replaceOne({
      code: "o1",
      ownerId: "u1",
      lines: [
        { lineNo: 1, qty: 5 },
        { lineNo: 2, qty: 2 },
      ],
    });
    expect(byKey(await all(fx.WfLine), "lineNo")).toMatchObject([
      { orderCode: "o1", lineNo: 1, qty: 5 },
      { orderCode: "o1", lineNo: 2, qty: 2 },
    ]);
  });

  it("a key stored under another parent is refused, nothing changed", async () => {
    await t(fx.WfUser).insertOne({ id: "u2" });
    const error = await refused(
      t(fx.WfUser).replaceOne({ id: "u2", orders: [{ code: "o1", label: "stolen" }] }),
    );
    expect(error?.code).toBe("CONFLICT");
    expect(await all(fx.WfOrder)).toMatchObject([{ code: "o1", ownerId: "u1", label: "first" }]);
  });
});

describe("VIA targets the same write creates", () => {
  it("W1: a grandchild VIA entry naming the root being inserted", async () => {
    await t(fx.WfUser).insertOne({ id: "u1", orders: [{ code: "o1", watchers: [{ id: "u1" }] }] });
    expect(await all(fx.WfOrderWatcher)).toMatchObject([{ orderCode: "o1", userId: "u1" }]);
  });

  it("W2: a later item's grandchild VIA entry naming an earlier root", async () => {
    await t(fx.WfUser).insertMany([
      { id: "u2" },
      { id: "u3", orders: [{ code: "o3", watchers: [{ id: "u2" }] }] },
    ]);
    expect(await all(fx.WfOrderWatcher)).toMatchObject([{ orderCode: "o3", userId: "u2" }]);
  });

  it("W3: a VIA entry naming a row nobody writes is still refused", async () => {
    const error = await refused(
      t(fx.WfUser).insertOne({ id: "u1", orders: [{ code: "o1", watchers: [{ id: "nobody" }] }] }),
    );
    expect(error?.code).toBe("FK_VIOLATION");
  });
});

describe("ownership of children keyed by the parent's key", () => {
  it("a $update naming another order's line (composite key) is refused, both lines unchanged", async () => {
    await t(fx.WfUser).insertOne({ id: "u1" });
    await t(fx.WfOrder).insertOne({ code: "o1", ownerId: "u1", lines: [{ lineNo: 1, qty: 1 }] });
    await t(fx.WfOrder).insertOne({ code: "o2", ownerId: "u1", lines: [{ lineNo: 1, qty: 2 }] });
    const error = await refused(
      t(fx.WfOrder).updateOne({
        code: "o2",
        lines: { $update: [{ orderCode: "o1", lineNo: 1, qty: 9 }] },
      }),
    );
    expect(error?.code).toBe("CONFLICT");
    expect(byKey(await all(fx.WfLine), "orderCode")).toMatchObject([
      { orderCode: "o1", lineNo: 1, qty: 1 },
      { orderCode: "o2", lineNo: 1, qty: 2 },
    ]);
  });

  it("a $remove naming another order's line (composite key) is refused, both lines stay", async () => {
    await t(fx.WfUser).insertOne({ id: "u1" });
    await t(fx.WfOrder).insertOne({ code: "o1", ownerId: "u1", lines: [{ lineNo: 1, qty: 1 }] });
    await t(fx.WfOrder).insertOne({ code: "o2", ownerId: "u1", lines: [{ lineNo: 1, qty: 2 }] });
    const error = await refused(
      t(fx.WfOrder).updateOne({
        code: "o2",
        lines: { $remove: [{ orderCode: "o1", lineNo: 1 }] },
      }),
    );
    expect(error?.code).toBe("CONFLICT");
    expect(byKey(await all(fx.WfLine), "orderCode")).toMatchObject([
      { orderCode: "o1", lineNo: 1, qty: 1 },
      { orderCode: "o2", lineNo: 1, qty: 2 },
    ]);
  });

  it.each(["$update", "$remove"])(
    "%s: an entry whose key names another order is refused also when no such line is stored",
    async (op) => {
      await t(fx.WfUser).insertOne({ id: "u1" });
      await t(fx.WfOrder).insertOne({ code: "o1", ownerId: "u1", lines: [{ lineNo: 1, qty: 1 }] });
      await t(fx.WfOrder).insertOne({ code: "o2", ownerId: "u1", lines: [{ lineNo: 1, qty: 2 }] });
      const error = await refused(
        t(fx.WfOrder).updateOne({
          code: "o2",
          lines: { [op]: [{ orderCode: "o3", lineNo: 1, qty: 9 }] },
        }),
      );
      expect(error?.code).toBe("CONFLICT");
      expect(byKey(await all(fx.WfLine), "orderCode")).toMatchObject([
        { orderCode: "o1", lineNo: 1, qty: 1 },
        { orderCode: "o2", lineNo: 1, qty: 2 },
      ]);
    },
  );
});

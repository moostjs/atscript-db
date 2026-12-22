import { DbSpace, type AtscriptDbTable } from "@atscript/db";
import { rewriteRowsStep } from "@atscript/db/sync";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// An `@db.ignore` path never reaches the adapter, whatever write names it —
// the same rows as the other adapter's `ignored-writes.spec`.

let fx: Record<string, any>;
let table: AtscriptDbTable<any>;
let accounts: AtscriptDbTable<any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/ignored-writes.as");
});

beforeEach(async () => {
  space = new DbSpace(() => new SqliteAdapter(new BetterSqlite3Driver(":memory:")));
  table = space.getTable(fx.IgThing) as AtscriptDbTable<any>;
  await table.ensureTable();
  accounts = space.getTable(fx.IgAccount) as AtscriptDbTable<any>;
  await accounts.ensureTable();
});

const FULL = {
  id: 1,
  name: "a",
  flat: "S",
  hits: 1,
  merged: { a: "1", x: "S", n: 1 },
  replaced: { a: "1", b: "2", x: "S" },
  json: { a: "1", x: "S" },
  items: [{ key: "k", a: "1", x: "S" }],
};
const STORED = {
  id: 1,
  name: "a",
  merged: { a: "1" },
  replaced: { a: "1", b: "2" },
  json: { a: "1" },
  items: [{ key: "k", a: "1" }],
};
const row = () => table.findById(1 as never);

describe("[sqlite] @db.ignore on writes", () => {
  it("insert and replace, flat, nested, in JSON and in array items", async () => {
    const sent = structuredClone(FULL);
    await table.insertOne(sent);
    expect(await row()).toEqual(STORED);
    expect(sent).toEqual(FULL);
    await table.replaceOne({ ...FULL, name: "b" });
    expect(await row()).toEqual({ ...STORED, name: "b" });
    await table.replaceMany({ id: 1 }, { ...FULL, name: "c" });
    expect(await row()).toEqual({ ...STORED, name: "c" });
  });

  const patches: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["a flat field", { flat: "S", name: "z" }, { name: "z" }],
    ["a merge-strategy object", { merged: { a: "z", x: "S" } }, { merged: { a: "z" } }],
    ["a replaced object", { replaced: { a: "z", x: "S" } }, { replaced: { a: "z", b: null } }],
    ["a JSON object", { json: { a: "z", x: "S" } }, { json: { a: "z" } }],
    [
      "field operators",
      { name: "z", hits: { $inc: 1 }, merged: { n: { $mul: 2 } } },
      { name: "z" },
    ],
    ["a whole array", { items: [{ key: "z", x: "S" }] }, { items: [{ key: "z" }] }],
    [
      "array operators",
      { items: { $insert: [{ key: "z", x: "S" }], $update: [{ key: "k", a: "2", x: "S" }] } },
      { items: [{ key: "k", a: "2" }, { key: "z" }] },
    ],
  ];

  it.each(patches)("a patch: %s", async (_, patch, changed) => {
    const calls: Array<() => Promise<unknown>> = [
      () => table.updateOne({ id: 1, ...patch }),
      () => table.bulkUpdate([{ id: 1, ...patch }]),
      () => table.updateMany({ id: 1 }, patch),
    ];
    for (const call of calls) {
      await table.deleteMany({ id: 1 });
      await table.insertOne(FULL);
      await call();
      expect(await row()).toMatchObject({ ...STORED, ...changed });
      expect(JSON.stringify(await row())).not.toMatch(/"(x|n|flat|hits)":/);
    }
  });

  it("a patch left empty writes nothing, as an empty patch does", async () => {
    await table.insertOne(FULL);
    const none = { matchedCount: 1, modifiedCount: 0 };
    for (const patch of [
      {},
      { flat: "S" },
      { hits: { $inc: 1 } },
      { merged: { x: "S" } },
      { merged: {} },
    ]) {
      expect(await table.updateOne({ id: 1, ...patch })).toEqual(none);
      expect(await table.updateMany({ id: 1 }, patch)).toEqual(none);
    }
    expect(await table.updateOne({ id: 9, flat: "S" })).toEqual({
      matchedCount: 0,
      modifiedCount: 0,
    });
    expect(await row()).toEqual(STORED);
  });

  it("nor does one that only keeps write-only fields: no column, counter or version changes", async () => {
    await accounts.insertOne({ id: 1, name: "a", creds: { key: "K" } });
    const before = (await accounts.findById(1 as never)) as any;
    const none = { matchedCount: 1, modifiedCount: 0 };
    for (const patch of [{ creds: {} }, { flat: "S" }, { flat: "S", creds: {} }]) {
      expect(await accounts.updateOne({ id: 1, ...patch })).toEqual(none);
      expect(await accounts.updateMany({ id: 1 }, patch)).toEqual(none);
    }
    expect(await accounts.findById(1 as never)).toEqual(before);
    // beside another item, and as a versioned touch
    await accounts.insertOne({ id: 2 });
    await accounts.bulkUpdate([
      { id: 2, name: "b" },
      { id: 1, creds: {} },
    ]);
    expect(await accounts.findById(2 as never)).toMatchObject({ name: "b", changes: 1 });
    await accounts.updateOne({ id: 1, creds: {}, $cas: { version: before.version } });
    expect(await accounts.findById(1 as never)).toMatchObject({
      creds: { key: "K" },
      version: before.version + 1,
    });
  });

  it("rewriteRowsStep clears a write-only field map takes out", async () => {
    const seed = () =>
      accounts.replaceOne({ id: 1, smtp: { host: "h", port: 1, password: "P" } } as never);
    await accounts.insertOne({ id: 1 });
    const byRow = rewriteRowsStep(fx.IgAccount, {
      map: (r: any) => ({ ...r, smtp: { host: r.smtp.host } }),
    });
    const byField = rewriteRowsStep(fx.IgAccount, {
      field: "smtp",
      map: (v: any) => ({ host: v.host, port: 9 }),
    });
    for (const [step, port] of [
      [byRow, null],
      [byField, 9],
    ] as const) {
      await seed();
      await step.run(space);
      const { smtp } = (await accounts.findById(1 as never)) as any;
      expect([smtp.host, smtp.port ?? null, smtp.password ?? null]).toEqual(["h", port, null]);
    }
  });
});

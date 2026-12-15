import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Round trips per call against a single-node replica set (transactions run),
// counted as the data commands the client sends.

let replSet: any;
let client: MongoClient;
let space: DbSpace;
let fx: Record<string, any>;
const commands: string[] = [];
const DATA = new Set(["find", "aggregate", "insert", "update", "delete", "commitTransaction"]);
/** The data commands since the last call (resets the log). */
const sent = () => commands.splice(0);

const t = (type: unknown) => space.getTable(type as never) as any;
const ids = async (type: unknown) =>
  ((await t(type).findMany({ filter: {}, controls: { $sort: { _id: 1 } } })) as any[]).map(
    (r) => r._id,
  );

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/round-trips.as");
  const { MongoMemoryReplSet } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 60_000 }],
  });
  client = new MC(replSet.getUri(), { monitorCommands: true });
  client.on("commandStarted", (e) => {
    if (DATA.has(e.commandName)) commands.push(e.commandName);
  });
  await client.connect();
}, 120_000);

afterAll(async () => {
  if (client) await client.close();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  const db = client.db("round_trips");
  await db.dropDatabase();
  space = new DbSpace(() => new MongoAdapter(db, client));
  const types = [fx.RtUser, fx.RtOrg, fx.RtMember, fx.RtHandle, fx.RtCounter];
  expect((await new SchemaSync(space).run(types, { force: true })).status).toBe("synced");
  // "abc" / "o1" is the `_id` of one document AND the unique value of another
  await t(fx.RtUser).insertMany([
    { _id: "abc", email: "a@x", tenant: "t1" },
    { _id: "zz", email: "abc", tenant: "t2" },
  ]);
  await t(fx.RtOrg).insertMany([
    { _id: "o1", code: "acme" },
    { _id: "o2", code: "o1" },
  ]);
  await t(fx.RtMember).insertMany([
    { _id: 1, orgId: "o1" },
    { _id: 2, orgId: "o2" },
  ]);
  sent();
});

describe("[mongo] deleteOne by an id that fits `_id` and a unique index", () => {
  it("by `_id`: one delete, no transaction", async () => {
    // WHY: the document the key names is the one the pin picks — 1 command
    // instead of find + delete + commitTransaction.
    expect(await t(fx.RtUser).deleteOne("abc")).toEqual({ deletedCount: 1 });
    expect(sent()).toEqual(["delete"]);
    expect(await ids(fx.RtUser)).toEqual(["zz"]);
  });

  it("by the unique key and under a scope: the key-first miss, then the pinned transaction", async () => {
    // WHY: a key-first miss falls back to the old path unchanged (+1 command).
    expect(await t(fx.RtUser).deleteOne("a@x")).toEqual({ deletedCount: 1 });
    expect(sent()).toEqual(["delete", "find", "delete", "commitTransaction"]);
    expect(await ids(fx.RtUser)).toEqual(["zz"]);
    await t(fx.RtUser).insertOne({ _id: "abc", email: "a@x", tenant: "t1" });
    sent();
    expect(await t(fx.RtUser).deleteOne("abc", { scope: { tenant: "t2" } })).toEqual({
      deletedCount: 1,
    });
    expect(sent()).toEqual(["delete", "find", "delete", "commitTransaction"]);
    expect(await ids(fx.RtUser)).toEqual(["abc"]);
  });

  it("a collection the core cascades into keeps the pinned transaction", async () => {
    // WHY: the core cascade must run for the document the delete targets;
    // contrast: the same kind of id on a collection nothing references.
    expect(await t(fx.RtOrg).deleteOne("o1")).toEqual({ deletedCount: 1 });
    expect(sent()).toContain("commitTransaction");
    expect(await ids(fx.RtOrg)).toEqual(["o2"]);
    expect(await ids(fx.RtMember)).toEqual([2]);
    sent();
    await t(fx.RtUser).deleteOne("abc");
    expect(sent()).toEqual(["delete"]);
  });
});

describe("[mongo] insertOne with onConflict: ignore", () => {
  it("one document is one insert — no transaction, inserted or skipped", async () => {
    // WHY: a one-document insert is atomic on its own: no key pre-check and no
    // commit around it (find + insert + commitTransaction before).
    const users = t(fx.RtUser);
    const doc = { _id: "n1", email: "n@x", tenant: "t1" };
    expect(await users.insertOne(doc, { onConflict: "ignore" })).toEqual({
      insertedId: "n1",
      conflict: false,
    });
    expect(sent()).toEqual(["insert"]);
    expect(await users.insertOne({ ...doc, _id: "n2" }, { onConflict: "ignore" })).toEqual({
      conflict: true,
    });
    expect(sent()).toEqual(["insert"]);
    expect(await ids(fx.RtUser)).toEqual(["abc", "n1", "zz"]);
  });

  it("a one-document collision on a case-insensitive unique value is skipped", async () => {
    // WHY: outside a transaction a duplicate key marks the document skipped;
    // the in-transaction path took for every call threw CONFLICT here (its
    // plain-equality key lookup misses a collation-equal value).
    const handles = t(fx.RtHandle);
    await handles.insertOne({ _id: "h1", handle: "ann" });
    expect(await handles.insertOne({ _id: "h2", handle: "ANN" }, { onConflict: "ignore" })).toEqual(
      { conflict: true },
    );
    expect(await ids(fx.RtHandle)).toEqual(["h1"]);
  });
});

describe("[mongo] bulkUpdate sends its row patches as one ordered bulkWrite", () => {
  const counters = () => t(fx.RtCounter);
  const rows = async () =>
    ((await counters().findMany({ filter: {}, controls: { $sort: { _id: 1 } } })) as any[]).map(
      (r) => [r._id, r.code, r.n, r.version],
    );

  beforeEach(async () => {
    await counters().insertMany([
      { _id: "c1", code: "k1", n: 1 },
      { _id: "c2", code: "k2", n: 2 },
      { _id: "c3", code: "k3", n: 3 },
    ]);
    sent();
  });

  it("several rows: one update command, the totals of patching row by row", async () => {
    // WHY: one round trip for the rows instead of one per row
    expect(
      await counters().bulkUpdate([
        { _id: "c1", n: 10 },
        { _id: "c2", n: { $inc: 5 } },
        { _id: "missing", n: 0 },
        { _id: "c3", code: "k9" },
      ]),
    ).toEqual({ matchedCount: 3, modifiedCount: 3 });
    expect(sent()).toEqual(["update", "commitTransaction"]);
    expect(await rows()).toEqual([
      ["c1", "k1", 10, 1],
      ["c2", "k2", 7, 1],
      ["c3", "k9", 3, 1],
    ]);
  });

  it("$cas per row: a stale version leaves its row unmatched, the others apply", async () => {
    expect(
      await counters().bulkUpdate([
        { _id: "c1", n: 11, $cas: { version: 0 } },
        { _id: "c2", n: 12, $cas: { version: 7 } },
        { _id: "c3", n: 13, $cas: { version: 0 } },
      ]),
    ).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect(sent()).toEqual(["update", "commitTransaction"]);
    expect(await rows()).toEqual([
      ["c1", "k1", 11, 1],
      ["c2", "k2", 2, 0],
      ["c3", "k3", 13, 1],
    ]);
  });

  it("two patches of one row apply in input order", async () => {
    // WHY: the second sees the first's value and version: (1 + 1) × 10, not 1 × 10 + 1
    expect(
      await counters().bulkUpdate([
        { _id: "c1", n: { $inc: 1 }, $cas: { version: 0 } },
        { _id: "c1", n: { $mul: 10 }, $cas: { version: 1 } },
      ]),
    ).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect(sent()).toEqual(["update", "commitTransaction"]);
    expect((await rows())[0]).toEqual(["c1", "k1", 20, 2]);
  });

  it("a row with nothing to write is looked up after the patches before it", async () => {
    // `{ code: "k7" }` names a row by the unique value the patch before it sets
    expect(
      await counters().bulkUpdate([
        { _id: "c1", code: "k7" },
        { code: "k7" },
        { _id: "missing" },
        { _id: "c2", n: 5 },
      ]),
    ).toEqual({ matchedCount: 3, modifiedCount: 2 });
    expect(sent()).toEqual(["update", "aggregate", "aggregate", "update", "commitTransaction"]);
  });

  it("a unique-index violation is CONFLICT and no row of the call stays written", async () => {
    await expect(
      counters().bulkUpdate([
        { _id: "c1", n: 100 },
        { _id: "c2", code: "k3" },
        { _id: "c3", n: 300 },
      ]),
    ).rejects.toMatchObject({ code: "CONFLICT", errors: [{ path: "code" }] });
    expect(await rows()).toEqual([
      ["c1", "k1", 1, 0],
      ["c2", "k2", 2, 0],
      ["c3", "k3", 3, 0],
    ]);
  });

  it("with a check or nested relation data: row by row", async () => {
    let written: unknown;
    expect(
      await counters().bulkUpdate(
        [
          { _id: "c1", n: 10 },
          { _id: "missing", n: 0 },
          { _id: "c3", n: 30 },
        ],
        {
          check: (ctx: { filters: unknown }) => {
            written = ctx.filters;
          },
        },
      ),
    ).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect(sent().filter((c) => c === "update")).toHaveLength(3);
    expect(written).toEqual([{ _id: "c1" }, { _id: "c3" }]);

    await t(fx.RtMember).bulkUpdate([
      { _id: 1, role: "lead", org: { code: "acme2" } },
      { _id: 2, role: "dev" },
    ]);
    // the two members, then the org the first one references
    expect(sent().filter((c) => c === "update")).toHaveLength(3);
    expect((await t(fx.RtOrg).findById("o1")).code).toBe("acme2");
  });

  it("a single row: one update, no transaction", async () => {
    expect(await counters().bulkUpdate([{ _id: "c1", n: 5 }])).toEqual({
      matchedCount: 1,
      modifiedCount: 1,
    });
    expect(sent()).toEqual(["update"]);
  });
});

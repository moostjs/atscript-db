import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Collection, Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The partial unique index of an optional field (mongodb-memory-server): the
// server uses it for equality and `$in`, rows without a value coexist, equal
// values do not.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let raw: Collection<any>;
let fx: Record<string, any>;
let n = 0;

const REF = "65f000000000000000000001";

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/present-only-unique.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  db = client.db(`present_only_${n++}`);
  space = new DbSpace(() => new MongoAdapter(db, client));
  raw = db.collection("pu_people");
  expect((await new SchemaSync(space).run([fx.PuPerson])).status).toBe("synced");
});

const people = () => space.getTable(fx.PuPerson) as any;
const NAME = "atscript__unique__pu_code";
const indexOf = async (name: string) => (await raw.indexes()).find((i) => i.name === name);

describe("MongoDB — the unique index of an optional field", () => {
  const KINDS: Array<[string, unknown, unknown]> = [
    ["email", "a@x.io", "b@x.io"],
    ["code", "", "x"],
    ["num", -5, 0],
    ["price", "1.50", "-2"],
    ["big", "9007199254740993", "1"],
    ["flag", false, true],
    ["ref", REF, "000000000000000000000000"],
  ];

  it.each(KINDS)("%s: serves equality and $in", async (field, value, other) => {
    await people().insertMany([{ id: 1, [field]: value }, { id: 2, [field]: other }, { id: 3 }]);
    const commands: any[] = [];
    const find = vi.spyOn(Object.getPrototypeOf(raw), "find");
    try {
      for (const filter of [{ [field]: value }, { [field]: { $in: [value, other] } }]) {
        find.mockClear();
        expect((await people().findMany({ filter, controls: {} })).length).toBeGreaterThan(0);
        commands.push(find.mock.calls[0]);
      }
    } finally {
      find.mockRestore();
    }
    for (const [filter, options] of commands) {
      const { queryPlanner } = await raw.find(filter, options).explain();
      const plan = JSON.stringify(queryPlanner.winningPlan);
      expect(plan).toContain(`"indexName":"atscript__unique__pu_${field}"`);
      expect(plan).not.toContain("COLLSCAN");
    }
  });

  it.each(KINDS)("%s: refuses an equal value, not a missing or null one", async (field, value) => {
    await people().insertMany([{ id: 1, [field]: value }, { id: 2 }, { id: 3 }]);
    await raw.insertMany([
      { id: 4, [field]: null },
      { id: 5, [field]: null },
    ]);
    await expect(people().insertOne({ id: 6, [field]: value })).rejects.toMatchObject({
      code: "CONFLICT",
      errors: [{ path: field }],
    });
  });

  it("a nested mongo.objectId, stored as its hex text, is unique too", async () => {
    await people().insertMany([{ id: 1, profile: { ref: REF } }, { id: 2 }]);
    expect((await raw.findOne({ id: 1 }))!.profile.ref).toBe(REF);
    await expect(people().insertOne({ id: 3, profile: { ref: REF } })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("a second forced sync has nothing to do", async () => {
    const again = await new SchemaSync(space).run([fx.PuPerson], { force: true });
    expect(again.entries.flatMap((e) => e.indexChanges ?? [])).toEqual([]);
  });
});

describe("MongoDB — rebuilding a unique index", () => {
  /** The index as another format built it, so the next sync rebuilds it. */
  const oldForm = async () => {
    await raw.dropIndex(NAME);
    await raw.createIndex(
      { code: 1 },
      { name: NAME, unique: true, partialFilterExpression: { code: { $type: "string" } } },
    );
    await db
      .collection("__atscript_control")
      .updateOne({ _id: "schema_version" } as never, { $set: { value: "older" } });
  };

  it("an ordinary sync replaces the index of an older format", async () => {
    await oldForm();
    const result = await new SchemaSync(space).run([fx.PuPerson]);
    expect(result.status).toBe("synced");
    expect(result.entries[0]!.indexChanges).toEqual([{ name: NAME, action: "rebuild" }]);
    expect((await indexOf(NAME))!.partialFilterExpression).toEqual({ code: { $gte: "" } });
    expect((await new SchemaSync(space).run([fx.PuPerson])).status).toBe("up-to-date");
  });

  it("a duplicate written while it is replaced fails the run; the next one after its removal builds it", async () => {
    await oldForm();
    await raw.insertOne({ id: 1, code: "x" });
    const proto = Object.getPrototypeOf(raw);
    const dropIndex = proto.dropIndex;
    const spy = vi.spyOn(proto, "dropIndex").mockImplementation(async function (
      this: Collection,
      name: any,
    ) {
      const result = await dropIndex.call(this, name);
      await raw.insertOne({ id: 2, code: "x" });
      return result;
    });
    try {
      const failed = await new SchemaSync(space).run([fx.PuPerson]);
      expect(failed.status).toBe("failed");
      expect(failed.entries[0]!.errors.join()).toMatch(/E11000/);
    } finally {
      spy.mockRestore();
    }
    expect(await indexOf(NAME)).toBeUndefined();
    // Nothing was recorded: the next ordinary run tries again
    expect((await new SchemaSync(space).run([fx.PuPerson])).status).toBe("failed");
    await raw.deleteOne({ id: 2 });
    expect((await new SchemaSync(space).run([fx.PuPerson])).status).toBe("synced");
    expect((await indexOf(NAME))!.unique).toBe(true);
  });
});

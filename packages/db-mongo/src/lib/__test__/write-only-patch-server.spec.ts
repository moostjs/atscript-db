import { DbSpace } from "@atscript/db";
import type { Collection, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The native patch and `@db.writeOnly` (mongodb-memory-server): a client never
// reads such a field back, so a patch that replaces the object — or the
// keyed-array item — around one and leaves it out keeps the stored value. An
// explicit null clears it. The rule of the other adapters: `@atscript/db`'s
// `write-only-patch.spec`.

let server: any;
let client: MongoClient;
let raw: Collection<any>;
let space: DbSpace;
let fx: Record<string, any>;

const ITEMS = [
  { id: "k", label: "l", secret: "s", cfg: { url: "u", note: "n", token: "t" } },
  { id: "z", label: "z", secret: "zz" },
];
const ROW = {
  id: 1,
  smtp: { host: "a", port: 25, password: "p", auth: { user: "u", note: "n", pass: "x" } },
  vault: { a: "1", b: "2" },
  keys: ITEMS,
  merged: ITEMS,
};

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/write-only-patch.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("write_only_patch");
  raw = db.collection("wp_mailers");
  space = new DbSpace(() => new MongoAdapter(db, client));
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  await raw.deleteMany({});
  await space.getTable(fx.WpMailer).insertOne(structuredClone(ROW) as never);
});

const WAYS: Array<[string, (patch: object) => Promise<unknown>]> = [
  ["updateOne", (p) => space.getTable(fx.WpMailer).updateOne({ id: 1, ...p } as never)],
  ["bulkUpdate", (p) => space.getTable(fx.WpMailer).bulkUpdate([{ id: 1, ...p }] as never)],
  ["updateMany", (p) => space.getTable(fx.WpMailer).updateMany({ id: 1 } as never, p as never)],
];

describe.each(WAYS)("MongoDB %s — a replaced object", (_, patch) => {
  const smtpAfter = async (smtp: unknown) => {
    await patch({ smtp });
    return (await raw.findOne({ id: 1 })).mail_server;
  };

  it("keeps an omitted write-only field and clears the other omitted ones", async () => {
    expect(await smtpAfter({ host: "b", auth: { user: "v" } })).toEqual({
      host: "b",
      port: null,
      password: "p",
      auth: { user: "v", note: null, pass: "x" },
    });
  });

  it("keeps an omitted object holding one", async () => {
    expect(await smtpAfter({ host: "b" })).toEqual({
      host: "b",
      port: null,
      password: "p",
      auth: ROW.smtp.auth,
    });
  });

  it("writes a value; null clears the field, or the object with it", async () => {
    expect(await smtpAfter({ host: "b", password: "new", auth: null })).toMatchObject({
      password: "new",
      auth: null,
    });
    expect(await smtpAfter({ host: "b", password: null })).toMatchObject({ password: null });
    expect(await smtpAfter(null)).toBeNull();
  });

  it("keeps what is omitted from an object sealed as a whole", async () => {
    await patch({ vault: { a: "x" } });
    expect((await raw.findOne({ id: 1 })).vault).toEqual({ a: "x", b: "2" });
  });

  it("does not write an ignored field, neither a value nor a null", async () => {
    expect(await smtpAfter({ host: "b" })).not.toHaveProperty("cache");
    expect(await smtpAfter({ host: "b", cache: "c" })).not.toHaveProperty("cache");
  });
});

describe("MongoDB — an item of a keyed array", () => {
  const after = async (field: "keys" | "merged", ops: object) => {
    await space.getTable(fx.WpMailer).updateOne({ id: 1, [field]: ops } as never);
    return (await raw.findOne({ id: 1 }))[field];
  };
  const update = (item: object) => ({ $update: [{ id: "k", ...item }] });

  it("$update keeps the write-only fields the item leaves out", async () => {
    expect(await after("keys", update({ cfg: { url: "u2" } }))).toEqual([
      { id: "k", secret: "s", cfg: { url: "u2", token: "t" } },
      ITEMS[1],
    ]);
    // an omitted object holding one stays as it is
    expect((await after("keys", update({ label: "x" })))[0]).toEqual({
      id: "k",
      label: "x",
      secret: "s",
      cfg: { url: "u2", token: "t" },
    });
  });

  it("$upsert does the same, and appends a new item as sent", async () => {
    const added = { id: "n", secret: "ns" };
    expect(
      await after("keys", {
        $upsert: [{ id: "k", secret: "s2", cfg: { url: "u2", token: "t2" } }, added],
      }),
    ).toEqual([{ id: "k", secret: "s2", cfg: { url: "u2", token: "t2" } }, ITEMS[1], added]);
    expect(await after("merged", { $upsert: [{ id: "z", label: "y" }] })).toEqual([
      ITEMS[0],
      { id: "z", label: "y", secret: "zz" },
    ]);
  });

  it("writes a value and an explicit null", async () => {
    expect((await after("keys", update({ secret: "new", cfg: null })))[0]).toEqual({
      id: "k",
      secret: "new",
      cfg: null,
    });
    // nothing is taken from a stored null
    expect((await after("keys", update({ cfg: { url: "u", token: "t3" } })))[0].cfg).toEqual({
      url: "u",
      token: "t3",
    });
  });

  it("the merge strategy keeps a write-only field inside a nested object too", async () => {
    expect((await after("merged", update({ cfg: { url: "u2" } })))[0]).toEqual({
      ...ITEMS[0],
      cfg: { url: "u2", token: "t" },
    });
  });
});

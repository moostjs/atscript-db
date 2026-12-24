import { DbSpace, NoopLogger } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Schema sync of a time series on a real server: what is changed in place,
// what needs `@db.sync.method`, and that no refusal or recreate loses a row.

const T0 = Date.UTC(2026, 0, 1);
const N = 50;
const rows = Array.from({ length: N }, (_, i) => ({
  at: T0 + i * 60_000,
  sensorId: i % 3,
  channel: i % 2 ? "b" : "a",
  value: i,
}));

let server: any;
let client: MongoClient;
let db: Db;
let fx: Record<string, any>;
let n = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/timeseries-sync.as");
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
beforeEach(() => {
  db = client.db(`ts_sync_${++n}`);
});

const newSpace = () => new DbSpace(() => new MongoAdapter(db, client));
const table = (model: string) => newSpace().getTable(fx[model]) as any;

/** The table's entry of a plan and of the run after it: both must say the same. */
async function sync(model: string, opts: object = {}) {
  const space = newSpace();
  const own = (entries: any[]) => entries.find((e) => e.name.startsWith("ts_sync"));
  const planned = own((await new SchemaSync(space).plan([fx[model]], opts)).entries);
  const entry = own((await new SchemaSync(space).run([fx[model]], opts)).entries);
  expect(entry?.errors ?? []).toEqual(planned?.errors ?? []);
  return entry;
}
const stored = async (name = "ts_sync") => (await db.listCollections({ name }).toArray())[0] as any;
const all = (model: string) =>
  table(model).findMany({ filter: {}, controls: { $sort: { at: 1 } } }) as Promise<any[]>;
async function seeded(model: string) {
  await sync(model);
  await table(model).insertMany(rows.map((r, id) => (model === "TsPlain" ? { ...r, id } : r)));
}

describe("without a copy", () => {
  it("creates the series, and finds nothing to do the second time", async () => {
    expect((await sync("TsBase")).status).toBe("create");
    expect((await stored()).type).toBe("timeseries");
    const again = await sync("TsBase", { force: true });
    expect(again.status).toBe("in-sync");
    expect(again.indexChanges ?? []).toEqual([]);
    // the index MongoDB makes itself is still there
    const names = (await db.collection("ts_sync").listIndexes().toArray()).map((i) => i.name);
    expect(names).toContain("sensorId_1_at_1");
  });

  it("changes the expiry and a coarser granularity in place", async () => {
    await seeded("TsBase");
    await sync("TsExpires");
    expect(Number((await stored()).options.expireAfterSeconds)).toBe(18_000 * 86_400);
    await sync("TsCoarser");
    const { options } = await stored();
    expect(options.expireAfterSeconds).toBeUndefined();
    expect(options.timeseries.granularity).toBe("hours");
    expect(await all("TsCoarser")).toHaveLength(N);
  });

  it("warns of the rows a shorter expiry deletes; safe mode leaves it out", async () => {
    await seeded("TsBase");
    const expiry = async () => {
      const seconds = (await stored()).options.expireAfterSeconds;
      return seconds === undefined ? undefined : Number(seconds) / 86_400;
    };
    const lost = (days: number) => `rows older than ${days} days`;
    for (const [model, days, before] of [
      ["TsExpires", 18_000, undefined],
      ["TsExpiresSooner", 17_000, 18_000],
    ] as const) {
      const safe = await sync(model, { safe: true });
      expect([safe.skipped, safe.pending, await expiry()]).toEqual([
        ["table-options"],
        true,
        before,
      ]);
      expect(safe.print("result").join("\n")).toContain(lost(days));

      const warned: string[] = [];
      const warn = (text: string) => warned.push(text);
      const schema = new SchemaSync(newSpace(), { ...NoopLogger, warn } as any);
      const planned = (await schema.plan([fx[model]])).entries.find((e) => e.name === "ts_sync")!;
      expect([planned.destructive, planned.recreated]).toEqual([true, false]);
      expect(warned.join("\n")).toContain(lost(days));
      const id = (await db.collection("ts_sync").findOne())!._id;
      const { entries } = await schema.run([fx[model]]);
      expect(entries.find((e) => e.name === "ts_sync")!.recreated).toBe(false);
      expect(warned.filter((text) => text.includes(lost(days)))).toHaveLength(2);
      expect(await expiry()).toBe(days);
      expect((await db.collection("ts_sync").findOne())!._id).toEqual(id);
    }
    // Longer, and none: no row is lost, so safe mode makes the change
    for (const [model, days] of [
      ["TsExpires", 18_000],
      ["TsBase", undefined],
    ] as const) {
      const entry = await sync(model, { safe: true });
      expect([entry.skipped, entry.destructive, await expiry()]).toEqual([[], false, days]);
      expect((await new SchemaSync(newSpace()).run([fx[model]])).status).toBe("up-to-date");
    }
  });

  it("makes a coarser granularity in safe mode too", async () => {
    await seeded("TsBase");
    expect((await sync("TsCoarser", { safe: true })).skipped).toEqual([]);
    expect((await stored()).options.timeseries.granularity).toBe("hours");
  });

  it("takes a new optional field", async () => {
    await seeded("TsBase");
    expect((await sync("TsAdded")).errors ?? []).toEqual([]);
    expect(await all("TsAdded")).toHaveLength(N);
  });
});

describe("a change that needs a new collection", () => {
  it.each([
    ["TsBase", "TsFiner", /timeseries.granularity minutes → seconds/],
    ["TsBase", "TsOtherKey", /timeseries.key sensorId → channel/],
    ["TsPlain", "TsBase", /^"ts_sync" is an ordinary collection, the model declares a time series/],
    ["TsBase", "TsColumns", /"value" renamed to "amount".*"channel" removed.*"rank" added/],
  ])("%s → %s is refused without @db.sync.method", async (from, to, message) => {
    await seeded(from);
    const before = await stored();
    const entry = await sync(to);
    expect(entry.status).toBe("error");
    expect(entry.errors[0]).toMatch(message);
    expect(entry.errors[0]).toContain('@db.sync.method "recreate"');
    expect(await stored()).toEqual(before);
    expect(await db.collection("ts_sync").countDocuments()).toBe(N);
  });

  it.each([
    ["TsBase", "TsFinerCopied", "sensorId", "seconds"],
    ["TsBase", "TsOtherKeyCopied", "channel", "minutes"],
    ["TsPlain", "TsFromPlain", "sensorId", "minutes"],
  ])("%s → %s copies the rows", async (from, to, metaField, granularity) => {
    await seeded(from);
    const entry = await sync(to);
    expect(entry.errors ?? []).toEqual([]);
    const { type, options } = await stored();
    expect(type).toBe("timeseries");
    expect(options.timeseries).toMatchObject({ metaField, granularity });
    expect(options.expireAfterSeconds !== undefined).toBe(to === "TsFinerCopied");
    expect(await all(to)).toMatchObject(rows);
    expect(await stored("ts_sync__recreate")).toBeUndefined();
    expect((await sync(to, { force: true })).status).toBe("in-sync");
  });

  it.each([
    ["TsBase", "TsNewKey", "key", "deviceId", "sensorId"],
    ["TsBase", "TsNewKeyCopied", "key", "deviceId", "sensorId"],
    ["TsBase", "TsNewKeyDropped", "key", "deviceId", "sensorId"],
    ["TsBase", "TsNewObjectKeyCopied", "key", "source", "sensorId"],
    ["TsBase", "TsNewTimeCopied", "time", "time", "at"],
    ["TsPlain", "TsNewKeyCopied", "key", "deviceId", "<old name>"],
  ])("%s → %s: a %s that no row has is refused", async (from, to, what, field, old) => {
    await seeded(from);
    const before = await stored();
    const entry = await sync(to);
    expect(entry.errors).toEqual([
      expect.stringContaining(
        `The ${what} "${field}" of time series "ts_sync" is missing or null in stored`,
      ),
    ]);
    expect(entry.errors[0]).toContain(`@db.column.renamed "${old}"`);
    expect(await stored()).toEqual(before);
    expect(await db.collection("ts_sync").countDocuments()).toBe(N);
  });

  it("a new key that the collection has already, brought there by hand, is none", async () => {
    await seeded("TsBase");
    await db.collection("ts_sync").drop();
    const timeseries = { timeField: "at", metaField: "deviceId", granularity: "minutes" };
    await db.createCollection("ts_sync", { timeseries });
    expect((await sync("TsNewKey")).errors).toEqual([
      expect.stringMatching(/needs a new collection \("sensorId" removed\)/),
    ]);
  });

  it("without a snapshot, the rows tell whether the key is a new field", async () => {
    // Made by the first write, not by schema sync
    await table("TsBase").insertMany(rows);
    for (const model of ["TsNewKeyCopied", "TsAllRenamed"]) {
      const { errors } = await sync(model);
      expect(errors).toEqual([
        expect.stringContaining("is missing or null in stored rows — run schema"),
      ]);
    }
    expect((await stored()).options.timeseries.metaField).toBe("sensorId");
    // As the message says
    await sync("TsBase");
    expect((await sync("TsAllRenamed")).errors ?? []).toEqual([]);
    const devices = await table("TsAllRenamed").findMany({ filter: {}, controls: {} });
    expect(devices.map((r: any) => typeof r.device)).toEqual(rows.map(() => "number"));

    await db.dropDatabase();
    await table("TsBase").insertMany(rows);
    expect((await sync("TsOtherKeyCopied")).errors ?? []).toEqual([]);
    expect(await all("TsOtherKeyCopied")).toMatchObject(rows);
  });

  it("without a snapshot, a series that fits is taken as it is, rows without the key too", async () => {
    await table("TsBase").insertMany(rows);
    await db.collection("ts_sync").insertOne({ at: new Date(T0), channel: "x", value: 1 });
    expect((await sync("TsBase")).errors ?? []).toEqual([]);
  });

  it("a key that an earlier sync added is refused: the rows of before do not have it", async () => {
    await seeded("TsBase");
    expect((await sync("TsDeviceAdded")).errors ?? []).toEqual([]);
    await table("TsDeviceAdded").insertOne({ ...rows[0], deviceId: 1 });
    expect((await sync("TsNewKeyCopied")).errors).toEqual([
      expect.stringMatching(
        /key "deviceId" .* missing or null in stored rows — @db.column.renamed fills a field only in the sync/,
      ),
    ]);
    expect(await db.collection("ts_sync").countDocuments({ sensorId: { $exists: true } })).toBe(
      N + 1,
    );
    // (with the field in every row it is a key like any other)
    await db.collection("ts_sync").deleteMany({ sensorId: { $exists: true } });
    await table("TsDeviceAdded").insertMany(rows.map((r) => ({ ...r, deviceId: 1 })));
    expect((await sync("TsNewKeyCopied")).errors ?? []).toEqual([]);
    expect((await stored()).options.timeseries.metaField).toBe("deviceId");
  });

  it("a required field of an object key that rows do not have is refused", async () => {
    const source = { site: "a", device: 1 };
    const held = () => db.collection("ts_sync").countDocuments({ "source.site": "a" });
    await sync("TsObjectKey");
    await table("TsObjectKey").insertMany(rows.map((r) => ({ at: r.at, source, value: r.value })));
    const refused = [expect.stringMatching(/key "source.place" .* missing or null in stored rows/)];
    expect((await sync("TsObjectKeyPart")).errors).toEqual(refused);
    // … also when it was optional first
    expect((await sync("TsObjectKeyBoth")).errors ?? []).toEqual([]);
    expect((await sync("TsObjectKeyPart")).errors).toEqual(refused);
    expect(await held()).toBe(N);
    // The object itself can be renamed
    await sync("TsObjectKey");
    expect((await sync("TsObjectKeyRenamed")).errors ?? []).toEqual([]);
    expect(await db.collection("ts_sync").countDocuments({ "origin.site": "a" })).toBe(N);
  });

  it("a key that some row stores as null is refused, unless that part of it can be null", async () => {
    const nullIn = (key: string) => [
      expect.stringMatching(
        `key "${key}" .* missing or null in stored rows .*the rows that lack it`,
      ),
    ];
    const raw = db.collection("ts_sync");
    await seeded("TsBase");
    expect((await sync("TsDeviceAdded")).errors ?? []).toEqual([]);
    await raw.deleteMany({});
    await raw.insertOne({ at: new Date(T0), sensorId: null, deviceId: null, device: 5 });
    expect((await sync("TsNewKeyCopied")).errors).toEqual(nullIn("deviceId"));
    // (a renamed field brings its null along)
    expect((await sync("TsAllRenamed")).errors).toEqual(nullIn("device"));

    await db.dropDatabase();
    await sync("TsObjectKeyBoth");
    await raw.insertOne({ at: new Date(T0), source: { site: "a", place: null, device: 1 } });
    expect((await sync("TsObjectKeyPart")).errors).toEqual(nullIn("source.place"));
    expect((await sync("TsObjectKeyNull")).errors ?? []).toEqual([]);
    expect(await raw.countDocuments()).toBe(1);
  });

  it("takes no option along that safe mode leaves out", async () => {
    await seeded("TsBase");
    const entry = await sync("TsColumnsExpire", { safe: true });
    expect(entry.errors).toEqual([expect.stringContaining("Safe mode leaves out timeseries.exp")]);
    expect((await stored()).options.expireAfterSeconds).toBeUndefined();
    expect((await sync("TsColumnsExpire")).errors ?? []).toEqual([]);
    expect((await stored()).options.expireAfterSeconds).toBeDefined();
  });

  it("renames, removes and fills columns in the copy", async () => {
    await seeded("TsBase");
    expect((await sync("TsColumnsCopied")).errors ?? []).toEqual([]);
    expect((await stored()).type).toBe("timeseries");
    const out = await all("TsColumnsCopied");
    expect(out).toMatchObject(rows.map(({ at, value }) => ({ at, amount: value, rank: 7 })));
    const raw = await db.collection("ts_sync").findOne();
    expect(Object.keys(raw!).toSorted()).toEqual(["_id", "amount", "at", "rank", "sensorId"]);
  });

  it("starts empty with @db.sync.method 'drop'", async () => {
    await seeded("TsBase");
    await sync("TsDropped");
    expect((await stored()).options.timeseries.metaField).toBe("channel");
    expect(await all("TsDropped")).toEqual([]);
  });

  it("keeps the rows when one of them has no time", async () => {
    await seeded("TsPlain");
    await db.collection("ts_sync").insertOne({ id: 999, sensorId: 1 });
    const entry = (await new SchemaSync(newSpace()).run([fx.TsFromPlain])).entries.find(
      (e) => e.name === "ts_sync",
    )!;
    expect(entry.status).toBe("error");
    expect((await stored()).type).toBe("collection");
    expect(await db.collection("ts_sync").countDocuments()).toBe(N + 1);
  });
});

describe("a rename", () => {
  it("keeps what new code wrote under the new name before the sync", async () => {
    await seeded("TsBase");
    await table("TsRenamedIndexed").insertOne({
      at: T0 - 60_000,
      sensorId: 1,
      channel: "new",
      amount: 777,
    });
    expect((await sync("TsRenamedIndexed")).errors ?? []).toEqual([]);
    const out = await all("TsRenamedIndexed");
    expect(out.map((r) => r.amount)).toEqual([777, ...rows.map((r) => r.value)]);
  });

  it("and a default leave a row alone that new code wrote with both", async () => {
    await seeded("TsBase");
    await table("TsColumnsCopied").insertOne({ at: T0 - 60_000, sensorId: 1, amount: 5, rank: 99 });
    expect((await sync("TsColumnsCopied")).errors ?? []).toEqual([]);
    const [first, second] = await all("TsColumnsCopied");
    expect(first).toMatchObject({ amount: 5, rank: 99 });
    expect(second).toMatchObject({ amount: 0, rank: 7 });
  });

  it("is not undone by the run after one that failed later", async () => {
    await seeded("TsBase");
    const failing = intercept(db, (step) => {
      if (step.startsWith("createIndex")) throw new Error("connection lost");
    });
    const run = (over: Db) =>
      new SchemaSync(new DbSpace(() => new MongoAdapter(over, client))).run([fx.TsRenamedIndexed]);
    const first = (await run(failing)).entries.find((e) => e.name === "ts_sync")!;
    expect(first.errors![0]).toContain("connection lost");
    await run(db);
    expect((await all("TsRenamedIndexed")).map((r) => r.amount)).toEqual(rows.map((r) => r.value));
  });
});

/**
 * `db` with every changing step of a sync passed to `before` (and `after`)
 * by name; a throw there stops the step.
 */
function intercept(target: Db, before: (step: string) => void, after = (_step: string) => {}): Db {
  const wrap = (object: any, methods: Record<string, (...args: any[]) => string | undefined>) =>
    new Proxy(object, {
      get(o, prop) {
        const value = Reflect.get(o, prop, o);
        if (typeof value !== "function") return value;
        return (...args: any[]) => {
          const step = methods[prop as string]?.(...args);
          if (step === undefined) return value.apply(o, args);
          const run = async (act: () => Promise<unknown>) => {
            before(step);
            const result = await act();
            after(step);
            return result;
          };
          return prop === "aggregate"
            ? { toArray: () => run(() => value.apply(o, args).toArray()) }
            : run(() => value.apply(o, args));
        };
      },
    });
  return new Proxy(target, {
    get(o, prop) {
      if (prop === "collection") {
        return (name: string, options?: object) => {
          const collection = o.collection(name, options);
          if (!name.startsWith("ts_sync")) return collection;
          return wrap(collection, {
            aggregate: (stages: any[]) => {
              const out = stages.at(-1)?.$out;
              return out && `$out ${name} → ${out.coll}`;
            },
            drop: () => `drop ${name}`,
            updateMany: () => `updateMany ${name}`,
            createIndex: () => `createIndex ${name}`,
            dropIndex: () => `dropIndex ${name}`,
          });
        };
      }
      const value = Reflect.get(o, prop, o);
      if (typeof value !== "function") return value;
      if (prop !== "command") return value.bind(o);
      return async (command: object) => {
        const step = Object.keys(command)[0]!;
        before(step);
        const result = await o.command(command);
        after(step);
        return result;
      };
    },
  }) as Db;
}

describe("a sync stopped at any step", () => {
  const plain = (r: any) => [r.at ?? r.time, r.sensorId ?? r.device, r.value ?? r.amount];
  const byTime = (a: any[], b: any[]) => a[0] - b[0];

  it.each([
    ["TsPlain", "TsFromPlain"],
    ["TsBase", "TsOtherKeyCopied"],
    ["TsBase", "TsFinerCopied"],
    ["TsBase", "TsAllRenamed"],
    ["TsBase", "TsColumnsCopied"],
    ["TsPlain", "TsRetyped"],
  ])(
    "%s → %s: the next runs lose no row",
    async (from, to) => {
      const copy = "ts_sync__recreate";
      const run = async (over: Db) =>
        (
          await new SchemaSync(new DbSpace(() => new MongoAdapter(over, client))).run([fx[to]])
        ).entries.find((e) => e.name === "ts_sync")!;
      let total = 1;
      for (let at = 1; at <= total; at++) {
        for (const when of ["before", "after"]) {
          db = client.db(`ts_sync_${++n}`);
          await seeded(from);
          const steps: string[] = [];
          const stop = (now: string) => (step: string) => {
            if (now === "before") steps.push(step);
            if (steps.length > at || (steps.length === at && now === when))
              throw new Error("stopped");
          };
          await run(intercept(db, stop("before"), stop("after")));
          const where = `${when} step ${at}, ${steps[at - 1]}`;
          let entry = await run(db);
          if (entry?.errors?.length) {
            // Only a leftover copy asks for help, and only for its own removal
            expect(entry.errors, where).toEqual([
              expect.stringContaining(`has every row of it — drop "${copy}"`),
            ]);
            await db.collection(copy).drop();
            entry = await run(db);
          }
          expect(entry?.errors ?? [], where).toEqual([]);
          const { type, options } = await stored();
          expect(type, where).toBe("timeseries");
          expect(options.expireAfterSeconds !== undefined, where).toBe(to === "TsFinerCopied");
          expect(await stored(copy), where).toBeUndefined();
          const found: any[] = await table(to).findMany({ filter: {}, controls: {} });
          const got = found.map(plain).toSorted(byTime);
          expect(got, where).toEqual(rows.map(plain));
          const raw = await db.collection("ts_sync").findOne();
          expect("channel" in raw!, where).toBe(to !== "TsColumnsCopied");
          // Steps of a run that is not stopped: known once `at` is past the end
          if (steps.length >= at) total = Math.max(total, at + 1);
          await db.dropDatabase();
        }
      }
      expect(total).toBeGreaterThan(4);
    },
    180_000,
  );
});

describe("a recreate that stopped halfway", () => {
  const series = { timeField: "at", metaField: "sensorId", granularity: "minutes" };

  it("is finished by the next run; no write creates the collection meanwhile", async () => {
    await seeded("TsBase");
    await db
      .collection("ts_sync")
      .aggregate([{ $out: { db: db.databaseName, coll: "ts_sync__recreate", timeseries: series } }])
      .toArray();
    await db.collection("ts_sync").drop();
    await expect(table("TsBase").insertOne(rows[0])).rejects.toThrow(/being recreated/);
    expect(await stored()).toBeUndefined();
    await sync("TsBase", { force: true });
    expect(await all("TsBase")).toMatchObject(rows);
    expect(await stored("ts_sync__recreate")).toBeUndefined();
  });

  /** The state after a recreate stopped between dropping the table and filling it again. */
  async function stopped(model: string, stages: object[] = [], timeseries: object = series) {
    await seeded(model);
    const $out = { db: db.databaseName, coll: "ts_sync__recreate", timeseries };
    await db
      .collection("ts_sync")
      .aggregate([...stages, { $out }])
      .toArray();
    await db.collection("ts_sync").drop();
  }

  it("the plan and the run tell that it is finished, also when nothing else changed", async () => {
    await stopped("TsBase");
    const opts = { safe: true };
    const plan = await new SchemaSync(newSpace()).plan([fx.TsBase], opts);
    expect(plan.status).toBe("changes-needed");
    const run = await new SchemaSync(newSpace()).run([fx.TsBase], opts);
    for (const entry of [...plan.entries, ...run.entries].filter((e) => e.name === "ts_sync")) {
      expect([entry.status, entry.destructive, entry.skipped]).toEqual(["alter", false, []]);
      expect(entry.optionChanges).toMatchObject([
        { key: "collection", oldValue: expect.stringContaining("ts_sync__recreate") },
      ]);
    }
    expect(await all("TsBase")).toMatchObject(rows);
    expect((await new SchemaSync(newSpace()).run([fx.TsBase])).status).toBe("up-to-date");
  });

  it.each(["TsExpires", "TsFinerCopied"])(
    "takes the expiry of %s as a change that loses rows, which safe mode leaves out",
    async (model) => {
      await stopped("TsBase");
      const safe = await sync(model, { safe: true });
      expect([safe.errors, safe.skipped, safe.pending]).toEqual([[], ["table-options"], true]);
      expect(safe.print("result").join("\n")).toContain("rows older than 18000 days");
      expect((await stored()).options.expireAfterSeconds).toBeUndefined();
      expect(await all(model)).toMatchObject(rows);

      await db.dropDatabase();
      await stopped("TsBase");
      const warned: string[] = [];
      const warn = (text: string) => warned.push(text);
      const schema = new SchemaSync(newSpace(), { ...NoopLogger, warn } as any);
      await schema.plan([fx[model]]);
      expect(warned.join("\n")).toContain("rows older than 18000 days");
      expect((await schema.run([fx[model]])).status).toBe("synced");
      expect(warned.filter((text) => text.includes("rows older than 18000 days"))).toHaveLength(2);
      expect((await stored()).options.expireAfterSeconds).toBeDefined();
      expect(await all(model)).toMatchObject(rows);
    },
  );

  it("gets the expiry also when the same sync recreates the table for another reason", async () => {
    await stopped("TsBase");
    expect((await sync("TsExpiresRetyped")).recreated).toBe(true);
    expect((await stored()).options.expireAfterSeconds).toBeDefined();
    expect(await db.collection("ts_sync").countDocuments()).toBe(N);
  });

  it("finished by the old model in safe mode, gets its expiry back by the next run without it", async () => {
    await stopped("TsExpires");
    const run = async (safe: boolean) =>
      (await new SchemaSync(newSpace()).run([fx.TsExpires], { safe })).status;
    const expiry = async () => (await stored()).options.expireAfterSeconds;
    expect([await run(true), await expiry()]).toEqual(["synced", undefined]);
    // (the hash of this model is stored since before the recreate)
    expect([await run(true), await expiry()]).toEqual(["synced", undefined]);
    expect(await run(false)).toBe("synced");
    expect(await expiry()).toBeDefined();
    expect(await run(false)).toBe("up-to-date");
  });

  it("does not bring the old rows back into a series that is dropped", async () => {
    await stopped("TsBase");
    expect((await sync("TsRetypedDropped")).errors ?? []).toEqual([]);
    expect(await db.collection("ts_sync").countDocuments()).toBe(0);
    expect(await stored("ts_sync__recreate")).toBeUndefined();

    await db.dropDatabase();
    await stopped("TsBase");
    await newSpace().dropTableByName("ts_sync");
    expect(await stored("ts_sync__recreate")).toBeUndefined();
  });

  it("whose rows have another key already needs the model of the recreate", async () => {
    const rename = [{ $set: { device: "$sensorId" } }, { $unset: "sensorId" }];
    await stopped("TsBase", rename, { ...series, metaField: "device" });
    expect((await sync("TsBase", { force: true })).errors).toEqual([
      `The key "sensorId" of time series "ts_sync" is missing or null in the rows of "ts_sync__recreate", left of a recreate that did not finish — run schema sync with the model of that recreate`,
    ]);
    expect(await stored()).toBeUndefined();
    expect(await db.collection("ts_sync__recreate").countDocuments()).toBe(N);
  });

  /** Leaves a copy of the table's rows, as a recreate stopped after its first or second half does. */
  const leaveCopy = () =>
    db
      .collection("ts_sync")
      .aggregate([{ $out: { db: db.databaseName, coll: "ts_sync__recreate", timeseries: series } }])
      .toArray();

  it.each([
    ["TsOtherKeyCopied", "not yet recreated"],
    ["TsExpires", "recreated, or changed in place"],
  ])("reports a copy whose rows the table has (%s: %s)", async (to) => {
    await seeded("TsBase");
    await leaveCopy();
    const entry = await sync(to);
    expect(entry.errors).toEqual([
      `"ts_sync__recreate" is left of a recreate of "ts_sync" that did not finish: "ts_sync" has every row of it — drop "ts_sync__recreate" and run schema sync again`,
    ]);
    expect((await stored()).options.timeseries.metaField).toBe("sensorId");
    await db.collection("ts_sync__recreate").drop();
    expect((await sync(to)).errors ?? []).toEqual([]);
    expect(await all(to)).toMatchObject(rows);
  });

  const strayRow = { at: new Date(T0), sensorId: 9, channel: "x", value: 1 };

  it("asks for the rows to be brought together when both series hold some", async () => {
    await seeded("TsBase");
    await leaveCopy();
    await db.collection("ts_sync").drop();
    await db.createCollection("ts_sync", { timeseries: series });
    await db.collection("ts_sync").insertOne({ ...strayRow });
    const entry = await sync("TsOtherKeyCopied");
    expect(entry.errors).toHaveLength(1);
    expect(entry.errors[0]).toContain(`${N} of its ${N} rows are not in "ts_sync"`);
    expect(entry.errors[0]).toContain("by hand");
    expect(entry.errors[0]).not.toMatch(/drop "ts_sync"/);
    expect(await db.collection("ts_sync").countDocuments()).toBe(1);
    expect(await db.collection("ts_sync__recreate").countDocuments()).toBe(N);
  });

  it("asks for the same when an ordinary table was copied and changed since", async () => {
    await seeded("TsPlain");
    const toDate = { $set: { at: { $toDate: "$at" } } };
    const $out = { db: db.databaseName, coll: "ts_sync__recreate", timeseries: series };
    await db.collection("ts_sync").aggregate([toDate, { $out }]).toArray();
    await db.collection("ts_sync").deleteOne({ id: 1 });
    const { errors } = await sync("TsFromPlain");
    expect(errors[0]).toContain(`1 of its ${N} rows are not in "ts_sync"`);
    expect(errors[0]).not.toMatch(/drop "ts_sync"/);
  });

  it("asks to move the rows of an ordinary collection that a writer made meanwhile", async () => {
    await seeded("TsBase");
    await leaveCopy();
    await db.collection("ts_sync").drop();
    await db.collection("ts_sync").insertOne({ ...strayRow });
    // The stored hash matches: this is the model that was synced
    const { errors } = await sync("TsBase");
    expect(errors).toEqual([
      expect.stringMatching(
        /"ts_sync__recreate" .* holds the rows of the series; "ts_sync" is an ordinary collection .* move its rows elsewhere, drop "ts_sync" and run schema sync again/,
      ),
    ]);
    await db.collection("ts_sync").drop();
    expect((await sync("TsBase")).errors ?? []).toEqual([]);
    expect(await all("TsBase")).toMatchObject(rows);
    expect(await stored("ts_sync__recreate")).toBeUndefined();
  });

  it("is finished with the options of the copy, then those of a model changed since", async () => {
    await seeded("TsBase");
    await leaveCopy();
    await db.collection("ts_sync").drop();
    expect((await sync("TsOtherKeyCopied", { force: true })).errors ?? []).toEqual([]);
    expect((await stored()).options.timeseries.metaField).toBe("channel");
    expect(await all("TsOtherKeyCopied")).toMatchObject(rows);
  });
});

describe("a series lost since the last sync, its stored hash still matching", () => {
  const status = async () => (await new SchemaSync(newSpace()).run([fx.TsBase])).status;

  it("an ordinary collection in its place is noticed, with an advice that works", async () => {
    await seeded("TsBase");
    expect(await status()).toBe("up-to-date");
    await db.collection("ts_sync").drop();
    await db.collection("ts_sync").insertMany(rows.map((r) => ({ ...r, at: new Date(r.at) })));
    await expect(table("TsBase").insertOne(rows[0])).rejects.toThrow(/run schema sync/);
    const { errors } = await sync("TsBase");
    expect(errors).toEqual([expect.stringContaining('"ts_sync" is an ordinary collection')]);
    expect(errors[0]).toContain('@db.sync.method "recreate"');
    expect((await sync("TsFromPlain")).errors ?? []).toEqual([]);
    expect(await all("TsFromPlain")).toMatchObject(rows);
  });

  it("a missing one is created again", async () => {
    await seeded("TsBase");
    await db.collection("ts_sync").drop();
    const schema = new SchemaSync(newSpace());
    const { entries } = await schema.plan([fx.TsBase]);
    const run = await schema.run([fx.TsBase]);
    expect(run.status).toBe("synced");
    for (const entry of [...entries, ...run.entries].filter((e) => e.name === "ts_sync")) {
      expect(entry.status).toBe("create");
    }
    expect((await stored()).type).toBe("timeseries");
    expect(await status()).toBe("up-to-date");
  });
});

describe("a removed field in safe mode", () => {
  it.each([
    ["TsPlain", "TsPlainLess"],
    ["TsBase", "TsLess"],
  ])(
    "%s → %s: is reported as skipped, and dropped by the next run without it",
    async (from, to) => {
      await seeded(from);
      const left = () => db.collection("ts_sync").countDocuments({ channel: { $exists: true } });
      for (let boot = 0; boot < 2; boot++) {
        const safe = await sync(to, { safe: true });
        expect([safe.skipped, safe.columnsToDrop, safe.destructive]).toEqual([
          ["drop-columns"],
          ["channel"],
          false,
        ]);
        expect(await left()).toBe(N);
      }
      const run = await new SchemaSync(newSpace()).run([fx[to]]);
      expect(run.entries.find((e) => e.name === "ts_sync")!.columnsDropped).toEqual(["channel"]);
      expect(await left()).toBe(0);
      expect((await new SchemaSync(newSpace()).run([fx[to]])).status).toBe("up-to-date");
    },
  );
});

describe("never", () => {
  it("renames a series", async () => {
    await seeded("TsBase");
    const entry = await sync("TsRenamed");
    expect(entry.errors[0]).toContain("does not rename a time series");
    expect(await all("TsBase")).toHaveLength(N);
  });

  it("lets an ordinary model take over a series", async () => {
    await seeded("TsBase");
    const entry = await sync("TsPlain");
    expect(entry.errors[0]).toContain("is not @db.mongo.timeseries");
    expect(await all("TsBase")).toHaveLength(N);
  });
});

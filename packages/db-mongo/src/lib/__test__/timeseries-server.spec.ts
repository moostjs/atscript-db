import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  defineInsertOnlyCases,
  defineSeriesTimeCases,
} from "../../../../db/test-kit/insert-only-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A `@db.mongo.timeseries` table on a real server: the collection its first
// write creates, the time as a date in storage and a number in the API, and
// the insert-only contract with and without transaction support.

const T0 = Date.UTC(2026, 0, 1);
const row = (i: number, over: object = {}) => ({
  at: T0 + i * 60_000,
  sensorId: 1,
  channel: "a",
  value: i,
  ...over,
});

describe.each([
  ["standalone", "MongoMemoryServer"],
  ["replica set", "MongoMemoryReplSet"],
] as const)("time series (%s)", (_label, kind) => {
  let server: any;
  let client: MongoClient;
  let db: Db;
  let fx: Record<string, any>;
  let n = 0;

  const newSpace = () => new DbSpace(() => new MongoAdapter(db, client));
  const readingsOf = (space: DbSpace) => space.getTable(fx.IoReading) as any;
  /** The parent the readings' foreign key asks for. */
  const sensor = () => (newSpace().getTable(fx.IoSensor) as any).insertOne({ id: 1, name: "s" });
  const stored = async () =>
    (await db.listCollections({ name: "io_readings" }).toArray())[0] as any;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/timeseries.as");
    const core = await import("mongodb-memory-server-core");
    const { MongoClient: MC } = await import("mongodb");
    server =
      kind === "MongoMemoryServer"
        ? await core.MongoMemoryServer.create()
        : await core.MongoMemoryReplSet.create({
            replSet: { count: 1, storageEngine: "wiredTiger" },
            instanceOpts: [{ launchTimeout: 60_000 }],
          });
    client = new MC(server.getUri());
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    if (client) await client.close();
    if (server) await server.stop();
  });

  describe("the contract", () => {
    let space: DbSpace;
    beforeAll(() => {
      db = client.db("ts_contract");
      space = newSpace();
    });
    defineInsertOnlyCases(() => ({
      sites: space.getTable(fx.IoSite) as any,
      sensors: space.getTable(fx.IoSensor) as any,
      readings: readingsOf(space),
    }));
    defineSeriesTimeCases(() => readingsOf(space));
  });

  describe("the collection", () => {
    beforeEach(async () => {
      db = client.db(`ts_${++n}`);
      await sensor();
    });

    it("is created by the first write, with its options", async () => {
      await readingsOf(newSpace()).insertOne(row(0));
      const { type, options } = await stored();
      expect(type).toBe("timeseries");
      expect(options.timeseries).toMatchObject({
        timeField: "at",
        metaField: "sensorId",
        granularity: "minutes",
      });
      expect(Number(options.expireAfterSeconds)).toBe(18_000 * 86_400);
    });

    it("is created once by two processes that write at the same moment", async () => {
      const spaces = Array.from({ length: 8 }, newSpace);
      await Promise.all(spaces.map((s, i) => readingsOf(s).insertMany([row(i), row(i + 100)])));
      expect((await stored()).type).toBe("timeseries");
      expect(await readingsOf(newSpace()).count({ filter: {} })).toBe(16);
    });

    /** A space whose first look for the collection finds none, though `create` has just made it. */
    function lateSpace(create: () => Promise<unknown>): DbSpace {
      let raced = false;
      const raceDb = new Proxy(db, {
        get(target, prop) {
          if (prop !== "listCollections" || raced) {
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return () => ({
            toArray: async () => {
              raced = true;
              await create();
              return [];
            },
          });
        },
      });
      return new DbSpace(() => new MongoAdapter(raceDb, client));
    }

    it("goes on when another process created the same series a moment earlier", async () => {
      const readings = readingsOf(lateSpace(() => readingsOf(newSpace()).insertOne(row(0))));
      await readings.insertMany([row(1), row(2)]);
      expect((await stored()).type).toBe("timeseries");
      expect(await readings.count({ filter: {} })).toBe(3);
    });

    it("refuses what another process created there when it is no such series", async () => {
      const readings = readingsOf(lateSpace(() => db.createCollection("io_readings")));
      await expect(readings.insertOne(row(1))).rejects.toThrow(/an ordinary collection/);
      expect(await db.collection("io_readings").countDocuments()).toBe(0);
    });

    it("refuses an ordinary collection under the name, and leaves it as it is", async () => {
      await db.createCollection("io_readings");
      const readings = readingsOf(newSpace());
      for (const write of [
        () => readings.insertOne(row(0)),
        () => readings.insertMany([row(0), row(1)]),
        () => readings.deleteMany({ sensorId: 1 }),
      ]) {
        await expect(write()).rejects.toThrow(/an ordinary collection.*run schema sync/);
      }
      expect(await db.collection("io_readings").countDocuments()).toBe(0);
    });

    it("refuses a series over another time or key", async () => {
      await db.createCollection("io_readings", {
        timeseries: { timeField: "at", metaField: "channel" },
      });
      await expect(readingsOf(newSpace()).insertOne(row(0))).rejects.toThrow(/by "channel"/);
    });

    it("checks again after a refusal: the write works once the collection is gone", async () => {
      await db.createCollection("io_readings");
      const readings = readingsOf(newSpace());
      await expect(readings.insertOne(row(0))).rejects.toThrow(/ordinary collection/);
      await db.collection("io_readings").drop();
      await readings.insertOne(row(0));
      expect((await stored()).type).toBe("timeseries");
    });
  });

  describe("the time", () => {
    let readings: any;
    beforeAll(async () => {
      db = client.db("ts_time");
      await sensor();
      readings = readingsOf(newSpace());
      await readings.insertMany([row(-60 * 24 * 365 * 60), row(0), row(1), row(2)]);
    });

    it("is a date in storage and a number in every row read", async () => {
      const raw = await db.collection("io_readings").find().toArray();
      expect(raw.every((d) => d.at instanceof Date)).toBe(true);
      const rows = await readings.findMany({ filter: {}, controls: { $sort: { at: 1 } } });
      expect(rows.map((r: any) => typeof r.at)).toEqual(Array(4).fill("number"));
      expect(rows[0].at).toBeLessThan(0);
    });

    it.each([
      [{ at: T0 }, 1],
      [{ at: { $ne: T0 } }, 3],
      [{ at: { $gt: T0 } }, 2],
      [{ at: { $gte: T0, $lt: T0 + 120_000 } }, 2],
      [{ at: { $in: [T0, T0 + 60_000] } }, 2],
      [{ at: { $nin: [T0] } }, 3],
      [{ $or: [{ at: { $lt: 0 } }, { at: T0 }] }, 2],
      [{ $not: { at: { $lte: T0 } } }, 2],
    ])("is compared as a number: %j", async (filter, count) => {
      expect(await readings.count({ filter })).toBe(count);
      expect(await readings.findMany({ filter, controls: {} })).toHaveLength(count);
    });

    it.each([1.5, 8.64e15 + 1, "yesterday"])("refuses %j in a filter", async (at) => {
      await expect(readings.count({ filter: { at } })).rejects.toMatchObject({
        code: "INVALID_QUERY",
      });
    });
  });
});

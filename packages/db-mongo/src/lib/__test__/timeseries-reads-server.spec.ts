import { DbSpace } from "@atscript/db";
import { createAdapter as createMemorySpace } from "../../../../db-memory/src/index";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Reads of a time series on a real server. Its time is a date in storage: a
// place that forgets it answers wrong rows, not an error. So every query runs
// on the memory adapter too, which stores the number, and the rows must agree.

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

let server: any;
let client: MongoClient;
let mongo: DbSpace;
let memory: DbSpace;
let fx: Record<string, any>;

const rows = Array.from({ length: 60 }, (_, i) => ({
  at: T0 + (i % 40) * 17 * HOUR - 3 * HOUR,
  sensorId: (i % 3) + 1,
  channel: "abc"[i % 4] ?? "a",
  value: i,
}));

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/timeseries.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  mongo = new DbSpace(() => new MongoAdapter(client.db("ts_reads"), client));
  memory = createMemorySpace();
  const sync = await new SchemaSync(mongo).run(
    [
      fx.IoSite,
      fx.IoSensor,
      fx.IoReading,
      fx.IoMark,
      fx.IoReadingRow,
      fx.IoMarksBefore,
      fx.IoSpan,
      fx.IoSpanEnd,
    ],
    { force: true },
  );
  expect(sync.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
  for (const space of [mongo, memory]) {
    await (space.getTable(fx.IoSensor) as any).insertMany(
      [1, 2, 3].map((id) => ({ id, name: `s${id}` })),
    );
    await (space.getTable(fx.IoReading) as any).insertMany(rows);
    await (space.getTable(fx.IoMark) as any).insertMany([
      { id: 1, moment: T0 + 14 * HOUR, label: "one" },
      { id: 2, moment: T0 + 1000 * HOUR, label: "two" },
      { id: 3, moment: T0 - 100 * HOUR, label: "three" },
    ]);
  }
}, 120_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

const on = (space: DbSpace, type = "IoReading") => space.get(fx[type]) as any;

function holdsDate(value: unknown): boolean {
  if (value instanceof Date) return true;
  return value !== null && typeof value === "object" && Object.values(value).some(holdsDate);
}

/** A read's answer without the `_id` of ordinary MongoDB rows; one of the series (it has a time) has none. */
function withoutId(value: any): any {
  if (Array.isArray(value)) return value.map(withoutId);
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([k, v]) =>
      k === "_id" && !("at" in value) ? [] : [[k, withoutId(v)]],
    ),
  );
}

/** The rows of both stores: equal, not empty, and without a `Date`. */
async function both(run: (table: any) => Promise<any[]>, type?: string): Promise<any[]> {
  const [a, b] = [await run(on(mongo, type)), await run(on(memory, type))].map(withoutId);
  expect(holdsDate(a)).toBe(false);
  expect(a).toEqual(b);
  expect(a.length).toBeGreaterThan(0);
  return a;
}
const aggregate = (controls: object, filter: object = {}) =>
  both((t) => t.aggregate({ filter, controls }));
const fn = ($fn: string, $field: string, $as: string, more: object = {}) => ({
  $fn,
  $field,
  $as,
  ...more,
});

describe("rows", () => {
  const $sort = { at: 1, value: 1 };

  it("sorts and pages by the time", async () => {
    await both((t) =>
      t.findMany({
        filter: { sensorId: 1 },
        controls: { $select: ["at", "value"], $sort: { at: -1, value: 1 }, $skip: 3, $limit: 7 },
      }),
    );
    await both(async (t) => {
      const { data, count } = await t.findManyWithCount({
        filter: { at: { $gt: T0 } },
        controls: { $select: ["at", "value"], $sort, $limit: 5 },
      });
      return [count, ...data];
    });
  });

  it("have no _id, whichever way they are read, and go into another series as they are", async () => {
    const t = on(mongo);
    const place = { $sort: { at: 1 }, $nulls: { at: "last" } };
    const related = { filter: { sensor: { $some: { id: 1 } } } };
    const read: any[][] = [
      await t.findMany({ filter: {}, controls: {} }),
      await t.findMany({ filter: {}, controls: { $select: ["value"] } }),
      await t.findMany({ filter: {}, controls: { $select: { value: 0 } } }),
      await t.findMany({ filter: {}, controls: place }),
      await t.findMany({ ...related, controls: {} }),
      [await t.findOne({ filter: {}, controls: {} })],
      (await t.findManyWithCount({ filter: {}, controls: {} })).data,
      (await t.findManyWithCount({ ...related, controls: { $limit: 3 } })).data,
    ];
    for (const $with of [
      [{ name: "readings" }],
      [{ name: "readings", controls: { $select: ["value"] } }],
    ]) {
      const [sensor] = await on(mongo, "IoSensor").findMany({ filter: {}, controls: { $with } });
      read.push(sensor.readings);
    }
    for (const [i, found] of read.entries()) {
      expect(found.length, `read ${i}`).toBeGreaterThan(0);
      for (const r of found) expect(r, `read ${i}`).not.toHaveProperty("_id");
    }
    const copy = new DbSpace(() => new MongoAdapter(client.db("ts_reads_copy"), client));
    await (copy.getTable(fx.IoSensor) as any).insertMany(
      [1, 2, 3].map((id) => ({ id, name: "s" })),
    );
    await on(copy).insertMany(read[0]);
    expect(await on(copy).count({ filter: {}, controls: {} })).toBe(rows.length);
  });

  it("reads the series through a relation, and the other way round", async () => {
    const sensors = await both(
      (t) =>
        t.findMany({
          filter: { readings: { $some: { at: { $lt: T0 } } } },
          controls: {
            $sort: { id: 1 },
            $with: [
              {
                name: "readings",
                filter: { at: { $gte: T0 } },
                controls: { $select: ["at", "value"], $sort, $limit: 4 },
              },
            ],
          },
        }),
      "IoSensor",
    );
    expect(sensors[0].readings).toHaveLength(4);
    await both((t) =>
      t.findMany({
        filter: { sensor: { $some: { name: "s2" } }, at: { $gte: T0 } },
        controls: {
          $select: ["at", "value", "sensorId"],
          $sort,
          $with: [{ name: "sensor", controls: {} }],
        },
      }),
    );
  });
});

describe("aggregates", () => {
  it.each(["hour", "day", "week", "month", "quarter", "year"])("groups by %s", async (unit) => {
    for (const $tz of ["UTC", "Europe/Amsterdam", "America/New_York"]) {
      const out = await aggregate({
        $groupBy: ["b"],
        $select: [{ $bucket: unit, $field: "at", $tz, $as: "b" }, fn("sum", "value", "total")],
        $sort: { b: 1 },
      });
      expect(out.every((r) => typeof r.b === "string")).toBe(true);
    }
  });

  it("labels the day of a time", async () => {
    const out = await aggregate(
      {
        $groupBy: ["d"],
        $select: [{ $bucket: "day", $field: "at", $as: "d" }, fn("count", "*", "n")],
      },
      { at: T0 - 3 * HOUR },
    );
    expect(out).toEqual([{ d: "2025-12-31", n: 2 }]);
  });

  it("min, max, first and last are numbers, also where they are compared", async () => {
    const $select = [
      "channel",
      fn("min", "at", "lo"),
      fn("max", "at", "hi"),
      fn("first", "at", "a"),
      fn("last", "at", "z"),
    ];
    const base = { $groupBy: ["channel"], $rowOrder: { value: 1 }, $select };
    const all = await aggregate({ ...base, $sort: { channel: 1 } });
    expect(all[0].lo).toBe(T0 - 3 * HOUR);
    const some = await aggregate({
      ...base,
      $having: { lo: { $gt: T0 } },
      $sort: { lo: -1, channel: 1 },
    });
    expect(some.length).toBeLessThan(all.length);
  });

  it("groups by the time itself, and filters the groups by it", async () => {
    await aggregate({
      $groupBy: ["at"],
      $select: ["at", fn("count", "*", "n")],
      $having: { at: { $gte: T0 }, n: 2 },
      $sort: { at: 1 },
    });
  });

  it("counts distinct times, and rows on a condition over the time", async () => {
    await aggregate({
      $groupBy: ["sensorId"],
      $select: [
        "sensorId",
        fn("countDistinct", "at", "times"),
        fn("sum", "value", "late", { $where: { at: { $gte: T0 + 100 * HOUR } } }),
        fn("max", "at", "firstDay", { $where: { at: { $lt: T0 + 24 * HOUR } } }),
      ],
      $sort: { sensorId: 1 },
    });
  });

  it("aggregates over groups: by the time, and over its min", async () => {
    await aggregate({
      $from: {
        $groupBy: ["sensorId", "at"],
        $select: ["sensorId", "at", fn("sum", "value", "v")],
      },
      $groupBy: ["sensorId"],
      $select: ["sensorId", fn("max", "at", "last"), fn("sum", "v", "total")],
      $sort: { sensorId: 1 },
    });
    await aggregate({
      $from: { $groupBy: ["channel"], $select: ["channel", fn("min", "at", "lo")] },
      $select: [fn("max", "lo", "latest"), fn("min", "lo", "earliest")],
    });
  });
});

describe("a series that is not there", () => {
  const SERIES = { timeseries: { timeField: "at", metaField: "channel" } };
  const lookingUp = { filter: { readings: { $some: { value: 1 } } }, controls: {} };
  const inRelation = { filter: {}, controls: { $with: [{ name: "readings" }] } };
  const reads: Array<[string, (space: DbSpace) => Promise<unknown>]> = [
    ["findMany", (s) => on(s).findMany({ filter: {}, controls: {} })],
    ["findOne", (s) => on(s).findOne({ filter: {}, controls: {} })],
    ["count", (s) => on(s).count({ filter: {}, controls: {} })],
    ["findManyWithCount", (s) => on(s).findManyWithCount({ filter: {}, controls: {} })],
    [
      "aggregate",
      (s) => on(s).aggregate({ filter: {}, controls: { $select: [fn("count", "*", "n")] } }),
    ],
    ["$with", (s) => on(s, "IoSensor").findMany(inRelation)],
    ["$some", (s) => on(s, "IoSensor").findMany(lookingUp)],
    ["search", (s) => on(s, "IoSensor").search("s", lookingUp)],
    ["a view", (s) => on(s, "IoReadingRow").findMany({ filter: {}, controls: {} })],
    ["a view of a view", (s) => on(s, "IoSpanEnd").findMany({ filter: {}, controls: {} })],
  ];

  it.each(reads)("%s refuses another collection under the name", async (name, read) => {
    const db = client.db(`ts_wrong_${name.replace(/\W/g, "")}`);
    const space = () => new DbSpace(() => new MongoAdapter(db, client));
    await (space().getTable(fx.IoSensor) as any).insertOne({ id: 1, name: "s" });
    await db.collection("io_sensors").createIndex({ name: "text" });
    // Missing: nothing is found, and nothing remembered
    const early = space();
    await read(early);
    for (const [options, is] of [
      [{}, "an ordinary collection"],
      [SERIES, 'a time series over "at" by "channel"'],
    ] as const) {
      await db.createCollection("io_readings", options);
      for (const s of [early, space()]) {
        await expect(read(s)).rejects.toMatchObject({
          code: "SCHEMA_MISMATCH",
          message: expect.stringContaining(
            `Collection "io_readings" is ${is}, the model declares a time series over "at" by "sensorId" — run schema sync`,
          ),
        });
      }
      await db.collection("io_readings").drop();
    }
    // The first write creates it; from there on it is not looked at again
    await on(early).insertOne({ at: T0, sensorId: 1, channel: "a", value: 1 });
    await read(early);
  });

  it("a write to another table does not take its rows by the wrong collection", async () => {
    const db = client.db("ts_wrong_writes");
    const sensors = on(new DbSpace(() => new MongoAdapter(db, client)), "IoSensor");
    await sensors.insertOne({ id: 1, name: "s" });
    await db.collection("io_readings").insertOne({ at: T0, sensorId: 1, channel: "a", value: 1 });
    const silent = { readings: { $none: { at: { $gte: T0 } } } };
    for (const write of [
      () => sensors.deleteMany(silent),
      () => sensors.updateMany(silent, { name: "x" }),
    ]) {
      await expect(write()).rejects.toThrow(/"io_readings" is an ordinary collection/);
    }
    expect(await sensors.count({ filter: { name: "s" }, controls: {} })).toBe(1);
  });

  it("is looked up once per process when it is there", async () => {
    let asked = 0;
    const db = new Proxy(client.db("ts_reads"), {
      get(target, prop) {
        if (prop === "listCollections") asked++;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const space = new DbSpace(() => new MongoAdapter(db, client));
    for (const [, read] of reads) await read(space);
    expect(asked).toBe(1);
  });
});

describe("views over a series", () => {
  const view = (type: string, controls: object, filter: object = {}) =>
    on(mongo, type).findMany({ filter, controls });
  const dayRows = rows.filter((r) => r.at >= T0);

  it("filters by a literal and joins a number", async () => {
    const out = await view("IoReadingRow", { $sort: { at: 1, value: 1 } });
    expect(holdsDate(out)).toBe(false);
    expect(out).toHaveLength(dayRows.length);
    const marked = out.filter((r: any) => r.label);
    expect(marked.length).toBe(rows.filter((r) => r.at === T0 + 14 * HOUR).length);
    expect(marked[0].label).toBe("one");
    expect(await on(mongo, "IoReadingRow").count({ filter: { at: T0 + 14 * HOUR } })).toBe(
      marked.length,
    );
  });

  it("compares the time with another field", async () => {
    const moments: Record<number, number> = { 1: 14, 2: 1000, 3: -100 };
    const wanted = rows.filter((r) => T0 + moments[r.sensorId]! * HOUR < r.at);
    const out = await view("IoMarksBefore", { $sort: { value: 1 } });
    expect(out.map((r: any) => r.value)).toEqual(wanted.map((r) => r.value));
    expect(holdsDate(out)).toBe(false);
  });

  it("groups: min, max, a condition, having, and a view over it", async () => {
    const out = await view("IoSpan", { $sort: { channel: 1 } });
    const wanted = ["a", "b", "c"].map((channel) => {
      const times = rows.filter((r) => r.channel === channel).map((r) => r.at);
      const [first, last] = [Math.min(...times), Math.max(...times)];
      const later = times.filter((t) => t > T0).length;
      return { channel, first, last, later };
    });
    expect(out).toEqual(wanted);
    expect(await view("IoSpan", {}, { last: { $lt: T0 } })).toEqual([]);
    expect(await view("IoSpanEnd", { $sort: { channel: 1 } })).toEqual(
      wanted.map(({ channel, last }) => ({ channel, last })),
    );
  });
});

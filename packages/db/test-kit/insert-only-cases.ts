import { describe, expect, it } from "vite-plus/test";

/**
 * The shared contract of a `@db.mongo.timeseries` table on every adapter:
 * rows are inserted, read and deleted by filter, and every other write is
 * refused with `INSERT_ONLY` before it reaches the store.
 *
 * Fixture: `IoSite` / `IoSensor` / `IoReading` (each package's `fixtures/insert-only.as`),
 * the last one marked by {@link markTimeSeries} where the MongoDB plugin is not
 * at hand.
 */
export interface TInsertOnlyTables {
  sites: any;
  sensors: any;
  readings: any;
}

/** What the MongoDB plugin's annotations put on the model. */
export function markTimeSeries(type: any, time: string, key: string): void {
  type.metadata.set("db.mongo.timeseries", true);
  type.type.props.get(time).metadata.set("db.mongo.timeseries.time", true);
  type.type.props.get(key).metadata.set("db.mongo.timeseries.key", true);
}

const T0 = Date.UTC(2026, 0, 1);
const row = (i: number, over: Record<string, unknown> = {}) => ({
  at: T0 + i * 60_000,
  sensorId: 1,
  channel: i % 2 ? "b" : "a",
  value: i,
  ...over,
});

async function refusal(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const { code, message, errors } = error as { code: string; message: string; errors: any[] };
    return { code, message, path: errors?.[0]?.path };
  }
  return undefined;
}

/** Every refused call; `written` answers the store's rows (or its write statements) and must not move. */
export function defineInsertOnlyRefusals(
  tables: () => TInsertOnlyTables,
  written: () => Promise<unknown>,
): void {
  const refused: Array<[string, (t: TInsertOnlyTables) => Promise<unknown>, string]> = [
    ["updateOne", (t) => t.readings.updateOne({ at: T0, value: 1 }), "not updated"],
    ["bulkUpdate", (t) => t.readings.bulkUpdate([{ at: T0, value: 1 }]), "not updated"],
    ["updateMany", (t) => t.readings.updateMany({ sensorId: 1 }, { value: 1 }), "not updated"],
    [
      "updateMany with a field operator",
      (t) => t.readings.updateMany({ sensorId: 1 }, { value: { $inc: 1 } }),
      "not updated",
    ],
    [
      "updateMany by a related row",
      (t) => t.readings.updateMany({ sensor: { $some: { name: "s" } } }, { value: 1 }),
      "not updated",
    ],
    ["replaceOne", (t) => t.readings.replaceOne(row(0)), "not updated"],
    ["bulkReplace", (t) => t.readings.bulkReplace([row(0)]), "not updated"],
    ["replaceMany", (t) => t.readings.replaceMany({ sensorId: 1 }, row(0)), "not updated"],
    ["touchMany", (t) => t.readings.touchMany([{ at: T0 }]), "not updated"],
    ["deleteOne", (t) => t.readings.deleteOne("1"), "use deleteMany"],
    [
      "insertOne that ignores conflicts",
      (t) => t.readings.insertOne(row(0), { onConflict: "ignore" }),
      "ignore conflicts",
    ],
    [
      "insertMany that ignores conflicts",
      (t) => t.readings.insertMany([row(0)], { onConflict: "ignore" }),
      "ignore conflicts",
    ],
    [
      "insertOne that reads the row back",
      (t) => t.readings.insertOne(row(0), { returning: true }),
      "read back",
    ],
    [
      "insertMany with a check of the written rows",
      (t) => t.readings.insertMany([row(0)], { check: async () => undefined }),
      "read back",
    ],
    [
      "an insert with its parent",
      (t) => t.readings.insertOne({ ...row(0), sensor: { id: 9, name: "new" } }, { maxDepth: 2 }),
      "nested write",
    ],
    [
      "a parent's insert with its rows",
      (t) => t.sensors.insertOne({ id: 9, name: "new", readings: [row(0)] }),
      "nested write",
    ],
    [
      "a parent's replace that empties its rows",
      (t) => t.sensors.replaceOne({ id: 1, name: "new", readings: [] }),
      "nested write",
    ],
    [
      "a parent's patch that inserts rows",
      (t) => t.sensors.updateOne({ id: 1, readings: { $insert: [row(0)] } }),
      "nested write",
    ],
    [
      "a parent's patch that removes rows",
      (t) => t.sensors.updateOne({ id: 1, readings: { $remove: [{ at: T0 }] } }),
      "nested write",
    ],
    [
      "an insert two levels above its rows",
      (t) => t.sites.insertOne({ id: 9, sensors: [{ id: 9, name: "new", readings: [row(0)] }] }),
      "nested write",
    ],
  ];
  const inTransaction = (t: TInsertOnlyTables, run: () => Promise<unknown>) =>
    t.readings.getAdapter().withTransaction(run);

  it.each(refused)("refuses %s", async (_name, run, reason) => {
    const before = await written();
    const error = await refusal(() => run(tables()));
    expect(error).toMatchObject({ code: "INSERT_ONLY" });
    expect(error!.message).toContain('"io_readings" is insert-only');
    expect(error!.message).toContain(reason);
    expect(await written()).toEqual(before);
  });

  it("names the relation of a nested write", async () => {
    const error = await refusal(() =>
      tables().sensors.insertOne({ id: 9, name: "new", readings: [row(0)] }),
    );
    expect(error!.path).toBe("readings");
  });

  it("refuses every write inside a transaction, through any table of the space", async () => {
    const t = tables();
    const before = await written();
    for (const run of [
      () => t.readings.insertOne(row(0)),
      () => t.readings.insertMany([row(0), row(1)]),
      () => t.readings.deleteMany({ sensorId: 1 }),
    ]) {
      const error = await refusal(() => inTransaction(t, run));
      expect(error).toMatchObject({ code: "INSERT_ONLY" });
      expect(error!.message).toContain("inside a transaction");
    }
    const sibling = await refusal(() =>
      t.sensors.getAdapter().withTransaction(() => t.readings.insertOne(row(0))),
    );
    expect(sibling).toMatchObject({ code: "INSERT_ONLY" });
    expect(await written()).toEqual(before);
  });
}

/** The allowed calls, over tables that exist and are empty; then every refusal over their rows. */
export function defineInsertOnlyCases(tables: () => TInsertOnlyTables): void {
  const all = async () =>
    [
      await tables().sites.findMany({ filter: {}, controls: { $sort: { id: 1 } } }),
      await tables().sensors.findMany({ filter: {}, controls: { $sort: { id: 1 } } }),
      await tables().readings.findMany({ filter: {}, controls: { $sort: { at: 1, value: 1 } } }),
    ] as const;

  describe("allowed", () => {
    it("inserts one and several rows, reads them, deletes them by filter", async () => {
      const { sensors, readings } = tables();
      await sensors.insertOne({ id: 1, name: "s", readings: [] });
      expect(await readings.insertOne(row(0))).toHaveProperty("insertedId");
      expect((await readings.insertMany([1, 2, 3, 4, 5].map((i) => row(i)))).insertedCount).toBe(5);

      expect(await readings.count({ filter: { at: { $gte: T0 + 60_000 } } })).toBe(5);
      const found = await readings.findMany({
        filter: { channel: "b" },
        controls: { $select: ["at", "value"], $sort: { at: -1 } },
      });
      expect(found.map((r: any) => [r.at, r.value])).toEqual([
        [T0 + 300_000, 5],
        [T0 + 180_000, 3],
        [T0 + 60_000, 1],
      ]);
      const [parent] = await sensors.findMany({
        filter: {},
        controls: { $with: [{ name: "readings", controls: { $sort: { at: 1 }, $limit: 2 } }] },
      });
      expect(parent.readings.map((r: any) => r.at)).toEqual([T0, T0 + 60_000]);

      expect(await readings.deleteMany({ at: T0 + 300_000 })).toEqual({ deletedCount: 1 });
      expect(await readings.deleteMany({ sensorId: 1, value: { $gte: 4 } })).toEqual({
        deletedCount: 1,
      });
      expect(await readings.deleteMany({ sensor: { $some: { name: "none" } } })).toEqual({
        deletedCount: 0,
      });
      expect(
        await readings.deleteMany({ sensor: { $some: { name: "s" } }, value: { $lt: 1 } }),
      ).toEqual({ deletedCount: 1 });
      expect(await readings.count({ filter: {} })).toBe(3);
    });

    it("runs a write guard, outside a transaction", async () => {
      const { readings } = tables();
      let inside: boolean | undefined;
      await readings.insertMany([row(8), row(9)], {
        guard: async () => {
          inside = readings.getAdapter().inTransactionScope();
        },
      });
      expect(inside).toBe(false);
      expect(await readings.deleteMany({ at: { $gte: T0 + 480_000 } })).toEqual({
        deletedCount: 2,
      });
    });

    it("checks a foreign key and the row's type before it writes", async () => {
      const { readings } = tables();
      await expect(readings.insertMany([row(6), row(7, { at: "later" })])).rejects.toThrow();
      await expect(readings.insertMany([row(6), row(7, { sensorId: 77 })])).rejects.toMatchObject({
        code: "FK_VIOLATION",
      });
      expect(await readings.count({ filter: { at: T0 + 360_000 } })).toBe(0);
    });
  });

  describe("refused", () => defineInsertOnlyRefusals(tables, all));
}

/** `sum` / `avg` of the time are refused, on every adapter alike. */
export function defineSeriesTimeCases(readings: () => any): void {
  it.each(["sum", "avg"])("refuses %s of the time", async (fn) => {
    const one = refusal(() =>
      readings().aggregate({
        filter: {},
        controls: { $groupBy: ["channel"], $select: ["channel", { $fn: fn, $field: "at" }] },
      }),
    );
    expect(await one).toMatchObject({ code: "INVALID_QUERY", path: "$select" });
  });
}

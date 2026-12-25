import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import dbPlugin from "@atscript/db/plugin";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import MongoPlugin from "../../plugin/index";

// The compile checks of `@db.mongo.timeseries`: what a time series collection
// cannot store or do is refused on the model.

/** Severity and message of each diagnostic of one `.as` source. */
async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "timeseries-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({
    rootDir,
    entries: ["fixture.as"],
    plugins: [tsPlugin(), dbPlugin(), MongoPlugin()],
  });
  return [...(await repo.diagnostics()).values()].flatMap((messages) =>
    messages.map((m) => `[${m.severity}] ${m.message}`),
  );
}

/** A valid table with `head` above it and `fields` in it. */
const table = ({
  head = "",
  time = "at: mongo.timeseries.time",
  key = "@db.mongo.timeseries.key\n    sensorId: number.int",
  fields = "",
}: { head?: string; time?: string; key?: string; fields?: string } = {}) => `
@db.table 'sensors'
export interface Sensor {
    @meta.id
    id: number.int
    @db.index.unique
    code: string.uuid
}

@db.table 'readings'
@db.mongo.timeseries 'minute'
${head}
export interface Reading {
    ${time}
    ${key}
    value: number
    ${fields}
}
`;
const errors = (parts: Parameters<typeof table>[0]) => diagnostics(table(parts));

describe("@db.mongo.timeseries — valid models", () => {
  it("a type, an annotated timestamp, a retention, an object key, a foreign key", async () => {
    expect(await errors({})).toEqual([]);
    expect(await errors({ key: "" })).toEqual([]);
    expect(await errors({ time: "@db.mongo.timeseries.time\n    at: number.timestamp" })).toEqual(
      [],
    );
    expect(
      await errors({
        head: "@db.mongo.timeseries.expireAfter 90, 'day'",
        key: "@db.mongo.timeseries.key\n    source: { sensorId: Sensor.id, channel: string }",
      }),
    ).toEqual([]);
    expect(
      await errors({
        key: "@db.mongo.timeseries.key\n    @db.rel.FK\n    sensorId: Sensor.id",
        fields: "@db.rel.to\n    sensor?: Sensor\n    @db.index.plain\n    channel?: string",
      }),
    ).toEqual([]);
  });

  it("a field declared by reference inherits the time mark, not the key", async () => {
    const copy = `${table()}
@db.table 'copies'
@db.mongo.timeseries
export interface Copy {
    at: Reading.at
    sensorId: Reading.sensorId
}
@db.table 'plain'
export interface Plain {
    @meta.id
    id: number
    at: Reading.at
    other: Reading.at
}`;
    expect(await diagnostics(copy)).toEqual([]);
  });
});

describe("@db.mongo.timeseries — errors", () => {
  it.each([
    ["no time field", { time: "" }, "needs the field that holds the time of a row"],
    [
      "two time fields",
      { fields: "other: mongo.timeseries.time" },
      'takes one time field, found "at", "other"',
    ],
    ["an optional time", { time: "at?: mongo.timeseries.time" }, '"at" must be required'],
    ["a nullable time", { time: "at: mongo.timeseries.time | null" }, '"at" must be required'],
    [
      "a time that is no timestamp",
      { time: "@db.mongo.timeseries.time\n    at: number" },
      '"at" must be a number.timestamp',
    ],
    [
      "a time inside an object",
      { fields: "inner: {\n @db.mongo.timeseries.time\n t: number.timestamp }" },
      "must sit on a top-level field",
    ],
    [
      "an encrypted time",
      { time: "@db.encrypted\n    at: mongo.timeseries.time" },
      'time field "at" cannot be @db.encrypted',
    ],
    [
      "an optional key",
      { key: "@db.mongo.timeseries.key\n    sensorId?: number.int" },
      '"sensorId" must be required',
    ],
    [
      "an array key",
      { key: "@db.mongo.timeseries.key\n    sensorId: number[]" },
      "cannot be an array",
    ],
    [
      "an encrypted key",
      { key: "@db.mongo.timeseries.key\n    @db.encrypted\n    sensorId: string" },
      'key field "sensorId" cannot be @db.encrypted',
    ],
    [
      "two keys",
      { fields: "@db.mongo.timeseries.key\n    channel: string" },
      'takes one key field, found "sensorId", "channel"',
    ],
    ["a primary key", { fields: "@meta.id\n    id: number" }, '"id" is a primary key'],
    ["an _id field", { fields: "_id: mongo.objectId" }, '"_id" is a primary key'],
    ["a unique index", { fields: "@db.index.unique\n    code: string" }, "no unique index"],
    [
      "a unique index inside an object",
      { fields: "inner: {\n @db.index.unique\n code: string }" },
      '"inner.code": @db.index.unique',
    ],
    ["a full-text index", { fields: "@db.index.fulltext\n    text: string" }, "no full-text"],
    ["a geo index", { fields: "@db.index.geo\n    place: db.geoPoint" }, "no geo search"],
    ["a vector index", { fields: "@db.search.vector 3\n    v: db.vector" }, "no vector index"],
    ["a search index", { fields: "@db.mongo.search.text\n    text: string" }, "no search index"],
    [
      "a version column",
      { fields: "@db.column.version\n    version: number.int" },
      "never updated",
    ],
    [
      "a capped collection",
      { head: "@db.mongo.capped 1000" },
      "cannot coexist with @db.mongo.capped",
    ],
    [
      "an append-only table",
      { head: "@db.table.appendOnly" },
      "@db.table.appendOnly cannot coexist with @db.mongo.timeseries",
    ],
    ["@db.mongo.collection", { head: "@db.mongo.collection" }, "with @db.mongo.collection"],
    ["a dynamic search index", { head: "@db.mongo.search.dynamic" }, "@db.mongo.search.dynamic"],
    [
      "a cascade into the rows",
      { fields: "@db.rel.FK\n @db.rel.onDelete 'cascade'\n    ownerId: Sensor.id" },
      "would write the rows",
    ],
    [
      "a foreign key as the time",
      {
        head: "",
        time: "@db.mongo.timeseries.time\n    @db.rel.FK\n    at: Sensor.id",
      },
      "cannot be a foreign key",
    ],
    [
      "a retention over 50 years",
      { head: "@db.mongo.timeseries.expireAfter 18251, 'day'" },
      "limited to 50 years",
    ],
    [
      "a retention of a fraction",
      { head: "@db.mongo.timeseries.expireAfter 1.5, 'day'" },
      "positive integer",
    ],
    [
      "an unknown unit",
      { head: "@db.mongo.timeseries.expireAfter 1, 'week'" },
      "must be one of [second, minute, hour, day]",
    ],
  ] as Array<[string, Parameters<typeof table>[0], string]>)(
    "%s",
    async (_name, parts, message) => {
      const found = await errors(parts);
      expect(found.filter((m) => m.startsWith("[1]")).join("\n")).toContain(message);
    },
  );

  it("an unknown step, a retention without a series, a missing @db.table", async () => {
    const bad = await diagnostics(table().replace("'minute'", "'week'"));
    expect(bad).toEqual([
      expect.stringContaining(
        "must be one of [second, minute, hour, day, seconds, minutes, hours]",
      ),
    ]);
    const lone = await diagnostics(
      table({ head: "@db.mongo.timeseries.expireAfter 1, 'day'" }).replace(
        "@db.mongo.timeseries 'minute'",
        "",
      ),
    );
    expect(lone).toEqual(["[1] @db.mongo.timeseries.expireAfter requires @db.mongo.timeseries"]);
    const noTable = await diagnostics(table().replace("@db.table 'readings'", ""));
    expect(noTable).toEqual(["[1] @db.mongo.timeseries requires @db.table on the same interface"]);
  });

  it("a foreign key that points at the table", async () => {
    const found = await diagnostics(`${table()}
@db.table 'notes'
export interface Note {
    @meta.id
    id: number
    @db.rel.FK
    readingAt: Reading.at
}`);
    expect(found.some((m) => m.startsWith("[1]") && m.includes("'Reading.at' is not a"))).toBe(
      true,
    );
  });

  it("fields a table inherits and `annotate` blocks add", async () => {
    const inherited = await diagnostics(`
export interface Base {
    at: mongo.timeseries.time
    @db.index.unique
    code: string
}
@db.table 'readings'
@db.mongo.timeseries
export interface Reading extends Base { value: number }`);
    expect(inherited).toEqual([
      '[1] Field "code": @db.index.unique — a time series has no unique index',
    ]);
    const annotated = await diagnostics(`${table()}
annotate Reading {
    @db.index.unique
    value
}`);
    expect(annotated).toEqual([
      '[1] Field "value": @db.index.unique — a time series has no unique index',
    ]);
  });
});

describe("@db.mongo.timeseries — the key that looks unique", () => {
  const warned = (key: string) => errors({ key: `@db.mongo.timeseries.key\n    ${key}` });

  it("warns on an id type of its own", async () => {
    for (const key of [
      "k: string.uuid",
      "@db.default.uuid\n    k: string",
      "k: mongo.objectId",
      "k: { sensorId: number.int, run: string.uuid }",
    ]) {
      const found = await warned(key);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^\[2\] The key "k(\.run)?" looks unique per row/);
    }
  });

  it("not on another table's key", async () => {
    expect(await warned("k: Sensor.id")).toEqual([]);
    expect(await warned("k: Sensor.code")).toEqual([]);
  });
});

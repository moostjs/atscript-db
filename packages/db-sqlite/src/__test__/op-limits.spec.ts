import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { defineOpLimitsCases } from "../../../db/test-kit/op-limits-cases";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures, RecordingDriver } from "./test-utils";

let fx: Record<string, any>;
let driver: RecordingDriver;
let table: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/op-limits.as");
});

beforeEach(async () => {
  driver = new RecordingDriver(new BetterSqlite3Driver(":memory:"));
  table = new DbSpace(() => new SqliteAdapter(driver)).getTable(fx.OlCounter);
  await table.ensureTable();
  await table.syncIndexes();
});

describe("SqliteAdapter — field operators on fields with limits", () => {
  defineOpLimitsCases({ table: () => table, rollsBack: true });
});

describe("SqliteAdapter — the statements of a field operator", () => {
  const sent = async (write: () => Promise<unknown>) => {
    await table.insertOne({ id: 1, code: "c", group: "a", hours: 1, free: 1, tags: [] });
    driver.statements.length = 0;
    driver.execs.length = 0;
    await write();
    return [...driver.execs, ...driver.statements];
  };
  const set = (column: string) =>
    `UPDATE "ol_counters" SET "${column}" = COALESCE("${column}", 0) + ?, "version" = "version" + 1`;

  const RANGE = `("hours" >= ? AND "hours" <= ? OR "hours" IS NULL)`;

  it("without a limit: the one UPDATE, no condition", async () => {
    expect(await sent(() => table.updateOne({ id: 1, free: { $inc: 1 } }))).toEqual([
      `${set("free")} WHERE "id" = ?`,
    ]);
  });

  it("without a limit, updateMany: the one UPDATE, no transaction", async () => {
    expect(await sent(() => table.updateMany({ group: "a" }, { free: { $inc: 1 } }))).toEqual([
      `${set("free")} WHERE "group" = ?`,
    ]);
  });

  it("a plain value of a field with limits: no condition", async () => {
    expect(await sent(() => table.updateOne({ id: 1, hours: 5 }))).toEqual([
      `UPDATE "ol_counters" SET "hours" = ?, "version" = "version" + 1 WHERE "id" = ?`,
    ]);
  });

  it("with limits: still one UPDATE, with the range of the stored value", async () => {
    expect(await sent(() => table.updateOne({ id: 1, hours: { $inc: 1 } }))).toEqual([
      `${set("hours")} WHERE "id" = ? AND ${RANGE}`,
    ]);
  });

  it("with limits, updateMany: two reads and the UPDATE in a transaction", async () => {
    expect(await sent(() => table.updateMany({ group: "a" }, { hours: { $inc: 1 } }))).toEqual([
      "BEGIN IMMEDIATE",
      "COMMIT",
      `SELECT COUNT(*) as cnt FROM "ol_counters" WHERE "group" = ?`,
      `SELECT "hours" FROM "ol_counters" WHERE "group" = ? AND ("hours" < ? OR "hours" > ?) LIMIT ?`,
      `${set("hours")} WHERE "group" = ? AND ${RANGE}`,
    ]);
  });
});

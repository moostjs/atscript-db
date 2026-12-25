import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import {
  dropMysqlDatabase,
  mysqlIsMariaDb,
  mysqlReachable,
  recreateMysqlDatabase,
} from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated, like every live suite (see `live-server.ts`): the values a
// request may carry that the SERVER judges — a `$regex` pattern, a text longer
// than its column — and the reads and writes whose answer depends on it.

const DB = "value_edges";

const reachable = await mysqlReachable();
const mariaDb = reachable && (await mysqlIsMariaDb());

let fx: Record<string, any>;
let driver: Mysql2Driver;
let space: DbSpace;

const items = () => space.getTable(fx.VeItem) as any;
const invalid = (message: RegExp) => ({
  code: "INVALID_QUERY",
  errors: [{ message: expect.stringMatching(message) }],
});

describe.skipIf(!reachable)("[mysql live] values the server judges", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/value-edges.as");
    driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    space = new DbSpace(() => new MysqlAdapter(driver));
    const result = await new SchemaSync(space).run([fx.VeTeam, fx.VeItem], { force: true });
    expect(result.status).toBe("synced");
    await (space.getTable(fx.VeTeam) as any).insertOne({ id: 1 });
    await items().insertMany([
      { id: 1, code: "a", name: "alpha one", qty: 1, ratio: "1.50", teamId: 1 },
      { id: 2, code: "b", name: "alpha two", qty: null, ratio: null, teamId: 1 },
      { id: 3, code: "c", name: "beta", qty: 3 },
    ]);
  });

  afterAll(async () => {
    await driver?.close();
    await dropMysqlDatabase(DB);
  });

  it.each(["(", "[a", "*x", "a{2,1}"])("a pattern it cannot compile: %j", async (pattern) => {
    const filter = { code: { $regex: pattern } };
    const refused = invalid(/^Invalid pattern \(\$regex\): ./);
    await expect(items().findMany({ filter })).rejects.toMatchObject(refused);
    await expect(items().count({ filter })).rejects.toMatchObject(refused);
    await expect(items().findManyWithCount({ filter })).rejects.toMatchObject(refused);
    await expect(
      items().aggregate({ filter, controls: { $groupBy: ["qty"], $select: ["qty"] } }),
    ).rejects.toMatchObject(refused);
    await expect(items().searchWithCount("alpha", { filter })).rejects.toMatchObject(refused);
    await expect(items().updateMany(filter, { qty: 9 })).rejects.toMatchObject(refused);
    await expect(items().deleteMany(filter)).rejects.toMatchObject(refused);
  });

  it("a text longer than its column", async () => {
    const refused = invalid(/^Value too long: ./);
    await expect(items().insertOne({ id: 9, code: "123456" })).rejects.toMatchObject(refused);
    await expect(items().updateMany({ id: 1 }, { code: "123456" })).rejects.toMatchObject(refused);
  });

  it("a number outside its column's range", async () => {
    await expect(items().updateMany({ id: 1 }, { qty: { $inc: 9e15 } })).rejects.toMatchObject(
      invalid(/^Numeric value out of range$/),
    );
  });

  it("a time its column cannot hold", async () => {
    const refused = invalid(/^Invalid date or time: ./);
    const at = Date.UTC(2026, 0, 2, 3, 4, 5);
    await items().updateOne({ id: 1, seenAt: at });
    // no calendar date at all; past the end of TIMESTAMP (2038)
    for (const seenAt of [2 ** 53, Date.UTC(2100, 0, 1)]) {
      await expect(items().updateOne({ id: 1, seenAt })).rejects.toMatchObject(refused);
      await expect(items().insertOne({ id: 9, seenAt })).rejects.toMatchObject(refused);
    }
    const beyond = items().findMany({ filter: { seenAt: { $lt: 2 ** 53 } } });
    // MariaDB compares with a date that does not exist: no row matches
    if (mariaDb) expect(await beyond).toEqual([]);
    else await expect(beyond).rejects.toMatchObject(refused);
    // a date column is no number to add to
    await expect(items().updateOne({ id: 1, seenAt: { $inc: 2 } })).rejects.toMatchObject(
      mariaDb
        ? { sqlMessage: expect.stringMatching(/^Truncated incorrect DOUBLE value/) }
        : refused,
    );
    // a comparison past 2038 is an ordinary one
    expect(await items().count({ filter: { seenAt: { $lt: Date.UTC(2100, 0, 1) } } })).toBe(1);
    expect(await items().findById(1)).toMatchObject({ seenAt: at });
  });

  it("$limit: 0 is no rows; the count next to it is the full one", async () => {
    const none = { $limit: 0 };
    const grouped = (controls: object) =>
      items().aggregate({
        filter: { teamId: 1 },
        controls: { ...controls, $groupBy: ["id"], $select: ["id"] },
      });
    expect(await items().findMany({ controls: none })).toEqual([]);
    expect(await items().findManyWithCount({ controls: none })).toEqual({ data: [], count: 3 });
    expect(await items().searchWithCount("alpha", { controls: none })).toEqual({
      data: [],
      count: 2,
    });
    expect(await grouped(none)).toEqual([]);
    expect(await grouped({ ...none, $count: true })).toEqual([{ count: 2 }]);
    const teams = await (space.getTable(fx.VeTeam) as any).findMany({
      controls: { $with: [{ name: "items", filter: {}, controls: none }] },
    });
    expect(teams).toEqual([{ id: 1, items: [] }]);
  });

  it("a field operation counts a NULL as 0", async () => {
    await items().updateOne({ id: 2, qty: { $inc: 2 } });
    expect(await items().findById(2)).toMatchObject({ qty: 2 });
    await items().updateOne({ id: 2, qty: null });
    await items().updateMany({ id: 2 }, { qty: { $mul: 3 } });
    expect(await items().findById(2)).toMatchObject({ qty: 0 });
  });

  it("a port up to 65535", async () => {
    await items().updateOne({ id: 1, port: 65535 });
    expect(await items().findById(1)).toMatchObject({ port: 65535 });
  });
});

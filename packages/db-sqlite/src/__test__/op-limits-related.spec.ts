import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/op-limits-related.as");
});

beforeEach(async () => {
  const driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  for (const type of [fx.OlrTeam, fx.OlrMember, fx.OlrOwned]) {
    await (space.getTable(type) as any).ensureTable();
  }
});

/** The `[path, code]` of the errors a write rejects with. */
const refused = (write: Promise<unknown>) =>
  write.then(
    () => "written",
    (e: { errors?: Array<{ path: string; code?: string }> }) =>
      (e.errors ?? []).map((err) => [err.path, err.code]),
  );

describe("a field operator past a limit, in a related row", () => {
  let teams: any;
  let members: any;

  beforeEach(async () => {
    teams = space.getTable(fx.OlrTeam);
    members = space.getTable(fx.OlrMember);
    await teams.insertOne({ id: 1, size: 9 });
    await members.insertOne({ id: 1, hours: 20, teamId: 1 });
  });

  const stored = async () => [(await members.findById(1)).hours, (await teams.findById(1)).size];

  it("to-one: names the relation, and the row itself stays too", async () => {
    const patch = (by: number) => ({ id: 1, hours: 30, team: { id: 1, size: { $inc: by } } });
    expect(await refused(members.updateOne(patch(2)))).toEqual([["team.size", "FIELD_OP_MAX"]]);
    expect(await stored()).toEqual([20, 9]);
    await members.updateOne(patch(1));
    expect(await stored()).toEqual([30, 10]);
  });

  it("to-many: names the relation, and the row itself stays too", async () => {
    const patch = (by: number) => ({
      id: 1,
      size: 1,
      members: { $update: [{ id: 1, hours: { $inc: by } }] },
    });
    expect(await refused(teams.updateOne(patch(21)))).toEqual([["members.hours", "FIELD_OP_MAX"]]);
    expect(await stored()).toEqual([20, 9]);
    await teams.updateOne(patch(20));
    expect(await stored()).toEqual([40, 1]);
  });
});

describe("a field operator past a limit, on rows with an owner", () => {
  it("only the owner learns about the limit; another one finds no row", async () => {
    const mine = (space.getTable(fx.OlrOwned) as any).of("a");
    const other = (space.getTable(fx.OlrOwned) as any).of("b");
    await mine.insertOne({ id: 1, hours: 20 });
    const none = { matchedCount: 0, modifiedCount: 0 };
    expect(await other.updateOne({ id: 1, hours: { $inc: 99 } })).toEqual(none);
    expect(await other.updateMany({}, { hours: { $inc: 99 } })).toEqual(none);
    expect(await refused(mine.updateOne({ id: 1, hours: { $inc: 99 } }))).toEqual([
      ["hours", "FIELD_OP_MAX"],
    ]);
    expect(await refused(mine.updateMany({}, { hours: { $inc: 99 } }))).toEqual([
      ["hours", "FIELD_OP_MAX"],
    ]);
    await mine.updateMany({}, { hours: { $inc: 20 } });
    expect((await mine.findById(1)).hours).toBe(40);
  });
});

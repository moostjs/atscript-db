import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// A table renamed away from a name that a new table takes: in one sync it is
// refused, in two both tables exist and stay in sync.

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/rename-reuse.as");
});

beforeEach(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  const { space } = await sync("RrBefore");
  await space.getTable(fx.RrBefore).insertOne({ id: 1, name: "a" } as never);
});

afterEach(() => driver.close());

async function sync(...names: string[]) {
  const space = new DbSpace(() => new SqliteAdapter(driver));
  const types = names.map((name) => fx[name]);
  return { space, result: await syncSchema(space, types, { force: true }) };
}

it("both in one sync: refused with the way out, nothing changed", async () => {
  await expect(
    sync("RrPeople", "RrUsers").then(({ result }) => {
      if (result.status !== "refused") throw new Error(result.status);
      throw new Error(result.entries.flatMap((e) => e.errors ?? []).join(" "));
    }),
  ).rejects.toThrow('sync the rename first, then add the new "rr_users" in a second sync');
  expect(driver.all("SELECT * FROM rr_users")).toEqual([{ id: 1, name: "a" }]);
});

it("the rename first, then the new table: both exist, later syncs change nothing", async () => {
  expect((await sync("RrPeople")).result.status).toBe("synced");
  const { space, result } = await sync("RrPeople", "RrUsers");
  expect(result.status).toBe("synced");
  await space.getTable(fx.RrUsers).insertOne({ id: 9, login: "x" } as never);
  const again = (await sync("RrPeople", "RrUsers")).result;
  expect([again.status, ...again.entries.map((e) => e.status)]).toEqual([
    "synced",
    "in-sync",
    "in-sync",
  ]);
  expect(driver.all("SELECT * FROM rr_people")).toEqual([{ id: 1, name: "a" }]);
  expect(driver.all("SELECT * FROM rr_users")).toEqual([{ id: 9, login: "x" }]);
});

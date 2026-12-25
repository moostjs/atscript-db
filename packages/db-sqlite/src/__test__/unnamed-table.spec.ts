import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// WHY: the metadata of a `@db.table` without a name is `true`, which was taken for the name: sync and
// every read threw. (`name` also proves that a `unicode` collation creates its table on SQLite.)
it("a table without a name is named after its type", async () => {
  await prepareFixtures();
  const { UnnamedUser, UnnamedPost } = (await import("./fixtures/unnamed-table.as")) as any;
  const driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  const result = await new SchemaSync(space).run([UnnamedUser, UnnamedPost]);
  expect(result.status).toBe("synced");
  expect(result.entries.map((e) => e.name).toSorted()).toEqual(["UnnamedPost", "UnnamedUser"]);

  const users = space.getTable(UnnamedUser) as any;
  await users.insertOne({ id: 1, name: "a" });
  await (space.getTable(UnnamedPost) as any).insertOne({ id: 5, userId: 1 });
  const query = { filter: {}, controls: { $with: [{ name: "posts" }] } };
  expect(await users.findMany(query)).toEqual([
    { id: 1, name: "a", posts: [{ id: 5, userId: 1 }] },
  ]);
  driver.close();
});

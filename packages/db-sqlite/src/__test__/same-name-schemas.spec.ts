import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// WHY: sync created one of the two, said "synced", and the first use of the other failed.
it("two models of one name in different schemas are refused before any DDL", async () => {
  await prepareFixtures();
  const { SnAuthUser, SnShopUser } = (await import("./fixtures/same-name-schemas.as")) as any;
  const driver = new BetterSqlite3Driver(":memory:");
  const sync = new SchemaSync(new DbSpace(() => new SqliteAdapter(driver)));
  const result = await sync.run([SnAuthUser, SnShopUser], { onError: "silent" });
  expect(result.status).toBe("refused");
  expect(result.entries.flatMap((e) => e.errors).join()).toContain(
    'Two models are named "sn_users", in the schema "auth" and the schema "shop"',
  );
  expect(driver.all("SELECT name FROM sqlite_master WHERE name = 'sn_users'")).toEqual([]);
  expect((await sync.run([SnAuthUser])).status).toBe("synced");
  driver.close();
});

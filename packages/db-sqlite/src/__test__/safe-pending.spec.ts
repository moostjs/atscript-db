import { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach, describe } from "vite-plus/test";

import { defineSafePendingCases } from "../../../db/test-kit/safe-pending-cases";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;

describe("[sqlite] a removed field in safe mode", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/safe-pending.as");
  });
  beforeEach(() => {
    driver = new BetterSqlite3Driver(":memory:");
  });
  defineSafePendingCases({
    fx: () => fx,
    space: () => new DbSpace(() => new SqliteAdapter(driver)),
    columns: async (table) =>
      driver.all<{ name: string }>(`PRAGMA table_info("${table}")`).map((c) => c.name),
    fkRebuilds: true,
  });
});

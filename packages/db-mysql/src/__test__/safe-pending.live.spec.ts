import { DbSpace } from "@atscript/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, vi } from "vite-plus/test";

import { defineSafePendingCases } from "../../../db/test-kit/safe-pending-cases";
import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { mysqlReachable, recreateMysqlDatabase, dropMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DB = "safe_pending";
const reachable = await mysqlReachable();

let fx: Record<string, any>;
let driver: Mysql2Driver;

describe.skipIf(!reachable)("[mysql live] a removed field in safe mode", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/safe-pending.as");
  });
  beforeEach(async () => {
    driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
  });
  afterEach(async () => {
    await driver?.close();
  });
  afterAll(async () => {
    await dropMysqlDatabase(DB);
  });
  defineSafePendingCases({
    fx: () => fx,
    space: () => new DbSpace(() => new MysqlAdapter(driver)),
    columns: async (table) => {
      const rows = await driver.all<{ name: string }>(
        `SELECT column_name AS name FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = ?`,
        [table],
      );
      return rows.map((c) => c.name);
    },
    fkRebuilds: false,
  });
});

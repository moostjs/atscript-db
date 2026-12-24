import { DbSpace } from "@atscript/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, vi } from "vite-plus/test";

import { defineSafePendingCases } from "../../../db/test-kit/safe-pending-cases";
import { PostgresAdapter } from "../postgres-adapter";
import { PgDriver } from "../pg-driver";
import { pgReachable, recreatePgDatabase, dropPgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DB = "safe_pending";
const reachable = await pgReachable();

let fx: Record<string, any>;
let driver: PgDriver;

describe.skipIf(!reachable)("[postgres live] a removed field in safe mode", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/safe-pending.as");
  });
  beforeEach(async () => {
    driver = new PgDriver(await recreatePgDatabase(DB));
  });
  afterEach(async () => {
    await driver?.close();
  });
  afterAll(async () => {
    await dropPgDatabase(DB);
  });
  defineSafePendingCases({
    fx: () => fx,
    space: () => new DbSpace(() => new PostgresAdapter(driver)),
    columns: async (table) => {
      const rows = await driver.all<{ name: string }>(
        `SELECT column_name AS name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = $1`,
        [table],
      );
      return rows.map((c) => c.name);
    },
    fkRebuilds: false,
  });
});

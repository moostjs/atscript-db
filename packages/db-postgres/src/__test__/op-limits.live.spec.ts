import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineOpLimitsCases } from "../../../db/test-kit/op-limits-cases";
import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DB = "atscript_op_limits";
const reachable = await pgReachable();

let space: DbSpace;
let table: any;

describe.skipIf(!reachable)("[postgres live] field operators on fields with limits", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx: Record<string, any> = await import("./fixtures/op-limits.as");
    const driver = new PgDriver({ connectionString: await recreatePgDatabase(DB) });
    space = new DbSpace(() => new PostgresAdapter(driver), { onClose: () => driver.close() });
    const result = await new SchemaSync(space).run([fx.OlCounter], { force: true });
    expect(result.status).not.toBe("error");
    table = space.getTable(fx.OlCounter);
  });

  afterAll(async () => {
    await space?.close();
    await dropPgDatabase(DB);
  });

  defineOpLimitsCases({ table: () => table, rollsBack: true });
});

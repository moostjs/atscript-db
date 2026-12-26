import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineOpLimitsCases } from "../../../db/test-kit/op-limits-cases";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const DB = "atscript_op_limits";
const reachable = await mssqlReachable();

let space: DbSpace;
let table: any;

describe.skipIf(!reachable)("[mssql live] field operators on fields with limits", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx: Record<string, any> = await import("./fixtures/op-limits.as");
    ({ space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.OlCounter], { force: true });
    expect(result.status).not.toBe("error");
    table = space.getTable(fx.OlCounter);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  defineOpLimitsCases({ table: () => table, rollsBack: true });
});

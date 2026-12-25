import { describe, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import type { AtscriptDbTable } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineMergeInReplaceCases } from "../../../db/test-kit/merge-in-replace-cases";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, recreateMssqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// A merge-strategy object inside a replaced one keeps the children the patch
// leaves out, on a live SQL Server — the same rows as on every adapter.

const DB = "atscript_1b_merge_in_replace";
const quiet = { warn: () => undefined };

const reachable = await mssqlReachable();

let space: DbSpace;
let items: AtscriptDbTable;

describe.skipIf(!reachable)("[mssql live] a merge-strategy object inside a replaced one", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx = await import("./fixtures/merge-in-replace.as");
    const driver = new MssqlDriver(await recreateMssqlDatabase(DB), { logger: quiet });
    space = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
    const result = await new SchemaSync(space).run([fx.MirItem], { force: true });
    expect(result.status).not.toBe("error");
    items = space.getTable(fx.MirItem);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    await items.deleteMany({});
  });

  defineMergeInReplaceCases(() => items);
});

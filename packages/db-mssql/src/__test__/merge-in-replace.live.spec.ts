import { describe, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import type { AtscriptDbTable, DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineMergeInReplaceCases } from "../../../db/test-kit/merge-in-replace-cases";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// A merge-strategy object inside a replaced one keeps the children the patch
// leaves out, on a live SQL Server — the same rows as on every adapter.

const DB = "atscript_1b_merge_in_replace";

const reachable = await mssqlReachable();

let space: DbSpace;
let items: AtscriptDbTable;

describe.skipIf(!reachable)("[mssql live] a merge-strategy object inside a replaced one", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx = await import("./fixtures/merge-in-replace.as");
    ({ space } = await openMssqlSpace(DB));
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

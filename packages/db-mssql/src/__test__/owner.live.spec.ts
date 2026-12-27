import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";

import { ownerSuite, ownerTables, ownerViews } from "../../../db/test-kit/owner-cases";
import { ownerWaitCases } from "../../../db/test-kit/owner-wait-cases";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const DB = "atscript_owner";
const reachable = await mssqlReachable();

let space: DbSpace;
let reopen: () => DbSpace;
let fx: Record<string, any>;

describe.skipIf(!reachable)("[mssql live] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
    const opened = await openMssqlSpace(DB);
    space = opened.space;
    reopen = () => new DbSpace(() => new MssqlAdapter(opened.driver));
    const types = [...ownerTables(fx), ...ownerViews(fx, true)];
    const result = await new SchemaSync(space).run(types, { force: true });
    expect(result.status).not.toBe("error");
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  ownerSuite(() => ({ space, fx }), {
    views: true,
    padsTexts: true,
    rounds: 4,
    reopen: () => reopen(),
  });

  ownerWaitCases(() => ({ space, fx, other: reopen() }));
});

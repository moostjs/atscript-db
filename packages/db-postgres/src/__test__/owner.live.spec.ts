import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";

import { ownerSuite, ownerTables, ownerViews } from "../../../db/test-kit/owner-cases";
import { ownerWaitCases } from "../../../db/test-kit/owner-wait-cases";
import { ownerAdoption } from "../../../db/test-kit/owner-adoption";
import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const DB = "atscript_owner";
const reachable = await pgReachable();

let space: DbSpace;
let reopen: () => DbSpace;
let fx: Record<string, any>;

describe.skipIf(!reachable)("[postgres live] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
    const driver = new PgDriver({ connectionString: await recreatePgDatabase(DB) });
    reopen = () => new DbSpace(() => new PostgresAdapter(driver));
    space = new DbSpace(() => new PostgresAdapter(driver), { onClose: () => driver.close() });
    const types = [...ownerTables(fx), ...ownerViews(fx, true)];
    const result = await new SchemaSync(space).run(types, { force: true });
    expect(result.status).not.toBe("error");
  });

  afterAll(async () => {
    await space?.close();
    await dropPgDatabase(DB);
  });

  ownerSuite(() => ({ space, fx }), { views: true, rounds: 6, reopen: () => reopen() });

  ownerWaitCases(() => ({ space, fx, other: reopen() }));

  describe("later", () => {
    const LATER = "atscript_owner_later";
    let later: Record<string, any>;
    let driver: PgDriver;
    beforeAll(async () => {
      later = await import("./fixtures/owned-later.as");
      driver = new PgDriver({ connectionString: await recreatePgDatabase(LATER) });
    });
    afterAll(async () => {
      await driver?.close();
      await dropPgDatabase(LATER);
    });
    ownerAdoption(
      () => new DbSpace(() => new PostgresAdapter(driver)),
      () => later,
    );
  });
});

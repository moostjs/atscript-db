import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { ownerSuite, ownerTables, ownerViews, seedOwners } from "../../../db/test-kit/owner-cases";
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
let driver: PgDriver;
let fx: Record<string, any>;

describe.skipIf(!reachable)("[postgres live] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
    driver = new PgDriver({ connectionString: await recreatePgDatabase(DB) });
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

  // WHY: after a wait for the lock of a row PostgreSQL checks the conditions beside the key again,
  // but not those inside a subquery that found the key.
  it("a write that waits for a change of the owner does not touch the row", async () => {
    await seedOwners({ space, fx });
    const customers: any = space.get(fx.OwCustomer);
    for (const write of [
      () => customers.of("a").updateOne({ id: "ca2", name: "taken" }),
      () => customers.of("a").deleteOne("ca2"),
      () => customers.of("a").getAdapter().updateOne({ code: "c2" }, { name: "taken" }),
    ]) {
      const other = await driver.getConnection();
      await other.exec("BEGIN");
      await other.run(`UPDATE ow_customers SET tenant_id = 'b' WHERE id = 'ca2'`);
      const written = write().then(
        (result: any) => result.modifiedCount ?? result.deletedCount,
        (error: Error) => error.message,
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      await other.exec("COMMIT");
      other.release();
      expect(await written).toBe(0);
      expect(await customers.ofAll().findById("ca2")).toMatchObject({ tenantId: "b", name: "Abe" });
      await customers.ofAll().updateOne({ id: "ca2", tenantId: "a" });
    }
  });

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

import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000 });

const DB = "recreate_own";
const live = it.skipIf(!(await pgReachable()));

let driver: PgDriver;
let fx: any;
const space = () => new DbSpace(() => new PostgresAdapter(driver));
const sync = (type: string) => new SchemaSync(space()).run([fx[type]], { onError: "silent" });
const names = async (sql: string) => (await driver.all<{ n: string }>(sql)).map((r) => r.n);

beforeEach(async () => {
  if (!(await pgReachable())) return;
  await prepareFixtures();
  fx = await import("./fixtures/recreate-added.as");
  driver = new PgDriver(await recreatePgDatabase(DB));
  await sync("RaItems");
  await (space().getTable(fx.RaItems) as any).insertOne({ id: 1, zip: "1000" });
  await driver.exec(`CREATE FUNCTION keep_rows() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'rows stay'; END $$`);
});

afterEach(async () => {
  if (!driver) return;
  await driver.close();
  await dropPgDatabase(DB);
});

// WHY: the rules somebody added by hand went away with the old table, without a word.
live("[pg live] 'recreate' keeps the triggers, CHECKs and indexes added by hand", async () => {
  await driver.exec(
    `CREATE TRIGGER own_delete BEFORE DELETE ON ra_items FOR EACH ROW EXECUTE FUNCTION keep_rows()`,
  );
  await driver.exec(
    `CREATE TRIGGER own_off BEFORE UPDATE ON ra_items FOR EACH ROW EXECUTE FUNCTION keep_rows()`,
  );
  await driver.exec("ALTER TABLE ra_items DISABLE TRIGGER own_off");
  await driver.exec("ALTER TABLE ra_items ADD CONSTRAINT own_positive CHECK (id > 0)");
  await driver.exec("CREATE INDEX own_index ON ra_items (id) WHERE id > 5");

  const { status, entries } = await sync("RaItemsGrown");
  expect([status, entries[0]!.errors, entries[0]!.recreated]).toEqual(["synced", [], true]);

  await expect(driver.run("DELETE FROM ra_items")).rejects.toThrow(/rows stay/);
  await expect(driver.run("UPDATE ra_items SET id = 0")).rejects.toThrow(/own_positive/);
  await driver.run("UPDATE ra_items SET id = 2");
  expect(await names("SELECT indexname AS n FROM pg_indexes WHERE indexname LIKE 'own%'")).toEqual([
    "own_index",
  ]);
  expect((await sync("RaItemsGrown")).status).toBe("up-to-date");
});

live("[pg live] 'recreate' stops when one of them does not fit the new table", async () => {
  await driver.exec("ALTER TABLE ra_items ADD CONSTRAINT own_zip CHECK (zip ~ '^[0-9]+$')");
  const { entries } = await sync("RaItemsGrown");
  expect(entries[0]!.errors.join()).toMatch(
    /constraint "own_zip" of "ra_items" is not in the model/,
  );
  expect(await driver.all("SELECT id, zip FROM ra_items")).toEqual([{ id: 1, zip: "1000" }]);
  expect(await names("SELECT conname AS n FROM pg_constraint WHERE conname = 'own_zip'")).toEqual([
    "own_zip",
  ]);
});

live("[pg live] 'recreate' refuses a table with row-level security", async () => {
  await driver.exec("ALTER TABLE ra_items ENABLE ROW LEVEL SECURITY");
  await driver.exec("CREATE POLICY own_rows ON ra_items USING (id > 0)");
  const { entries } = await sync("RaItemsGrown");
  expect(entries[0]!.errors.join()).toMatch(/row-level security/);
  expect(await names("SELECT policyname AS n FROM pg_policies")).toEqual(["own_rows"]);
});

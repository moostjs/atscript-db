import { DbSpace } from "@atscript/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgReachable, recreatePgDatabase } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DB = "rule_violation";
const reachable = await pgReachable();

let driver: PgDriver;
let t: any;

beforeAll(async () => {
  if (!reachable) return;
  await prepareFixtures();
  const fx = (await import("./fixtures/constraint-errors.as")) as any;
  driver = new PgDriver(await recreatePgDatabase(DB));
  t = new DbSpace(() => new PostgresAdapter(driver)).getTable(fx.CeHousehold);
  await t.ensureTable();
  await driver.exec(`ALTER TABLE ce_households ADD CONSTRAINT short_name CHECK (length(name) < 9)`);
  await driver.exec(`CREATE FUNCTION keep_rows() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'rows stay'; END $$`);
  await driver.exec(
    `CREATE TRIGGER keep BEFORE DELETE ON ce_households FOR EACH ROW EXECUTE FUNCTION keep_rows()`,
  );
  await t.insertOne({ id: 1, name: "a" });
});

afterAll(async () => {
  if (!reachable) return;
  await driver.close();
  await dropPgDatabase(DB);
});

describe.skipIf(!reachable)("[pg live] RULE_VIOLATION", () => {
  it("a CHECK: the server's text and the name", async () => {
    for (const write of [
      () => t.insertOne({ id: 2, name: "much too long" }),
      () => t.insertOne({ id: 2, name: "much too long" }, { onConflict: "ignore" }),
      () => t.updateOne({ id: 1, name: "much too long" }),
    ]) {
      const error = await caught(write());
      expect(error.code).toBe("RULE_VIOLATION");
      expect(error.errors).toEqual([
        {
          path: "",
          message: expect.stringContaining('violates check constraint "short_name"'),
          params: { constraint: "short_name" },
        },
      ]);
      expect(error.cause).toMatchObject({ code: "23514" });
    }
  });

  it("a trigger's RAISE EXCEPTION: its text; the transaction is undone", async () => {
    const error = await caught(
      t.getAdapter().withTransaction(async () => {
        await t.insertOne({ id: 3, name: "c" });
        await t.deleteOne(1);
      }),
    );
    expect(error).toMatchObject({ code: "RULE_VIOLATION", message: "rows stay" });
    expect(error.errors).toEqual([{ path: "", message: "rows stay" }]);
    expect(await t.count({ filter: {} })).toBe(1);
  });

  // WHY: a rule over several rows ("the entries add up to zero") is checked at COMMIT, and its
  // refusal arrived as the driver's error.
  it("a deferred constraint trigger that refuses at COMMIT", async () => {
    await driver.exec(`CREATE FUNCTION at_most_two() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF (SELECT count(*) FROM ce_households) > 2 THEN RAISE EXCEPTION 'at most two'; END IF; RETURN NULL; END $$`);
    await driver.exec(`CREATE CONSTRAINT TRIGGER two AFTER INSERT ON ce_households
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION at_most_two()`);
    const error = await caught(
      t.getAdapter().withTransaction(async () => {
        await t.insertOne({ id: 4, name: "d" });
        await t.insertOne({ id: 5, name: "e" });
      }),
    );
    expect(error).toMatchObject({ code: "RULE_VIOLATION", message: "at most two" });
    expect(await t.count({ filter: {} })).toBe(1);
    await t.insertOne({ id: 6, name: "f" });
  });
});

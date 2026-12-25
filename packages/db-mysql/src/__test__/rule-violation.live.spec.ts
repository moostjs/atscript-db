import { DbSpace } from "@atscript/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { Mysql2Driver } from "../mysql2-driver";
import { MysqlAdapter } from "../mysql-adapter";
import {
  dropMysqlDatabase,
  mysqlIsMariaDb,
  mysqlReachable,
  recreateMysqlDatabase,
} from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DB = "rule_violation";
const reachable = await mysqlReachable();
const mariaDb = reachable && (await mysqlIsMariaDb());

let driver: Mysql2Driver;
let t: any;

beforeAll(async () => {
  if (!reachable) return;
  await prepareFixtures();
  const fx = (await import("./fixtures/constraint-errors.as")) as any;
  driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
  t = new DbSpace(() => new MysqlAdapter(driver)).getTable(fx.CeHousehold);
  await t.ensureTable();
  await driver.exec(
    "ALTER TABLE ce_households ADD CONSTRAINT short_name CHECK (char_length(name) < 9)",
  );
  await driver.exec(
    "CREATE TRIGGER keep BEFORE DELETE ON ce_households FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rows stay'",
  );
  await driver.exec(
    "CREATE TRIGGER fixed BEFORE UPDATE ON ce_households FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixed', MYSQL_ERRNO = 5001",
  );
  await t.insertOne({ id: 1, name: "a" });
});

afterAll(async () => {
  if (!reachable) return;
  await driver.close();
  await dropMysqlDatabase(DB);
});

describe.skipIf(!reachable)("[mysql live] RULE_VIOLATION", () => {
  it("a CHECK: the server's text and the name", async () => {
    const error = await caught(t.insertOne({ id: 2, name: "much too long" }));
    const message = mariaDb
      ? `CONSTRAINT \`short_name\` failed for \`${DB}\`.\`ce_households\``
      : "Check constraint 'short_name' is violated.";
    expect(error).toMatchObject({ code: "RULE_VIOLATION", message });
    expect(error.errors).toEqual([{ path: "", message, params: { constraint: "short_name" } }]);
    expect(error.cause).toMatchObject({ errno: mariaDb ? 4025 : 3819 });
  });

  it("a trigger's SIGNAL, with an error number of its own too: its text", async () => {
    const error = await caught(t.updateOne({ id: 1, name: "b" }));
    expect(error).toMatchObject({ code: "RULE_VIOLATION", message: "fixed" });
  });

  it("undoes the transaction", async () => {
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
});

import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it, vi } from "vite-plus/test";

import { Mysql2Driver } from "../mysql2-driver";
import { MysqlAdapter } from "../mysql-adapter";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000 });

const DB = "recreate_own";
const reachable = await mysqlReachable();

// WHY: the rules somebody added by hand went away with the old table, without a word.
it.skipIf(!reachable)(
  "[mysql live] 'recreate' refuses a table with triggers or CHECKs added by hand",
  async () => {
    await prepareFixtures();
    const fx = (await import("./fixtures/recreate-added.as")) as any;
    const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    const space = () => new DbSpace(() => new MysqlAdapter(driver));
    const sync = (type: string) => new SchemaSync(space()).run([fx[type]], { onError: "silent" });
    try {
      await sync("RaItems");
      await (space().getTable(fx.RaItems) as any).insertOne({ id: 1, zip: "1000" });
      await driver.exec(
        "CREATE TRIGGER own_delete BEFORE DELETE ON ra_items FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rows stay'",
      );
      await driver.exec("ALTER TABLE ra_items ADD CONSTRAINT own_positive CHECK (id > 0)");

      const refused = await sync("RaItemsGrown");
      expect(refused.entries[0]!.errors.join()).toMatch(
        /"ra_items" has the trigger "own_delete", the constraint "own_positive", not in the model/,
      );
      await expect(driver.run("DELETE FROM ra_items")).rejects.toThrow(/rows stay/);
      expect(await driver.all("SELECT id FROM ra_items")).toEqual([{ id: 1 }]);

      await driver.exec("DROP TRIGGER own_delete");
      await driver.exec("ALTER TABLE ra_items DROP CONSTRAINT own_positive");
      const { status, entries } = await sync("RaItemsGrown");
      expect([status, entries[0]!.errors, entries[0]!.recreated]).toEqual(["synced", [], true]);
    } finally {
      await driver.close();
      await dropMysqlDatabase(DB);
    }
  },
);

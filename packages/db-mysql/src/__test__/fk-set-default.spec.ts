import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { expect, it, vi } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000 });

const DB = "fk_set_default";
const reachable = await mysqlReachable();

// WHY: InnoDB takes `SET DEFAULT` and then refuses every delete of the parent, also when the
// default row exists.
it.skipIf(!reachable)("[mysql live] sync refuses the referential action setDefault", async () => {
  await prepareFixtures();
  const { SdUser, SdTicket } = (await import("./fixtures/fk-set-default.as")) as any;
  const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
  const space = new DbSpace(() => new MysqlAdapter(driver), { onClose: () => driver.close() });
  const why =
    "MySQL (InnoDB) has no SET DEFAULT and would refuse every change of the row it references";
  try {
    const result = await new SchemaSync(space).run([SdUser, SdTicket], { onError: "silent" });
    expect(result.status).toBe("failed");
    expect(result.entries.find((e) => e.name === "sd_tickets")!.errors).toEqual([
      `@db.rel.onDelete 'setDefault' of "assigneeId": ${why}. Use 'setNull', 'cascade' or 'restrict'.`,
      `@db.rel.onUpdate 'setDefault' of "reporterId": ${why}. Use 'setNull', 'cascade' or 'restrict'.`,
    ]);
    expect(await driver.all("SHOW TABLES LIKE 'sd_tickets'")).toEqual([]);
  } finally {
    await space.close();
    await dropMysqlDatabase(DB);
  }
});

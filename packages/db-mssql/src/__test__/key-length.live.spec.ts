import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Rule 3's key length follows the indexes: a text field without a length is
// NVARCHAR(MAX) until an index is added over it (narrowed to NVARCHAR(255)
// right before the CREATE INDEX: index work only, nothing destructive) and
// again once the index is gone. A longer value refuses the index with the
// rule-3 message instead of being cut. An in-sync table gets no DDL.

const DB = "atscript_p2_key_length";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

/** `email`'s live type (`nvarchar(255)`, `nvarchar(max)`) and nullability. */
async function email(): Promise<string> {
  const row = await driver.get<{ len: number; nullable: boolean }>(
    `SELECT max_length AS "len", is_nullable AS "nullable" FROM sys.columns WHERE object_id = OBJECT_ID(N'kl_users') AND name = N'email'`,
  );
  return `nvarchar(${row!.len === -1 ? "max" : row!.len / 2})${row!.nullable ? " null" : ""}`;
}

/** The DDL statements `fn` sends through the pool. */
async function ddlDuring(fn: () => Promise<unknown>): Promise<string[]> {
  const ddl: string[] = [];
  const exec = driver.exec.bind(driver);
  const spy = vi.spyOn(driver, "exec").mockImplementation((sql: string) => {
    if (/^\s*(ALTER|CREATE|DROP|EXEC sp_rename|DBCC)/i.test(sql)) ddl.push(sql);
    return exec(sql);
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return ddl;
}

/** `sys.objects.modify_date` of the table: any DDL on it moves it. */
const modified = async () =>
  (
    await driver.get<{ d: Date }>(
      `SELECT modify_date AS "d" FROM sys.objects WHERE object_id = OBJECT_ID(N'kl_users')`,
    )
  )?.d.getTime();

describe.skipIf(!reachable)("[mssql live] the key length follows the indexes", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/key-length.as");
    ({ driver, space } = await openMssqlSpace(DB));
    expect((await new SchemaSync(space).run([fx.KlUser], { force: true })).status).toBe("synced");
    await driver.exec(
      `INSERT INTO "kl_users" ("id", "email") VALUES (1, N'a@x.io'), (2, N'b@x.io')`,
    );
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("narrows the column when an index is added: index work only", async () => {
    expect(await email()).toBe("nvarchar(max)");
    const plan = await new SchemaSync(space).plan([fx.KlUserIndexed]);
    const planned = plan.entries.find((e) => e.name === "kl_users")!;
    expect(planned.status).toBe("alter");
    expect(planned.typeChanges).toEqual([]);
    expect(planned.destructive).toBe(false);
    expect(planned.indexChanges).toEqual([{ name: "atscript__unique__kl_email", action: "add" }]);

    const result = await new SchemaSync(space).run([fx.KlUserIndexed]);
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    expect(await email()).toBe("nvarchar(255)");
    await expect(
      driver.exec(`INSERT INTO "kl_users" ("id", "email") VALUES (3, N'a@x.io')`),
    ).rejects.toThrow(/duplicate key/);
    expect(
      (await new SchemaSync(space).plan([fx.KlUserIndexed], { force: true })).entries[0]!.status,
    ).toBe("in-sync");
  });

  it("sends no DDL on a forced run of the in-sync table", async () => {
    const before = await modified();
    const ddl = await ddlDuring(() =>
      new SchemaSync(space).run([fx.KlUserIndexed], { force: true }),
    );
    expect(ddl).toEqual([]);
    expect(await modified()).toBe(before);
  });

  it("widens the column back once the index is gone", async () => {
    const result = await new SchemaSync(space).run([fx.KlUser]);
    expect(result.status).toBe("synced");
    expect(result.entries[0]!.typeChanges).toEqual([]);
    expect(await email()).toBe("nvarchar(max)");
    expect(
      (await new SchemaSync(space).plan([fx.KlUser], { force: true })).entries[0]!.status,
    ).toBe("in-sync");
  });

  it("refuses the index over a longer value with the rule-3 message, and keeps the column", async () => {
    await driver.exec(
      `INSERT INTO "kl_users" ("id", "email") VALUES (4, REPLICATE(CONVERT(NVARCHAR(MAX), N'x'), 300))`,
    );
    const result = await new SchemaSync(space).run([fx.KlUserIndexed], { onError: "silent" });
    expect(result.status).toBe("failed");
    const errors = result.entries.flatMap((e) => e.errors ?? []);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      'Column "email" must be NVARCHAR(255) to be indexed (it is keyed: rule 3), but a value is longer:',
    );
    expect(await email()).toBe("nvarchar(max)");
    expect(
      (await driver.get<{ n: number }>(`SELECT MAX(LEN("email")) AS "n" FROM "kl_users"`))?.n,
    ).toBe(300);

    await driver.exec(`DELETE FROM "kl_users" WHERE "id" = 4`);
    expect((await new SchemaSync(space).run([fx.KlUserIndexed])).status).toBe("synced");
    expect(await email()).toBe("nvarchar(255)");
  });
});

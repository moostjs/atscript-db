import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, recreateMssqlDatabase } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Transactions of the adapter against a live SQL Server: commit and
// rollback, the three levels (the pooled session never leaves READ
// COMMITTED), a failed statement that ends the transaction on the server.

const DB = "atscript_1b_transactions";
const quiet = { warn: () => undefined };

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;
let codes: any;
let adapter: MssqlAdapter;

const LEVEL_SQL = `SELECT transaction_isolation_level AS "iso" FROM sys.dm_exec_sessions WHERE session_id = @@SPID`;

/** The isolation level of the session a statement outside a transaction runs on. */
const level = async (): Promise<number> =>
  (await (adapter as any).driver.get(LEVEL_SQL)).iso as number;

describe.skipIf(!reachable)("[mssql live] transactions", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/crud.as");
    // one pooled connection: every statement outside a transaction runs on the session a transaction used
    const driver = new MssqlDriver(await recreateMssqlDatabase(DB), {
      logger: quiet,
      pool: { max: 1 },
    });
    space = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
    const result = await new SchemaSync(space).run([fx.MsCode, fx.MsCategory, fx.MsItem], {
      force: true,
    });
    expect(result.status).toBe("synced");
    codes = space.getTable(fx.MsCode);
    adapter = codes.getAdapter();
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    await codes.deleteMany({});
  });

  it("commits several writes together; rolls them all back on a failure", async () => {
    await adapter.withTransaction(async () => {
      await codes.insertOne({ code: "a", label: "1" });
      await codes.insertOne({ code: "b", label: "2" });
    });
    expect(await codes.count()).toBe(2);
    const error = await caught(
      adapter.withTransaction(async () => {
        await codes.insertOne({ code: "c", label: "3" });
        await codes.insertOne({ code: "a", label: "dup" });
      }),
    );
    expect(error.code).toBe("CONFLICT");
    expect(await codes.count()).toBe(2);
  });

  it("each level reads in its transaction; the session is back at READ COMMITTED after", async () => {
    for (const isolation of ["read committed", "repeatable read", "serializable"] as const) {
      await adapter.withTransaction(
        async () => {
          await codes.insertOne({ code: isolation, label: "x" });
          expect(await codes.count({ filter: { code: isolation } })).toBe(1);
        },
        { isolation },
      );
      expect(await level()).toBe(2);
    }
    await expect(
      adapter.withTransaction(
        async () => {
          await codes.insertOne({ code: "z", label: "x" });
          throw new Error("rollback");
        },
        { isolation: "serializable" },
      ),
    ).rejects.toThrow("rollback");
    expect(await level()).toBe(2);
    expect(await codes.count({ filter: { code: "z" } })).toBe(0);
  });

  it("a conversion error ends the transaction on the server: INVALID_QUERY, nothing kept", async () => {
    const error = await caught(
      adapter.withTransaction(async () => {
        await codes.insertOne({ code: "k", label: "x" });
        // a text comparand against an INT key that does not convert (245)
        await space
          .getTable(fx.MsCategory)
          .getAdapter()
          .findMany({
            filter: { id: "not a number" },
            controls: {},
          });
      }),
    );
    expect(error.code).toBe("INVALID_QUERY");
    expect(await codes.count({ filter: { code: "k" } })).toBe(0);
  });

  it("a multi-chunk insertMany joins the caller's transaction", async () => {
    await expect(
      adapter.withTransaction(async () => {
        await codes.insertMany(
          Array.from({ length: 1500 }, (_, i) => ({ code: `m${i}`, label: "x", note: "n" })),
        );
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await codes.count()).toBe(0);
  });
});

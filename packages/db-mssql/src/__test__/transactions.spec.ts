import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import { ALL_ISOLATION_LEVELS } from "@atscript/db";

import { createAdapter, MssqlAdapter } from "../index";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/crud.as");
});

const bind = (options?: TMockDriverOptions, logger?: Record<string, unknown>) =>
  bindTable(fx.MsCode, options, logger);

describe("transactions", () => {
  it("begin at the asked level, statements on the transaction, commit", async () => {
    const { driver, adapter } = bind();
    await adapter.withTransaction(
      async () => {
        await adapter.insertOne({ code: "a", label: "x" });
        await adapter.count({ filter: {}, controls: {} });
      },
      { isolation: "serializable" },
    );
    expect(driver.begun).toEqual(["serializable"]);
    expect(driver.calls.map((c) => c.via)).toEqual(["tx", "tx"]);
    expect(driver.commits()).toBe(1);
    expect(driver.rollbacks()).toBe(0);
  });

  it("rolls back on a failure, the mapped error reaching the caller", async () => {
    const { driver, adapter } = bind({
      run: () => {
        throw serverError(2627, "Violation of PRIMARY KEY constraint 'PK_ms_codes'.");
      },
    });
    const error = await caught(
      adapter.withTransaction(() => adapter.insertOne({ code: "a", label: "x" })),
    );
    expect(error.code).toBe("CONFLICT");
    expect(driver.rollbacks()).toBe(1);
    expect(driver.commits()).toBe(0);
  });

  it("maps a deadlock on any statement to the retryable DEADLOCK", async () => {
    const { adapter } = bind({
      all: [],
      run: () => {
        throw serverError(1205, "Transaction (Process ID 55) was deadlocked …");
      },
    });
    const error = await caught(adapter.insertOne({ code: "a", label: "x" }));
    expect(error.code).toBe("DEADLOCK");
  });

  it("a transaction a trigger ended: its COMMIT fails with RULE_VIOLATION, as the statement did", async () => {
    const refused = serverError(50000, "rv:negative");
    const { driver, adapter } = bind({
      run: () => {
        throw refused;
      },
    });
    // the server ended it: COMMIT fails with the error that ended it (`MssqlTransaction`)
    const begin = driver.begin.bind(driver);
    driver.begin = async (isolation) =>
      Object.assign(await begin(isolation), {
        commit: async () => {
          throw refused;
        },
      });
    const error = await caught(
      adapter.withTransaction(async () => {
        const seen = await caught(adapter.insertOne({ code: "a", label: "x" }));
        expect(seen).toMatchObject({ code: "RULE_VIOLATION", message: "rv:negative" });
      }),
    );
    expect(error).toMatchObject({ code: "RULE_VIOLATION", message: "rv:negative", cause: refused });
  });

  it("every isolation level", () => {
    expect(bind().adapter.isolationLevels()).toBe(ALL_ISOLATION_LEVELS);
  });
});

describe("capabilities", () => {
  it("advertises what the adapter does natively", () => {
    const { adapter } = bind();
    expect({
      writeLimit: adapter.supportsWriteLimit(),
      atomic: adapter.writeLimitIsAtomic(),
      nativeFk: adapter.supportsNativeForeignKeys(),
      fkExistence: adapter.enforcesForeignKeyExistence(),
      relRead: adapter.supportsRelationFilters("read"),
      relWrite: adapter.supportsRelationFilters("write"),
      nulls: adapter.supportsNullsPlacement(),
      keep: adapter.supportsReplaceKeep(),
      defaults: [...adapter.nativeDefaultFns()].toSorted(),
      readLocks: adapter.supportsReadLocks(),
      ignore: adapter.supportsInsertIgnore(),
      views: adapter.viewCapabilities().size,
      vector: adapter.isVectorSearchable(),
      geo: adapter.isGeoSearchable(),
      search: adapter.isSearchable(),
      tokens: adapter.supportsVersionTokens(),
      expressions: adapter.supportsAggregateExpressions(),
      buckets: adapter.calendarBucketUnits().size,
    }).toEqual({
      writeLimit: true,
      atomic: true,
      nativeFk: false,
      fkExistence: true,
      relRead: true,
      relWrite: true,
      nulls: true,
      keep: true,
      defaults: ["increment", "now"],
      readLocks: true,
      ignore: true,
      views: 2,
      vector: false,
      geo: true,
      search: false,
      tokens: false,
      expressions: true,
      buckets: 6,
    });
  });
});

describe("session settings", () => {
  it("warn once per driver, with a logger, about RCSI OFF, XACT_ABORT ON and ANSI options OFF", async () => {
    const warn = vi.fn();
    const logger = { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn(), log: vi.fn() };
    const { adapter } = bind(
      { info: { readCommittedSnapshot: false, xactAbort: true, ansiPadding: false } },
      logger,
    );
    await adapter.prepareTypeMapper();
    await adapter.prepareTypeMapper();
    expect(warn.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining("READ_COMMITTED_SNAPSHOT is OFF"),
      expect.stringContaining("XACT_ABORT ON"),
      expect.stringContaining("ANSI_PADDING OFF"),
    ]);
  });

  it("are not read without a logger", async () => {
    const { driver, adapter } = bind({ info: { readCommittedSnapshot: false } });
    const info = vi.spyOn(driver, "serverInfo");
    await adapter.prepareTypeMapper();
    expect(info).not.toHaveBeenCalled();
  });
});

describe("createAdapter", () => {
  it("connects nothing and refuses unknown options", async () => {
    const space = createAdapter("mssql://u:p@127.0.0.1:1/none", { pool: { max: 2 } });
    expect(space.getTable(fx.MsCode).getAdapter()).toBeInstanceOf(MssqlAdapter);
    await space.close();
    expect(() => createAdapter("mssql://127.0.0.1/none", { poool: 1 })).toThrow(
      "Unknown SQL Server adapter option(s): poool",
    );
  });
});

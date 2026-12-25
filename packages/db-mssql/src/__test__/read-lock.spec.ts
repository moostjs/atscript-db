import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TDbIsolationLevel } from "@atscript/db";

import { readLockHint } from "../read-lock";
import type { TMssqlTransaction } from "../types";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

// Locking reads: a table hint after the table in FROM, on the transaction's
// connection; skipLocked refused in a SERIALIZABLE transaction; lock
// contention on a read mapped to the retryable errors.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/read-lock.as");
});

const bind = (options?: TMockDriverOptions) => {
  const bound = bindTable(fx.LkItem, options);
  const selects = () =>
    bound.driver.calls.filter((c) => c.sql.startsWith("SELECT")).map((c) => [c.via, c.sql]);
  return { ...bound, selects };
};

describe("readLockHint", () => {
  it("XLOCK for update, REPEATABLEREAD for share, per row; NOWAIT / READPAST", () => {
    expect(readLockHint({ mode: "update", wait: "block" })).toBe(" WITH (XLOCK, ROWLOCK)");
    expect(readLockHint({ mode: "update", wait: "nowait" })).toBe(" WITH (XLOCK, ROWLOCK, NOWAIT)");
    expect(readLockHint({ mode: "update", wait: "skipLocked" })).toBe(
      " WITH (XLOCK, ROWLOCK, READPAST)",
    );
    expect(readLockHint({ mode: "share", wait: "block" })).toBe(" WITH (REPEATABLEREAD, ROWLOCK)");
    expect(readLockHint({ mode: "share", wait: "nowait" })).toBe(
      " WITH (REPEATABLEREAD, ROWLOCK, NOWAIT)",
    );
  });

  it("FORCESEEK only when asked (the adapter's own reads by whole keys)", () => {
    expect(readLockHint({ mode: "update", wait: "block" }, true)).toBe(
      " WITH (XLOCK, ROWLOCK, FORCESEEK)",
    );
  });
});

describe("locking reads", () => {
  it("hint the table in FROM, on the transaction's connection", async () => {
    const { table, adapter, selects } = bind();
    await adapter.withTransaction(async () => {
      await table.findOne({ filter: { id: 1 }, controls: {} }, { lock: "update" });
      await table.findMany(
        { filter: {}, controls: { $sort: { id: 1 }, $limit: 2 } },
        { lock: "share", wait: "skipLocked" },
      );
      await table.findById(1, { lock: "update", wait: "nowait" });
    });
    expect(selects()).toEqual([
      [
        "tx",
        `SELECT * FROM "lk_items" WITH (XLOCK, ROWLOCK) WHERE "id" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      ],
      [
        "tx",
        `SELECT * FROM "lk_items" WITH (REPEATABLEREAD, ROWLOCK, READPAST) WHERE 1=1 ORDER BY "id" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      ],
      [
        "tx",
        `SELECT * FROM "lk_items" WITH (XLOCK, ROWLOCK, NOWAIT) WHERE "id" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      ],
    ]);
  });

  it("a plain read has no hint", async () => {
    const { table, selects } = bind();
    await table.findOne({ filter: { id: 1 }, controls: {} });
    expect(selects()[0]![1]).not.toMatch(/WITH \(/);
  });

  it("skipLocked is refused in a SERIALIZABLE transaction, before any statement", async () => {
    const { table, adapter, selects } = bind();
    const error = await caught(
      adapter.withTransaction(
        () => table.findMany({ filter: {}, controls: {} }, { lock: "update", wait: "skipLocked" }),
        { isolation: "serializable" },
      ),
    );
    expect(error.code).toBe("LOCK_NOT_SUPPORTED");
    expect(error.errors[0]).toMatchObject({ path: "wait" });
    expect(error.message).toMatch(/serializable/);
    expect(selects()).toEqual([]);
  });

  it("skipLocked runs at READ COMMITTED and REPEATABLE READ; block / nowait at SERIALIZABLE", async () => {
    const { table, adapter, selects } = bind();
    const read = (wait: "skipLocked" | "nowait" | "block", isolation: TDbIsolationLevel) =>
      adapter.withTransaction(
        () => table.findMany({ filter: {}, controls: {} }, { lock: "update", wait }),
        { isolation },
      );
    await read("skipLocked", "read committed");
    await read("skipLocked", "repeatable read");
    await read("nowait", "serializable");
    await read("block", "serializable");
    expect(selects().map(([, sql]) => sql!.match(/WITH \([^)]*\)/)![0])).toEqual([
      "WITH (XLOCK, ROWLOCK, READPAST)",
      "WITH (XLOCK, ROWLOCK, READPAST)",
      "WITH (XLOCK, ROWLOCK, NOWAIT)",
      "WITH (XLOCK, ROWLOCK)",
    ]);
  });

  it("maps a lock timeout (1222, NOWAIT) / deadlock (1205) on a read to the retryable errors", async () => {
    for (const [n, code] of [
      [1222, "LOCK_TIMEOUT"],
      [1205, "DEADLOCK"],
    ] as const) {
      const { table, adapter, driver } = bind();
      const begin = driver.begin.bind(driver);
      driver.begin = async (isolation) => {
        const tx = await begin(isolation);
        return {
          ...tx,
          all: async () => {
            throw serverError(n, "Lock request time out period exceeded.");
          },
        } as TMssqlTransaction;
      };
      const error = await caught(
        adapter.withTransaction(() =>
          table.findOne({ filter: { id: 1 }, controls: {} }, { lock: "update", wait: "nowait" }),
        ),
      );
      expect(error).toMatchObject({ code, retryable: true });
    }
  });
});

/** `LkTagged` over a mock whose reads answer rows 1 (`tags` `["a"]`) and 2 (`[]`). */
function bindTagged() {
  const bound = bindTable(fx.LkTagged, {
    all: [
      [
        `"tags"`,
        [
          { id: 1, tags: '["a"]' },
          { id: 2, tags: "[]" },
        ],
      ],
      [`SELECT "id" FROM`, [{ id: 1 }, { id: 2 }]],
      [`FROM "lk_tagged"`, [{ id: 1, name: "n", tags: '["a"]' }]],
    ],
  });
  const shape = () => bound.driver.calls.map((c) => [c.via, c.method, c.sql, c.params]);
  return { ...bound, shape };
}

describe("array operators read the rows they change with an update lock", () => {
  it("updateOne: the row read under XLOCK, then written, in one transaction", async () => {
    const { table, driver, shape } = bindTagged();
    await table.updateOne({ id: 1, tags: { $insert: ["x"] } } as any);
    expect(driver.begun).toEqual([undefined]);
    expect(driver.commits()).toBe(1);
    const statements = shape();
    expect(statements.every(([via]) => via === "tx")).toBe(true);
    expect(statements.map(([, method, sql]) => [method, sql])).toEqual([
      [
        "all",
        `SELECT * FROM "lk_tagged" WITH (XLOCK, ROWLOCK) WHERE "id" = ? ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      ],
      ["run", `UPDATE "lk_tagged" SET "tags" = ? WHERE "id" = ?`],
    ]);
    expect(statements.at(-1)).toEqual([
      "tx",
      "run",
      `UPDATE "lk_tagged" SET "tags" = ? WHERE "id" = ?`,
      ['["a","x"]', 1],
    ]);
  });

  it("updateMany: the keys and then the arrays read under XLOCK, each row written by its key", async () => {
    const { table, driver, shape } = bindTagged();
    const result = await table.updateMany(
      { name: "n" } as any,
      {
        tags: { $insert: ["x"] },
      } as any,
    );
    expect(result).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect(driver.commits()).toBe(1);
    const statements = shape();
    expect(statements.every(([via]) => via === "tx")).toBe(true);
    const reads = statements.filter(([, method]) => method === "all").map(([, , sql]) => sql);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toBe(
      `SELECT "id" FROM "lk_tagged" WITH (XLOCK, ROWLOCK) WHERE "name" = ? ORDER BY "id" ASC`,
    );
    expect(reads[1]).toMatch(/^SELECT .*"tags".* FROM "lk_tagged" WITH \(XLOCK, ROWLOCK\) WHERE/);
    expect(
      statements.filter(([, method]) => method === "run").map(([, , sql, p]) => [sql, p]),
    ).toEqual([
      [`UPDATE "lk_tagged" SET "tags" = ? WHERE "id" = ?`, ['["a","x"]', 1]],
      [`UPDATE "lk_tagged" SET "tags" = ? WHERE "id" = ?`, ['["x"]', 2]],
    ]);
  });
});

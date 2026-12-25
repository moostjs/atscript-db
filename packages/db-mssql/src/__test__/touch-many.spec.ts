import { describe, it, expect, beforeAll } from "vite-plus/test";

import { MSSQL_MAX_PARAMS } from "../driver/params";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";

/**
 * `touchMany` on SQL Server: the core counts the `{ key, version }` pairs,
 * then runs `updateMany` with an empty patch per 500 keys in one
 * transaction, which renders the version bump alone.
 */

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/touch-many.as");
});

const keys = [
  { id: 1, version: 4 },
  { id: 2, version: 0 },
];

/** `n` keys of `tm_quads` at version 0. */
const quads = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ a: i, b: i, c: i, d: i, version: 0 }));

function setup(count: number, written = 2) {
  const { driver, table } = bindTable(fx.TmItem, {
    all: [["COUNT_BIG", [{ cnt: count }]]],
    run: () => ({ affectedRows: written }),
  });
  const updates = () => driver.calls.filter((c) => c.sql.startsWith("UPDATE"));
  return { driver, table: table as any, updates };
}

describe("MssqlAdapter touchMany", () => {
  it("counts the pairs, then ONE `SET version = version + 1` over the same predicate in a transaction", async () => {
    const { driver, table, updates } = setup(2);
    expect(await table.touchMany(keys)).toEqual({ matchedCount: 2, modifiedCount: 2 });
    const where = `WHERE ("id" = ? AND "version" = ? OR "id" = ? AND "version" = ?)`;
    const count = driver.calls.find((c) => c.sql.includes("COUNT_BIG"))!;
    expect(count.sql).toBe(`SELECT COUNT_BIG(*) AS "cnt" FROM "tm_items" ${where}`);
    expect(count.params).toEqual([1, 4, 2, 0]);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.sql).toBe(`UPDATE "tm_items" SET "version" = "version" + 1 ${where}`);
    expect(updates()[0]!.params).toEqual([1, 4, 2, 0]);
    expect(updates()[0]!.via).toBe("tx");
    expect(driver.commits()).toBe(1);
  });

  it("a short count → CAS_MISMATCH: no UPDATE, no transaction", async () => {
    const { driver, table, updates } = setup(1);
    expect((await caught(table.touchMany(keys))).code).toBe("CAS_MISMATCH");
    expect(updates()).toHaveLength(0);
    expect(driver.begun).toHaveLength(0);
  });

  it("a key of four columns: 419 keys fit SQL Server's parameter cap, 420 are refused (INVALID_QUERY)", async () => {
    const tooMany = serverError(
      8003,
      "The incoming request has too many parameters. The server supports a maximum of 2100 parameters.",
    );
    const bind = () =>
      bindTable(fx.TmQuad, {
        // the server's answer: 8003 past 2,098 values, else every pair matches
        answer: (sql, params = []) => {
          if (params.length > MSSQL_MAX_PARAMS) throw tooMany;
          return sql.includes("COUNT_BIG") ? [{ cnt: params.length / 5 }] : undefined;
        },
        run: (_sql, params = []) => ({ affectedRows: params.length / 5 }),
      }).table as any;
    expect(await bind().touchMany(quads(419))).toEqual({
      matchedCount: 419,
      modifiedCount: 419,
    });
    const error = await caught(bind().touchMany(quads(420)));
    expect(error.code).toBe("INVALID_QUERY");
    expect(error.message).toContain("2,100 parameters");
  });

  it("fewer rows written than counted → CAS_MISMATCH and ROLLBACK", async () => {
    const { driver, table } = setup(2, 1);
    expect((await caught(table.touchMany(keys))).code).toBe("CAS_MISMATCH");
    expect(driver.rollbacks()).toBe(1);
  });
});

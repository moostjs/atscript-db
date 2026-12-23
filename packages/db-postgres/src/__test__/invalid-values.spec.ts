import { AtscriptDbTable } from "@atscript/db";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { PostgresAdapter } from "../postgres-adapter";
import type { TPgConnection } from "../types";
import { createMockDriver, prepareFixtures } from "./test-utils";

// A value of the request the server refuses is the request's fault: every read
// and write rejects with INVALID_QUERY, never with the raw driver error. The
// SQLSTATEs are the ones PostgreSQL sends (`invalid-values.live.spec.ts`).

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/search-select.as");
});

const VEC = Array.from({ length: 256 }, () => 1);

async function tableOf(type: unknown, overrides?: Parameters<typeof createMockDriver>[0]) {
  const driver = createMockDriver(overrides);
  const table = new AtscriptDbTable(type as never, new PostgresAdapter(driver)) as any;
  await table.ensureTable();
  driver.calls.length = 0;
  return { driver, table };
}

/** A table whose data statements all fail with `error`. */
async function failing(type: unknown, code: string, message: string) {
  const made = await tableOf(type);
  const fail = async () => {
    throw Object.assign(new Error(message), { code });
  };
  Object.assign(made.driver, { all: fail, get: fail, run: fail });
  return made.table;
}

describe("[postgres] a value the server refuses is INVALID_QUERY", () => {
  const filter = { title: { $regex: "(" } };

  it.each<[string, (table: any) => Promise<unknown>]>([
    ["findMany", (t) => t.findMany({ filter })],
    ["count", (t) => t.count({ filter })],
    [
      "aggregate",
      (t) => t.aggregate({ filter, controls: { $groupBy: ["title"], $select: ["title"] } }),
    ],
    ["vectorSearch", (t) => t.vectorSearch(VEC, { filter })],
    ["vectorSearchWithCount", (t) => t.vectorSearchWithCount(VEC, { filter })],
    ["updateMany", (t) => t.updateMany(filter, { title: "x" })],
    ["deleteMany", (t) => t.deleteMany(filter)],
  ])("a $regex pattern it cannot compile: %s", async (_, run) => {
    const message = "invalid regular expression: parentheses () not balanced";
    const table = await failing(fx.SsDoc, "2201B", message);
    await expect(run(table)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "", message: `Invalid pattern ($regex): ${message}` }],
    });
  });

  it.each([
    ["22001", "value too long for type character varying(5)", "Value too long: "],
    ["22021", 'invalid byte sequence for encoding "UTF8": 0x00', "Invalid text: "],
    ["22000", "expected 3 dimensions, not 4", "Invalid vector: "],
    ["22000", "vector must have at least 1 dimension", "Invalid vector: "],
  ])("a write of a value it cannot store: %s, %s", async (code, message, prefix) => {
    const table = await failing(fx.SsDoc, code, message);
    await expect(table.updateMany({ id: "a" }, { title: "b" })).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "", message: prefix + message }],
    });
  });

  it("a search's vector of another length is the server's own mistake: the error stays as it is", async () => {
    const message = "expected 3 dimensions, not 4";
    const table = await failing(fx.SsDoc, "22000", message);
    await expect(table.vectorSearch(VEC, { filter: {} })).rejects.toMatchObject({
      code: "22000",
      message,
    });
  });
});

describe("[postgres] a page and its count", () => {
  /** How many statements of `run` were in flight at once. */
  async function inFlight(inTransaction: boolean, run: (table: any) => Promise<unknown>) {
    const { driver, table } = await tableOf(fx.SsDoc);
    let open = 0;
    let most = 0;
    const slow =
      <T>(result: T) =>
      async () => {
        most = Math.max(most, ++open);
        await new Promise((resolve) => setTimeout(resolve, 5));
        open--;
        return result;
      };
    const reads = { all: slow([]), get: slow({ cnt: "7" }) } as unknown as TPgConnection;
    Object.assign(driver, reads);
    const getConnection = driver.getConnection.bind(driver);
    driver.getConnection = async () => ({ ...(await getConnection()), ...reads });
    const result = await (inTransaction
      ? table.dbAdapter.withTransaction(() => run(table))
      : run(table));
    expect(result).toEqual({ data: [], count: 7 });
    return most;
  }

  it("run one after the other in a transaction, at once on the pool", async () => {
    const run = (t: any) => t.vectorSearchWithCount(VEC, {});
    expect(await inFlight(true, run)).toBe(1);
    expect(await inFlight(false, run)).toBe(2);
  });
});

describe("[postgres] $limit: 0 of a vector search", () => {
  it.each([
    [0, 0],
    [undefined, 20],
  ])("$limit: %s asks for %s rows; the count is a statement of its own", async ($limit, rows) => {
    const { driver, table } = await tableOf(fx.SsDoc, { getResult: { cnt: "7" } });
    const controls = $limit === undefined ? {} : { $limit };
    expect(await table.vectorSearchWithCount(VEC, { controls })).toEqual({ data: [], count: 7 });
    const page = driver.calls.find((c) => c.sql.includes("LIMIT $"))!;
    expect(page.params!.at(-1)).toBe(rows);
  });
});

describe("[postgres] isVectorSearchable", () => {
  it("is true in a process that never synced the table, until the server says otherwise", async () => {
    const driver = createMockDriver({
      execError: (sql) => (sql.includes("EXTENSION") ? new Error("no pgvector") : undefined),
    });
    const table = new AtscriptDbTable(fx.SsDoc as never, new PostgresAdapter(driver)) as any;
    void table.fieldDescriptors;
    expect(table.isVectorSearchable()).toBe(true);
    await expect(table.vectorSearch(VEC, {})).rejects.toThrow("requires the pgvector extension");
    expect(table.isVectorSearchable()).toBe(false);
  });
});

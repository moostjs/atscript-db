import { AtscriptDbTable } from "@atscript/db";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// A value of the request the server refuses is the request's fault: every read
// and write rejects with INVALID_QUERY, never with the raw driver error. The
// errnos are the ones a MySQL 8 server sends (`invalid-values.live.spec.ts`).

let docs: Record<string, any>;
let items: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  docs = await import("./fixtures/search-select.as");
  items = await import("./fixtures/constraint-errors.as");
});

const VEC = Array.from({ length: 256 }, () => 1);
const driverError = (errno: number, code: string, sqlMessage: string) =>
  Object.assign(new Error(sqlMessage), { errno, code, sqlMessage });

/** A table whose data statements all fail with `error` (its probes and DDL do not). */
async function failing(type: unknown, error: Error) {
  const driver = createMockDriver({ get: [["VERSION()", { v: "9.1.0" }]] });
  const adapter = new MysqlAdapter(driver);
  const table = new AtscriptDbTable(type as never, adapter) as any;
  await table.ensureTable();
  const fail = async () => {
    throw error;
  };
  Object.assign(driver, { all: fail, get: fail, run: fail });
  return { table, adapter };
}

const badRegex = driverError(
  3691,
  "ER_REGEXP_MISMATCHED_PAREN",
  "Mismatched parenthesis in regular expression.",
);
const invalidPattern = {
  code: "INVALID_QUERY",
  errors: [
    {
      path: "",
      message: "Invalid pattern ($regex): Mismatched parenthesis in regular expression.",
    },
  ],
};
const filter = { title: { $regex: "(" } };

describe("[mysql] a value the server refuses is INVALID_QUERY", () => {
  it.each<[string, (table: any, adapter: MysqlAdapter) => Promise<unknown>]>([
    ["findMany", (t) => t.findMany({ filter })],
    ["findOne", (t) => t.findOne({ filter })],
    ["count", (t) => t.count({ filter })],
    ["findManyWithCount", (t) => t.findManyWithCount({ filter })],
    [
      "aggregate",
      (t) => t.aggregate({ filter, controls: { $groupBy: ["title"], $select: ["title"] } }),
    ],
    [
      "findManyPerPartition",
      (_, a) => a.findManyPerPartition({ filter, controls: { $limit: 2 } }, ["title"]),
    ],
    ["vectorSearch", (t) => t.vectorSearch(VEC, { filter })],
    ["vectorSearchWithCount", (t) => t.vectorSearchWithCount(VEC, { filter })],
    ["updateMany", (t) => t.updateMany(filter, { title: "x" })],
    ["deleteMany", (t) => t.deleteMany(filter)],
  ])("a $regex pattern it cannot compile: %s", async (_, run) => {
    const { table, adapter } = await failing(docs.SsDoc, badRegex);
    await expect(run(table, adapter)).rejects.toMatchObject(invalidPattern);
  });

  it.each(["geoSearch", "geoSearchWithCount"])(
    "a $regex pattern it cannot compile: %s",
    async (method) => {
      const { table } = await failing(docs.SsPlace, badRegex);
      await expect(
        table[method]([0, 0], { filter: { name: { $regex: "(" } } }),
      ).rejects.toMatchObject(invalidPattern);
    },
  );

  it.each([
    [
      driverError(1406, "ER_DATA_TOO_LONG", "Data too long for column 'code' at row 1"),
      "Value too long: Data too long for column 'code' at row 1",
    ],
    [
      driverError(1264, "ER_WARN_DATA_OUT_OF_RANGE", "Out of range value for column 'n' at row 1"),
      "Numeric value out of range",
    ],
    [
      driverError(1690, "ER_DATA_OUT_OF_RANGE", "BIGINT value is out of range"),
      "Numeric value out of range",
    ],
    [
      driverError(1292, "ER_TRUNCATED_WRONG_VALUE", "Incorrect datetime value: 'x' for column 'a'"),
      "Invalid date or time: Incorrect datetime value: 'x' for column 'a'",
    ],
    [
      driverError(1525, "ER_WRONG_VALUE", "Incorrect TIMESTAMP value: 'x'"),
      "Invalid date or time: Incorrect TIMESTAMP value: 'x'",
    ],
  ])("a write of a value its column cannot hold: %s", async (error, message) => {
    const { table } = await failing(items.CeItem, error);
    await expect(table.updateMany({ code: "a" }, { code: "b" })).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "", message }],
    });
  });

  it("other driver errors pass as they are", async () => {
    const raw = driverError(1146, "ER_NO_SUCH_TABLE", "no such table");
    const { table } = await failing(docs.SsDoc, raw);
    await expect(table.count({ filter })).rejects.toBe(raw);
  });
});

describe("[mysql] $limit: 0 of a vector search", () => {
  it.each([
    [0, 0],
    [undefined, 20],
  ])("$limit: %s asks for %s rows; the count is a statement of its own", async ($limit, rows) => {
    const driver = createMockDriver({
      get: [
        ["VERSION()", { v: "9.1.0" }],
        ["COUNT(*)", { cnt: 7 }],
      ],
    });
    const table = new AtscriptDbTable(docs.SsDoc as never, new MysqlAdapter(driver)) as any;
    await table.ensureTable();
    const controls = $limit === undefined ? {} : { $limit };
    expect(await table.vectorSearchWithCount(VEC, { controls })).toEqual({ data: [], count: 7 });
    const page = driver.calls.find((c) => c.sql.includes("LIMIT ?"))!;
    expect(page.params!.at(-1)).toBe(rows);
  });
});

describe("[mysql] isVectorSearchable", () => {
  // MariaDB counts its versions past 9 and has other vector functions
  it.each(["8.0.36", "11.8.2-MariaDB-log"])(
    "is true in a process that never synced the table, until the server (%s) says otherwise",
    async (v) => {
      const driver = createMockDriver({ get: [["VERSION()", { v }]] });
      const table = new AtscriptDbTable(docs.SsDoc as never, new MysqlAdapter(driver)) as any;
      void table.fieldDescriptors;
      expect(table.isVectorSearchable()).toBe(true);
      await expect(table.vectorSearch(VEC, {})).rejects.toMatchObject({
        code: "NOT_SUPPORTED",
        errors: [{ path: "$vector", message: "Vector search requires MySQL 9.0+" }],
      });
      expect(table.isVectorSearchable()).toBe(false);
    },
  );
});

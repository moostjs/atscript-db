import { describe, it, expect } from "vite-plus/test";

import { buildInsert, buildInsertMany, chunkInsertRows, InsertSqlCache } from "../sql-builder";
import { tsql } from "./tsql-dialect";

/**
 * INSERT on a T-SQL dialect: the `output` clause renders between the column
 * list and `VALUES` / `DEFAULT VALUES`, and `chunkInsertRows` caps the rows
 * of one VALUES list.
 */

const OUTPUT = 'OUTPUT INSERTED."id"';

describe("INSERT … OUTPUT", () => {
  it("buildInsert places the clause before VALUES", () => {
    expect(buildInsert(tsql, "users", { name: "Ann", age: 30 }, OUTPUT)).toEqual({
      sql: 'INSERT INTO "users" ("name", "age") OUTPUT INSERTED."id" VALUES (?, ?)',
      params: ["Ann", 30],
    });
  });

  it("an empty row places it before DEFAULT VALUES", () => {
    expect(buildInsert(tsql, "users", {}, OUTPUT).sql).toBe(
      'INSERT INTO "users" OUTPUT INSERTED."id" DEFAULT VALUES',
    );
  });

  it("buildInsertMany places it before the VALUES list", () => {
    const r = buildInsertMany(
      tsql,
      "users",
      [{ name: "Ann" }, { name: "Bob", age: 2 }],
      undefined,
      OUTPUT,
    );
    expect(r).toEqual({
      sql: 'INSERT INTO "users" ("name", "age") OUTPUT INSERTED."id" VALUES (?, DEFAULT), (?, ?)',
      params: ["Ann", "Bob", 2],
    });
  });

  it("InsertSqlCache keeps a statement per output clause", () => {
    const cache = new InsertSqlCache(tsql);
    expect(cache.build("users", { name: "Ann" }, OUTPUT).sql).toBe(
      'INSERT INTO "users" ("name") OUTPUT INSERTED."id" VALUES (?)',
    );
    expect(cache.build("users", { name: "Bob" }).sql).toBe(
      'INSERT INTO "users" ("name") VALUES (?)',
    );
    expect(cache.build("users", { name: "Cid" }, OUTPUT)).toEqual({
      sql: 'INSERT INTO "users" ("name") OUTPUT INSERTED."id" VALUES (?)',
      params: ["Cid"],
    });
    expect(cache.buildMany("users", [{ name: "Dan" }], ["name"], OUTPUT).sql).toBe(
      'INSERT INTO "users" ("name") OUTPUT INSERTED."id" VALUES (?)',
    );
    expect(cache.buildMany("users", [{ name: "Eve" }, { name: "Fay" }], ["name"], OUTPUT).sql).toBe(
      'INSERT INTO "users" ("name") OUTPUT INSERTED."id" VALUES (?), (?)',
    );
  });
});

describe("chunkInsertRows — maxRows", () => {
  it("caps the rows of a batch below the parameter budget", () => {
    const rows = Array.from({ length: 2500 }, (_, i) => ({ id: i }));
    const { columns, batches } = chunkInsertRows(rows, 2000, 1000);
    expect(columns).toEqual(["id"]);
    expect(batches.map((b) => b.length)).toEqual([1000, 1000, 500]);
    expect(batches.flat()).toEqual(rows);
  });

  it("the parameter budget still applies under the row cap", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ a: i, b: i, c: i }));
    const { batches } = chunkInsertRows(rows, 2000, 1000);
    // 2000 params / 3 columns = 666 rows
    expect(batches.map((b) => b.length)).toEqual([666, 334]);
  });

  it("rows without columns are capped too", () => {
    const { batches } = chunkInsertRows([{}, {}, {}], 2000, 2);
    expect(batches.map((b) => b.length)).toEqual([2, 1]);
  });
});

import { DatabaseSync } from "node:sqlite";
import { DbSpace } from "@atscript/db";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import type { TSqliteDriver } from "../types";
import { caught, prepareFixtures } from "./test-utils";

// A trigger or CHECK of the database that refuses a write is a
// `DbError("RULE_VIOLATION")` with the text of the database, on both drivers:
// better-sqlite3 names the extended code (`code`), node:sqlite numbers it
// (`errcode`).

/** A minimal node:sqlite driver. */
class NodeDriver implements TSqliteDriver {
  private readonly db = new DatabaseSync(":memory:");
  constructor() {
    this.db.exec("PRAGMA foreign_keys = ON");
  }
  run(sql: string, params: unknown[] = []) {
    const { changes, lastInsertRowid } = this.db.prepare(sql).run(...(params as never[]));
    return { changes: Number(changes), lastInsertRowid };
  }
  all<T>(sql: string, params: unknown[] = []) {
    return this.db.prepare(sql).all(...(params as never[])) as T[];
  }
  get<T>(sql: string, params: unknown[] = []) {
    return (this.db.prepare(sql).get(...(params as never[])) ?? null) as T | null;
  }
  exec(sql: string) {
    this.db.exec(sql);
  }
  close() {
    this.db.close();
  }
}

const RULES = `
  CREATE TABLE ce_households (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL CHECK (name <> 'none') CONSTRAINT short_name CHECK (length(name) < 9)
  );
  CREATE TRIGGER keep BEFORE DELETE ON ce_households BEGIN SELECT RAISE(ABORT, 'rows stay'); END;
  CREATE TRIGGER fixed BEFORE UPDATE ON ce_households WHEN old.id = 1
    BEGIN SELECT RAISE(FAIL, 'row 1 is fixed'); END;
  CREATE TRIGGER closed BEFORE INSERT ON ce_households WHEN new.name = 'closed'
    BEGIN SELECT RAISE(ROLLBACK, 'closed'); END;
`;

let fx: Record<string, any>;
let driver: TSqliteDriver;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/constraint-errors.as");
});
afterEach(() => driver.close());

describe.each([
  ["better-sqlite3", () => new BetterSqlite3Driver(":memory:")],
  ["node:sqlite", () => new NodeDriver()],
] as const)("[sqlite, %s] RULE_VIOLATION", (_name, create) => {
  async function table(): Promise<any> {
    driver = create();
    driver.exec(RULES);
    const households = new DbSpace(() => new SqliteAdapter(driver)).getTable(fx.CeHousehold) as any;
    await households.insertMany([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    return households;
  }

  it("a named CHECK: the text and the name", async () => {
    const t = await table();
    for (const write of [
      () => t.insertOne({ id: 3, name: "much too long" }),
      () => t.updateOne({ id: 2, name: "much too long" }),
      () => t.updateMany({ id: 2 }, { name: "much too long" }),
    ]) {
      const error = await caught(write());
      const message = "CHECK constraint failed: short_name";
      expect(error).toMatchObject({ code: "RULE_VIOLATION", message, retryable: false });
      expect(error.errors).toEqual([{ path: "", message, params: { constraint: "short_name" } }]);
      expect(error.cause).toMatchObject({ message });
    }
  });

  it("a CHECK without a name: its text only", async () => {
    const error = await caught((await table()).insertOne({ id: 3, name: "none" }));
    expect(error.code).toBe("RULE_VIOLATION");
    expect(error.errors).toEqual([
      { path: "", message: "CHECK constraint failed: name <> 'none'" },
    ]);
  });

  it("a trigger: the text it raised", async () => {
    const t = await table();
    for (const [write, message] of [
      [() => t.deleteOne(1), "rows stay"],
      [() => t.deleteMany({ id: 1 }), "rows stay"],
      [() => t.updateOne({ id: 1, name: "x" }), "row 1 is fixed"],
      [() => t.replaceOne({ id: 1, name: "x" }), "row 1 is fixed"],
    ] as const) {
      const error = await caught(write());
      expect(error).toMatchObject({ code: "RULE_VIOLATION", message });
      expect(error.errors).toEqual([{ path: "", message }]);
    }
  });

  it("undoes the transaction, also one the trigger ended itself, and goes on", async () => {
    const t = await table();
    for (const name of ["none", "closed"]) {
      const error = await caught(
        t.getAdapter().withTransaction(async () => {
          await t.insertOne({ id: 5, name: "c" });
          await t.insertOne({ id: 6, name });
        }),
      );
      expect(error.code).toBe("RULE_VIOLATION");
      expect(await t.count({ filter: {} })).toBe(2);
    }
    await t.getAdapter().withTransaction(() => t.insertOne({ id: 5, name: "c" }));
    expect(await t.count({ filter: {} })).toBe(3);
  });

  it("a foreign key a RESTRICT refuses stays a CONFLICT", async () => {
    driver = create();
    const space = new DbSpace(() => new SqliteAdapter(driver));
    const of = (type: unknown) => space.getTable(type as never) as any;
    for (const type of [fx.CeHousehold, fx.CePerson, fx.CeItem]) await of(type).ensureTable();
    await of(fx.CeHousehold).insertOne({ id: 1, name: "h" });
    await of(fx.CeItem).insertOne({ id: 1, householdId: 1, name: "salt", code: "A" });
    expect(await caught(of(fx.CeHousehold).deleteOne(1))).toMatchObject({ code: "CONFLICT" });
  });
});

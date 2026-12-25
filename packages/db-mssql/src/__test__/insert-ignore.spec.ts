import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbError, isRetryableDbError } from "@atscript/db";

import { buildWhere } from "../filter-builder";
import { collisions, ignoreGroup, lockFilters, pkOrder, storedKeyFilters } from "../insert-ignore";
import type { TIgnoreRunner } from "../insert-ignore";
import { MSSQL_MAX_PARAMS } from "../driver/params";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";
import type { CapturedCall } from "./test-utils";

/**
 * Conflict-ignoring insert on SQL Server (MySQL's algorithm, `insert-ignore.ts`):
 * one optimistic multi-row INSERT per group (an all-new batch is ONE
 * statement); on 2627 / 2601 one stored-key SELECT skips the known
 * duplicates and the survivors go in as one INSERT; only a race halves them.
 * Inside a caller's transaction the SELECT runs first. Statement shapes over
 * a recording driver.
 */

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/insert-ignore.as");
});

const item = (id: number, sku: string) => ({ id, sku, qty: 0 });
const pkDup = (key: unknown) =>
  serverError(
    2627,
    `Violation of PRIMARY KEY constraint 'PK__ig_items'. Cannot insert duplicate key in object 'dbo.ig_items'. The duplicate key value is (${String(key)}).`,
  );
const skuDup = (sku: unknown) =>
  serverError(
    2601,
    `Cannot insert duplicate key row in object 'dbo.ig_items' with unique index 'sku_idx'. The duplicate key value is (${String(sku)}).`,
  );

/** The rows a multi-row `INSERT INTO t (cols) VALUES (?, …), …` binds. */
function insertedRows(sql: string, params: unknown[] = []): Array<Record<string, unknown>> {
  const columns = /\(([^)]*)\) VALUES/
    .exec(sql)![1]!
    .split(", ")
    .map((c) => c.replace(/"/g, ""));
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < params.length; i += columns.length) {
    rows.push(Object.fromEntries(columns.map((c, j) => [c, params[i + j]])));
  }
  return rows;
}

/**
 * A fake `ig_items`: an INSERT fails as SQL Server's does (2627 on a stored
 * id, 2601 on a stored sku; nothing of the statement written); a SELECT
 * answers the stored rows whose id or sku is bound (OPENJSON lists read).
 * `hidden` skus collide but no SELECT sees them (another transaction's
 * uncommitted row, a value equal under the collation).
 */
function fakeItems(initial: Array<{ id: number; sku: string }> = [], hidden: string[] = []) {
  const stored = new Map(initial.map((r) => [r.id, r.sku]));
  const run = (sql: string, params?: unknown[]) => {
    if (!sql.startsWith("INSERT")) return undefined;
    const rows = insertedRows(sql, params);
    const skus = new Set([...stored.values(), ...hidden]);
    for (const row of rows) {
      if (stored.has(row.id as number)) throw pkDup(row.id);
      if (skus.has(row.sku as string)) throw skuDup(row.sku);
    }
    for (const row of rows) stored.set(row.id as number, row.sku as string);
    return { affectedRows: rows.length };
  };
  const answer = (sql: string, params: unknown[] = []) => {
    if (!sql.startsWith("SELECT")) return undefined;
    const values = new Set(
      params.flatMap((p) => (typeof p === "string" && p.startsWith("[") ? JSON.parse(p) : [p])),
    );
    return [...stored]
      .filter(([id, sku]) => values.has(id) || values.has(sku))
      .map(([id, sku]) => ({ id, sku, pairA: null, pairB: null }));
  };
  return { stored, run, answer };
}

function setup(initial: Array<{ id: number; sku: string }> = [], hidden: string[] = []) {
  const fake = fakeItems(initial, hidden);
  const { driver, table } = bindTable(fx.IgItem, { run: fake.run, answer: fake.answer });
  const statements = () => driver.calls.filter((c) => /^(INSERT|SELECT|UPDATE|DELETE)/.test(c.sql));
  const inserts = () => statements().filter((c) => c.sql.startsWith("INSERT"));
  const selects = () => statements().filter((c) => c.sql.startsWith("SELECT"));
  return { fake, driver, table: table as any, statements, inserts, selects };
}

/** Each call's first word; an insert reading its generated keys back (`DECLARE @keys …; INSERT …`) is an INSERT. */
const kinds = (calls: CapturedCall[]) =>
  calls.map((c) => c.sql.replace(/^DECLARE @keys TABLE .*?\); (?=INSERT)/, "").split(" ")[0]);
const ids = (call: CapturedCall) => insertedRows(call.sql, call.params).map((r) => r.id);
const ignore = { onConflict: "ignore" } as const;

describe("MssqlAdapter insertManyIgnore, standalone", () => {
  it("an all-new batch is ONE multi-row INSERT, no SELECT", async () => {
    const { table, statements } = setup();
    const result = await table.insertMany([item(1, "a"), item(2, "b"), item(3, "c")], ignore);
    expect(result).toEqual({
      insertedCount: 3,
      insertedIds: [1, 2, 3],
      inserted: [0, 1, 2],
      conflicts: [],
    });
    expect(statements()).toHaveLength(1);
    expect(statements()[0]!.sql).toBe(
      `INSERT INTO "ig_items" ("id", "sku", "qty") VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)`,
    );
  });

  it("a few duplicates among many rows: failed INSERT + SELECT + survivor INSERT", async () => {
    const { table, statements } = setup([
      { id: 1000, sku: "s10" },
      { id: 1001, sku: "s40" },
    ]);
    const rows = Array.from({ length: 64 }, (_, i) => item(i + 1, `s${i}`));
    const result = await table.insertMany(rows, ignore);
    expect(result.conflicts).toEqual([10, 40]);
    expect(result.insertedCount).toBe(62);
    expect(kinds(statements())).toEqual(["INSERT", "SELECT", "INSERT"]);
  });

  it("the stored-key SELECT names every unique column: one UNION ALL branch per key set, IN lists, READCOMMITTED", async () => {
    const { table, selects } = setup([{ id: 99, sku: "b" }]);
    const result = await table.insertMany([item(1, "a"), item(2, "b"), item(3, "c")], ignore);
    expect(result).toMatchObject({ insertedIds: [1, 3], conflicts: [1] });
    expect(selects()).toHaveLength(1);
    expect(selects()[0]!.sql).toBe(
      `SELECT "id", "sku", "pairA", "pairB" FROM "ig_items" WITH (READCOMMITTED) WHERE "id" IN (?, ?, ?) UNION ALL ` +
        `SELECT "id", "sku", "pairA", "pairB" FROM "ig_items" WITH (READCOMMITTED) WHERE "sku" IN (?, ?, ?)`,
    );
    expect(selects()[0]!.params).toEqual([1, 2, 3, "a", "b", "c"]);
  });

  it("an all-conflict batch", async () => {
    const { table } = setup([
      { id: 1, sku: "a" },
      { id: 2, sku: "b" },
    ]);
    const result = await table.insertMany([item(1, "x"), item(5, "b")], ignore);
    expect(result).toEqual({ insertedCount: 0, insertedIds: [], inserted: [], conflicts: [0, 1] });
  });

  it("nothing found stored (a race, a value equal under the collation): the batch is halved in input order", async () => {
    const { table, inserts, statements } = setup([], ["b"]);
    const result = await table.insertMany([item(1, "a"), item(2, "b"), item(3, "c")], ignore);
    expect(result).toEqual({
      insertedCount: 2,
      insertedIds: [1, 3],
      inserted: [0, 2],
      conflicts: [1],
    });
    // [a b c] fails, SELECT (nothing), [a] ok, [b c] fails, [b] fails, [c] ok
    expect(inserts().map(ids)).toEqual([[1, 2, 3], [1], [2, 3], [2], [3]]);
    expect(statements()).toHaveLength(6);
  });

  it("dense duplicates: per chunk at most a failed INSERT, a SELECT and a survivor INSERT", async () => {
    // 3,000 stored odd ids among 20,000 rows; a chunk is 699 rows (2,098 params / 3 columns)
    const stored = Array.from({ length: 3000 }, (_, i) => ({ id: 2 * i + 1, sku: `old${i}` }));
    const { table, statements, selects } = setup(stored);
    const rows = Array.from({ length: 20_000 }, (_, i) => item(i + 1, `n${i + 1}`));
    const result = await table.insertMany(rows, ignore);
    expect(result.conflicts).toHaveLength(3000);
    expect(result.conflicts.every((i: number) => i % 2 === 0 && i < 6000)).toBe(true);
    expect(result.insertedCount).toBe(17_000);
    // 29 chunks; the 9 holding stored ids take 3 statements, the 20 others one
    expect(statements()).toHaveLength(9 * 3 + 20);
    // a key list past 200 values is one OPENJSON parameter
    expect(selects()[0]!.sql).toBe(
      `SELECT "id", "sku", "pairA", "pairB" FROM "ig_items" WITH (READCOMMITTED) WHERE "id" IN (SELECT value FROM OPENJSON(?)) UNION ALL ` +
        `SELECT "id", "sku", "pairA", "pairB" FROM "ig_items" WITH (READCOMMITTED) WHERE "sku" IN (SELECT value FROM OPENJSON(?))`,
    );
    expect(selects().every((c) => (c.params?.length ?? 0) === 2)).toBe(true);
  });

  it("a NOT NULL violation is not swallowed (nothing is skipped but uniqueness conflicts)", async () => {
    const { driver, table } = bindTable(fx.IgItem, {
      run: () => {
        throw serverError(
          515,
          "Cannot insert the value NULL into column 'qty', table 'x.dbo.ig_items'",
        );
      },
    });
    const error = await caught((table as any).insertMany([item(1, "a"), item(2, "b")], ignore));
    expect(error.code).toBe("INVALID_QUERY");
    expect(driver.rollbacks()).toBe(1);
  });

  it("a foreign-key violation on the survivor INSERT is still FK_VIOLATION", async () => {
    const fk = serverError(
      547,
      `The INSERT statement conflicted with the FOREIGN KEY constraint "fk__ig_notes__itemId". The conflict occurred in database "x", table "dbo.ig_items", column 'id'.`,
    );
    let first = true;
    const { table } = bindTable(fx.IgNote, {
      run: (sql) => {
        if (!sql.startsWith("INSERT")) return undefined;
        if (first) {
          first = false;
          throw pkDup(1);
        }
        throw fk;
      },
      // the parents exist as far as the table's own check goes; the stored note is id 1
      answer: (sql, params = []) => {
        if (!sql.startsWith("SELECT")) return undefined;
        return sql.includes(`"ig_items"`) ? params.map((id) => ({ id })) : [{ id: 1 }];
      },
    });
    const error = await caught(
      (table as any).insertMany(
        [
          { id: 1, itemId: 1, text: "stored" },
          { id: 2, itemId: 9, text: "orphan" },
        ],
        ignore,
      ),
    );
    expect(error.code).toBe("FK_VIOLATION");
  });

  it("one row outside a transaction is one statement, without BEGIN", async () => {
    const { driver, table, statements } = setup([{ id: 1, sku: "a" }]);
    expect(await table.insertMany([item(1, "x")], ignore)).toMatchObject({ conflicts: [0] });
    expect(kinds(statements())).toEqual(["INSERT"]);
    expect(driver.begun).toHaveLength(0);
  });
});

describe("MssqlAdapter insertManyIgnore inside a caller's transaction", () => {
  it("the SELECT first, then ONE INSERT of the missing rows in primary-key order: no failed INSERT", async () => {
    const { table, statements, inserts } = setup([{ id: 2, sku: "b" }]);
    const result = await table.dbAdapter.withTransaction(() =>
      table.insertMany([item(3, "c"), item(2, "b"), item(1, "a")], ignore),
    );
    expect(result).toEqual({
      insertedCount: 2,
      insertedIds: [3, 1],
      inserted: [0, 2],
      conflicts: [1],
    });
    expect(kinds(statements())).toEqual(["SELECT", "INSERT"]);
    expect(inserts()[0]!.params).toEqual([1, "a", 0, 3, "c", 0]);
    expect(statements().some((c) => c.sql.includes("XLOCK"))).toBe(false);
    expect(statements().every((c) => c.via === "tx")).toBe(true);
  });

  it("an all-new batch is the SELECT + ONE INSERT", async () => {
    const { table, statements } = setup();
    const result = await table.dbAdapter.withTransaction(() =>
      table.insertMany([item(1, "a"), item(2, "b")], ignore),
    );
    expect(result.insertedIds).toEqual([1, 2]);
    expect(kinds(statements())).toEqual(["SELECT", "INSERT"]);
  });

  it("a skipped row rolls nothing back", async () => {
    const { driver, table } = setup([{ id: 1, sku: "a" }]);
    await table.dbAdapter.withTransaction(async () => {
      const result = await table.insertMany([item(1, "a"), item(2, "b")], ignore);
      expect(result.conflicts).toEqual([0]);
    });
    expect(driver.rollbacks()).toBe(0);
    expect(driver.commits()).toBe(1);
    expect(driver.calls.some((c) => /ROLLBACK/i.test(c.sql))).toBe(false);
  });

  it("standalone, lockConflicts changes nothing: the optimistic single INSERT", async () => {
    const { table, statements } = setup();
    await table.insertMany([item(1, "a"), item(2, "b")], { ...ignore, lockConflicts: true });
    expect(kinds(statements())).toEqual(["INSERT"]);
  });

  it("a race after the SELECT halves the survivors in INPUT order (the earlier row wins)", async () => {
    const { table, inserts } = setup([], ["b"]);
    const result = await table.dbAdapter.withTransaction(() =>
      table.insertMany([item(3, "c"), item(2, "b"), item(1, "a")], ignore),
    );
    expect(result.conflicts).toEqual([1]);
    expect(result.inserted).toEqual([0, 2]);
    // key order fails → halves of the input order: [c], then [b, a] → [b] fails, [a]
    expect(inserts().map(ids)).toEqual([[1, 2, 3], [3], [2, 1], [2], [1]]);
  });

  it("lockConflicts: XLOCK on the stored rows found, by their primary key, seeks only, before the INSERT", async () => {
    const { table, statements } = setup([
      { id: 7, sku: "x" },
      { id: 2, sku: "b" },
    ]);
    const result = await table.dbAdapter.withTransaction(() =>
      table.insertMany([item(2, "b"), item(5, "e"), item(9, "x")], {
        ...ignore,
        lockConflicts: true,
      }),
    );
    expect(result).toMatchObject({ conflicts: [0, 2], insertedIds: [5] });
    const sent = statements();
    expect(kinds(sent)).toEqual(["SELECT", "SELECT", "INSERT"]);
    // (2, b) hit the primary key, (9, x) the sku of the row stored as id 7: an
    // XLOCK through the sku index would lock its index entry, not the row
    expect(sent[1]!.sql).toBe(
      `SELECT "id" FROM "ig_items" WITH (XLOCK, ROWLOCK, FORCESEEK) WHERE "id" IN (?, ?) ORDER BY "id" ASC`,
    );
    expect(sent[1]!.params).toEqual([7, 2]);
  });

  it("lockConflicts locks every stored row the SELECT found: one equal to an input row only under the collation too", async () => {
    // stored (1, 'a'); the server's SELECT finds it for 'A', the exact match does not
    const { driver, table } = bindTable(fx.IgItem, {
      run: (sql) => {
        if (sql.startsWith("INSERT")) throw skuDup("A");
        return undefined;
      },
      answer: (sql) =>
        sql.startsWith("SELECT") && !sql.includes("XLOCK") ? [{ id: 1, sku: "a" }] : undefined,
    });
    const result = await table
      .getAdapter()
      .withTransaction(() =>
        (table as any).insertMany([item(7, "A")], { ...ignore, lockConflicts: true }),
      );
    expect(result).toMatchObject({ insertedIds: [], conflicts: [0] });
    const lock = driver.calls.find((c) => c.sql.includes("XLOCK"));
    expect(lock?.sql).toBe(
      `SELECT "id" FROM "ig_items" WITH (XLOCK, ROWLOCK, FORCESEEK) WHERE "id" IN (?) ORDER BY "id" ASC`,
    );
    expect(lock?.params).toEqual([1]);
  });

  it("lockConflicts with nothing stored takes no lock", async () => {
    const { table, statements } = setup();
    await table.dbAdapter.withTransaction(() =>
      table.insertMany([item(1, "a")], { ...ignore, lockConflicts: true }),
    );
    expect(kinds(statements())).toEqual(["SELECT", "INSERT"]);
  });

  it("lockConflicts without onConflict: 'ignore' is INVALID_QUERY", async () => {
    const { table } = setup();
    await expect(table.insertMany([item(1, "a")], { lockConflicts: true })).rejects.toMatchObject({
      code: "INVALID_QUERY",
    });
  });

  it("a lock timeout on the XLOCK read is a retryable LOCK_TIMEOUT", async () => {
    const { driver, table } = bindTable(fx.IgItem, {
      answer: (sql) => {
        if (sql.includes("XLOCK"))
          throw serverError(1222, "Lock request time out period exceeded.");
        return sql.startsWith("SELECT") ? [{ id: 1, sku: "a" }] : undefined;
      },
    });
    const error = await caught(
      table.getAdapter().withTransaction(() =>
        (table as any).insertMany([item(1, "a"), item(2, "b")], {
          ...ignore,
          lockConflicts: true,
        }),
      ),
    );
    expect(error.code).toBe("LOCK_TIMEOUT");
    expect(isRetryableDbError(error)).toBe(true);
    expect(driver.rollbacks()).toBe(1);
  });
});

/** A fake `ig_auto`: generated ids from 10, a stored sku fails with 2601. */
function auto(storedSkus: string[] = [], fail?: (sql: string) => Error | undefined) {
  let next = 10;
  const skus = new Set(storedSkus);
  const { driver, table } = bindTable(fx.IgAuto, {
    run: (sql, params) => {
      if (!sql.includes("INSERT")) return undefined;
      const error = fail?.(sql);
      if (error) throw error;
      const values = (params ?? []).filter((p) => typeof p === "string" && p.startsWith("s"));
      if (values.some((v) => skus.has(v as string))) {
        throw serverError(
          2601,
          `Cannot insert duplicate key row in object 'dbo.ig_auto' with unique index 'auto_sku_idx'.`,
        );
      }
      for (const v of values) skus.add(v as string);
      if (sql.includes("IDENTITY_INSERT")) return { affectedRows: values.length };
      return { rows: values.map(() => ({ id: next++ })), affectedRows: values.length };
    },
    answer: (sql, params = []) =>
      sql.startsWith("SELECT")
        ? params.filter((p) => skus.has(p as string)).map((sku, i) => ({ id: i + 1, sku }))
        : undefined,
  });
  const statements = () =>
    driver.calls.filter((c) => /^(INSERT|SELECT|SET IDENTITY_INSERT|DECLARE @keys)/.test(c.sql));
  return { driver, table: table as any, statements };
}

/** A PRIMARY KEY conflict on `ig_auto`. */
const autoPkDup = () =>
  serverError(
    2627,
    "Violation of PRIMARY KEY constraint 'PK__ig_auto'. Cannot insert duplicate key in object 'dbo.ig_auto'. The duplicate key value is (5).",
  );

describe("MssqlAdapter insertManyIgnore, generated identities", () => {
  it("a unique-index conflict: ids of the survivors only, from the survivor INSERT's OUTPUT", async () => {
    const { table, statements } = auto(["s1"]);
    const result = await table.insertMany(
      [
        { sku: "s1", label: "dup" },
        { sku: "s2", label: "two" },
        { sku: "s3", label: "three" },
      ],
      ignore,
    );
    expect(result).toEqual({
      insertedCount: 2,
      insertedIds: [10, 11],
      inserted: [1, 2],
      conflicts: [0],
    });
    expect(kinds(statements())).toEqual(["INSERT", "SELECT", "INSERT"]);
    expect(statements()[2]!.sql).toContain(`OUTPUT INSERTED."id"`);
  });

  it("explicit and generated runs are separate statements; ids in input order", async () => {
    const { table, statements } = auto();
    const result = await table.insertMany(
      [
        { sku: "s1", label: "gen" },
        { id: 100, sku: "s2", label: "explicit" },
        { sku: "s3", label: "gen" },
      ],
      ignore,
    );
    expect(result.insertedIds).toEqual([10, 100, 11]);
    expect(kinds(statements())).toEqual(["INSERT", "SET", "INSERT"]);
  });

  it("a PRIMARY KEY conflict of a generated identity is rethrown, never skipped", async () => {
    for (const rows of [
      [{ sku: "s1", label: "x" }],
      [
        { sku: "s1", label: "x" },
        { sku: "s2", label: "y" },
      ],
    ]) {
      const { table } = auto([], autoPkDup);
      await expect(table.insertMany(rows, ignore)).rejects.toMatchObject({ code: "CONFLICT" });
    }
  });

  it("a PRIMARY KEY conflict of an explicit id stays an ignorable conflict", async () => {
    const { table } = auto([], (sql) =>
      sql.includes("IDENTITY_INSERT")
        ? serverError(2627, "Violation of PRIMARY KEY constraint 'PK__ig_auto'.")
        : undefined,
    );
    const result = await table.insertMany([{ id: 5, sku: "s1", label: "x" }], ignore);
    expect(result.conflicts).toEqual([0]);
  });
});

describe("MssqlAdapter insertManyIgnore, rows without columns", () => {
  it("several DEFAULT VALUES statements of one group run inside SAVE TRANSACTION: all of them or none", async () => {
    let next = 1;
    let stored = 1; // the server's "now" is stored once already
    const { driver, table } = bindTable(fx.IgDefault, {
      run: (sql) => {
        if (!sql.includes("DEFAULT VALUES")) return undefined;
        if (stored > 0) {
          throw serverError(
            2601,
            "Cannot insert duplicate key row in object 'dbo.ig_defaults' with unique index 'defaults_at_idx'. The duplicate key value is (1766700000000).",
          );
        }
        stored++;
        return { rows: [{ id: next++ }] };
      },
    });
    const result = await (table as any).insertMany([{}, {}], ignore);
    expect(result).toEqual({ insertedCount: 0, insertedIds: [], inserted: [], conflicts: [0, 1] });
    const control = driver.calls.filter((c) => c.method === "exec").map((c) => c.sql);
    expect(control).toEqual([
      "SAVE TRANSACTION atscript_ignore",
      "ROLLBACK TRANSACTION atscript_ignore",
    ]);
    // no key value: no SELECT; each row alone
    expect(driver.calls.filter((c) => c.sql.startsWith("SELECT"))).toEqual([]);
  });
});

describe("insert-ignore helpers", () => {
  const keySets = [["id"], ["a", "b", "c"]];

  it("storedKeyFilters: a row without a complete tuple of a set is left out of it", () => {
    expect(
      storedKeyFilters(
        [
          { id: 1, a: 1, b: 2, c: 3 },
          { id: 2, a: 1, b: null, c: 3 },
          { a: 4, b: 5, c: 6 },
          { x: 1 },
        ],
        keySets,
      ),
    ).toEqual([
      [
        { id: { $in: [1, 2] } },
        {
          $or: [
            { a: 1, b: 2, c: 3 },
            { a: 4, b: 5, c: 6 },
          ],
        },
      ],
    ]);
    expect(storedKeyFilters([{ x: 1 }], keySets)).toEqual([]);
    expect(storedKeyFilters([{ id: 1 }, { a: 1, b: 1, c: 1 }], keySets)).toEqual([
      [{ id: { $in: [1] } }, { a: 1, b: 1, c: 1 }],
    ]);
  });

  it("storedKeyFilters: composite keys are sliced so that no statement binds more than 2,098 values", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i, a: i, b: i, c: i }));
    const slices = storedKeyFilters(rows, keySets);
    const wheres = slices.map((filters) => filters.map((f) => buildWhere(f)));
    const counts = wheres.map((w) => w.reduce((n, { params }) => n + params.length, 0));
    expect(counts).toEqual([1 + 699 * 3, 1 + 301 * 3]);
    expect(counts.every((n) => n <= MSSQL_MAX_PARAMS)).toBe(true);
    // every row's id and tuple is in exactly one slice
    const tuples = wheres.flat().reduce((n, w) => n + w.sql.split(`"a" = ?`).length - 1, 0);
    expect(tuples).toBe(1000);
  });

  it("collisions: by value for exact columns, on any key set", () => {
    const rows = [
      { id: 1, price: "1.5" },
      { id: 2, price: "2" },
      { id: 3, price: "3.25" },
    ];
    const stored = [
      { id: 9, price: "1.50" },
      { id: 3, price: "3.25" },
    ];
    const sets = [["id"], ["price"]];
    expect(collisions(rows, stored, sets, new Set(["price"]))).toEqual(new Set([0, 2]));
    expect(collisions(rows, stored, sets, new Set())).toEqual(new Set([2]));
  });

  it("lockFilters: every stored row by primary key, each once; by its first key set with a value without one", () => {
    // what the key SELECT returned: row 3 twice (through two key sets)
    const stored = [
      { id: 3, a: 3, b: 3, c: 3 },
      { id: 1, a: 1, b: 1, c: 1 },
      { id: 3, a: 3, b: 3, c: 3 },
      { id: 5, a: 5, b: null, c: 5 },
    ];
    expect(lockFilters(stored, keySets, ["id"])).toEqual([
      { filter: { id: { $in: [3, 1, 5] } }, columns: ["id"] },
    ]);
    expect(lockFilters(stored, [["a", "b", "c"], ["id"]], [])).toEqual([
      {
        filter: {
          $or: [
            { a: 3, b: 3, c: 3 },
            { a: 1, b: 1, c: 1 },
          ],
        },
        columns: ["a", "b", "c"],
      },
      { filter: { id: { $in: [5] } }, columns: ["id"] },
    ]);
    // a composite key: no filter binds more than 2,098 values
    const many = Array.from({ length: 1000 }, (_, i) => ({ a: i, b: i, c: i }));
    const filters = lockFilters(many, [["a", "b", "c"]], ["a", "b", "c"]);
    expect(filters.map((f) => buildWhere(f.filter).params.length)).toEqual([699 * 3, 301 * 3]);
  });

  it("ignoreGroup: a conflict that ended the transaction (XACT_ABORT ON) is thrown, never skipped", async () => {
    const conflict = new DbError("CONFLICT", [{ path: "sku", message: "duplicate" }]);
    let ended = false;
    const runner: TIgnoreRunner = {
      insert: async () => {
        ended = true;
        throw conflict;
      },
      findStored: async () => [],
      lockStored: async () => undefined,
      ended: () => ended,
    };
    const ctx = { runner, keySets: [["id"], ["sku"]], exact: new Set<string>(), pkCols: ["id"] };
    const group = { rows: [item(7, "A"), item(8, "z")], generated: false };
    for (const precheck of [false, true]) {
      ended = false;
      await expect(ignoreGroup(group, { precheck, lock: false }, ctx)).rejects.toBe(conflict);
    }
    // while the transaction lives, the same conflict is skipped
    runner.ended = () => false;
    await expect(ignoreGroup(group, { precheck: true, lock: false }, ctx)).resolves.toEqual([
      null,
      null,
    ]);
  });

  it("pkOrder: ascending key, input order without a complete key", () => {
    const rows = [
      { a: 2, b: "x" },
      { a: 1, b: "y" },
      { a: 1, b: "a" },
    ];
    expect(pkOrder(rows, [0, 1, 2], ["a", "b"])).toEqual([2, 1, 0]);
    expect(pkOrder([...rows, { a: 0 }], [0, 1, 3], ["a", "b"])).toEqual([0, 1, 3]);
  });
});

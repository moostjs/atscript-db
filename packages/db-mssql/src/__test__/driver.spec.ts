import { EventEmitter } from "node:events";

import { describe, it, expect } from "vite-plus/test";

import { MssqlDriver, withSavepoint } from "../driver/mssql-driver";
import { MssqlDriverError, toDriverError } from "../driver/driver-error";
import type { TMssqlPoolLike } from "../types";

// ── a node-mssql pool double ────────────────────────────────────────────────

interface TSent {
  via: "pool" | "tx";
  sql: string;
  /** `[name, type, value]`, the type as `nvarchar(4000)`, `int`, … */
  inputs: Array<[string, string, unknown]>;
  /** Whether the request read its rows as value arrays. */
  arrayRowMode: boolean;
}

type TResult = { recordset?: Record<string, unknown>[] | unknown[][]; rowsAffected?: number[] };

/**
 * `recordset` as node-mssql answers a request in array row mode (the
 * driver's): an answer of value arrays as it is; one of row objects as value
 * arrays, with untyped `columns`.
 */
function inArrayRowMode(recordset: TResult["recordset"]): TResult["recordset"] {
  if (!recordset || recordset.every((row) => Array.isArray(row))) return recordset;
  const rows = recordset as Record<string, unknown>[];
  const names = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return Object.defineProperty(
    rows.map((row) => names.map((name) => row[name])),
    "columns",
    { value: names.map((name) => ({ name })) },
  );
}

interface TPoolDouble extends TMssqlPoolLike {
  sent: TSent[];
  connects: number;
  closes: number;
  transactions: Array<EventEmitter & { begunAt?: number; commits: number; rollbacks: number }>;
}

const SESSION_ROW = {
  major: 17,
  edition: 3,
  compat: 170,
  rcsi: true,
  qi: 1,
  an: 1,
  aw: 1,
  ab: 1,
  ap: 1,
  cn: 1,
  xa: 0,
  fts: 1,
  vec: 1,
};

/** The text of a node-mssql type as bound: `nvarchar(4000)`, `nvarchar(max)`, `int`. */
function typeText(type: unknown): string {
  // a bare type (`sql.Int`) carries its declaration; a sized one (`sql.NVarChar(4000)`) wraps it
  const t = type as {
    declaration?: string;
    type?: { declaration: string };
    length?: number;
    scale?: number;
  };
  if (t.declaration) return t.declaration;
  const size = t.length ?? t.scale;
  return size === undefined
    ? t.type!.declaration
    : `${t.type!.declaration}(${size === 65535 ? "max" : size})`;
}

function poolDouble(
  opts: {
    respond?: (sql: string, via: TSent["via"]) => TResult | Error | undefined;
    failConnects?: number;
    session?: Partial<typeof SESSION_ROW>;
  } = {},
): TPoolDouble {
  let connected = false;
  const request = (via: TSent["via"]) => {
    const inputs: TSent["inputs"] = [];
    return {
      input(name: string, type: unknown, value: unknown) {
        inputs.push([name, typeText(type), value]);
      },
      arrayRowMode: false,
      async query(sql: string): Promise<TResult> {
        pool.sent.push({ via, sql, inputs, arrayRowMode: this.arrayRowMode });
        if (sql.includes("SESSIONPROPERTY")) {
          return {
            recordset: inArrayRowMode([{ ...SESSION_ROW, ...opts.session }]),
            rowsAffected: [1],
          };
        }
        const answer = opts.respond?.(sql, via) ?? { recordset: [], rowsAffected: [] };
        if (answer instanceof Error) throw answer;
        return { ...answer, recordset: inArrayRowMode(answer.recordset) };
      },
    };
  };
  const pool: TPoolDouble = {
    sent: [],
    connects: 0,
    closes: 0,
    transactions: [],
    get connected() {
      return connected;
    },
    async connect() {
      pool.connects++;
      if (pool.connects <= (opts.failConnects ?? 0)) {
        throw Object.assign(new Error("Failed to connect"), {
          name: "ConnectionError",
          code: "ESOCKET",
        });
      }
      connected = true;
    },
    request: () => request("pool"),
    transaction() {
      const tx = Object.assign(new EventEmitter(), {
        begunAt: undefined as number | undefined,
        commits: 0,
        rollbacks: 0,
        async begin(level: number) {
          tx.begunAt = level;
        },
        async commit() {
          tx.commits++;
        },
        async rollback() {
          tx.rollbacks++;
        },
        request: () => request("tx"),
      });
      pool.transactions.push(tx);
      return tx;
    },
    async close() {
      pool.closes++;
    },
    on: () => undefined,
  };
  return pool;
}

/** A node-mssql `RequestError` as the driver sees it. */
function requestError(number: number, message: string, preceding: unknown[] = []): Error {
  return Object.assign(new Error(message), {
    name: "RequestError",
    code: "EREQUEST",
    number,
    state: 1,
    class: 16,
    precedingErrors: preceding,
  });
}

// ── specs ───────────────────────────────────────────────────────────────────

describe("MssqlDriver: connecting", () => {
  it("construction connects nothing, and close() before any statement opens nothing", async () => {
    const pool = poolDouble();
    const driver = new MssqlDriver(pool);
    expect(pool.connects).toBe(0);
    await driver.close();
    expect(pool.connects).toBe(0);
    expect(pool.closes).toBe(1);
  });

  it("a URL driver that never ran a statement closes without connecting", async () => {
    // port 1 refuses connections: any connect would fail the close
    const driver = new MssqlDriver("mssql://u:p@127.0.0.1:1/none");
    await expect(driver.close()).resolves.toBeUndefined();
  });

  it("connects on the first statement and reads the session facts once", async () => {
    const pool = poolDouble({ respond: () => ({ recordset: [{ one: 1 }], rowsAffected: [1] }) });
    const driver = new MssqlDriver(pool);
    expect(await driver.get("SELECT 1 AS one")).toEqual({ one: 1 });
    await driver.all("SELECT 2");
    expect(pool.connects).toBe(1);
    expect(pool.sent.filter((s) => s.sql.includes("SESSIONPROPERTY"))).toHaveLength(1);
    expect(driver.knownServerInfo()).toBe(await driver.serverInfo());
    expect(await driver.serverInfo()).toEqual({
      majorVersion: 17,
      engineEdition: 3,
      compatibilityLevel: 170,
      readCommittedSnapshot: true,
      xactAbort: false,
      ansiWarnings: true,
      arithAbort: true,
      ansiPadding: true,
      concatNullYieldsNull: true,
      fullTextInstalled: true,
      vectorType: true,
    });
  });

  it("a failed connect is retried by the next statement", async () => {
    const pool = poolDouble({ failConnects: 1 });
    const driver = new MssqlDriver(pool);
    const error = await driver.get("SELECT 1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MssqlDriverError);
    expect((error as MssqlDriverError).code).toBe("ESOCKET");
    await expect(driver.get("SELECT 1")).resolves.toBeNull();
    expect(pool.connects).toBe(2);
  });

  it("a refused connection fails the statement and is retried, without the password in the error", async () => {
    const driver = new MssqlDriver(
      "mssql://u:not-this-secret@127.0.0.1:1/none?connectTimeout=2000",
      {
        logger: { warn: () => undefined },
      },
    );
    for (let i = 0; i < 2; i++) {
      const error = (await driver.get("SELECT 1").catch((e: unknown) => e)) as Error;
      expect(error).toBeInstanceOf(MssqlDriverError);
      expect(error.message).not.toContain("not-this-secret");
    }
    await driver.close();
  });

  it("takes a node-mssql config object", async () => {
    const driver = new MssqlDriver(
      { server: "127.0.0.1", port: 1, user: "u", password: "p", connectionTimeout: 2000 },
      { logger: { warn: () => undefined } },
    );
    // refused at the socket: the config reached node-mssql as an object
    await expect(driver.get("SELECT 1")).rejects.toMatchObject({ code: "ESOCKET" });
    await driver.close();
  });

  it.each(["qi", "an"] as const)("refuses sessions with %s OFF", async (key) => {
    const driver = new MssqlDriver(poolDouble({ session: { [key]: 0 } }));
    await expect(driver.get("SELECT 1")).rejects.toThrow(
      key === "qi" ? "QUOTED_IDENTIFIER OFF" : "ANSI_NULLS OFF",
    );
  });

  it("a closed driver runs nothing more", async () => {
    const driver = new MssqlDriver(poolDouble());
    await driver.get("SELECT 1");
    await driver.close();
    await expect(driver.get("SELECT 1")).rejects.toThrow("closed");
  });
});

describe("MssqlDriver: statements", () => {
  it("numbers the placeholders and binds every param with its type", async () => {
    const pool = poolDouble();
    const driver = new MssqlDriver(pool);
    await driver.run(`UPDATE "t" SET "a" = ?, "b" = ? WHERE "id" = ?`, ["x", true, 3_000_000_000]);
    const sent = pool.sent.at(-1)!;
    expect(sent.sql).toBe(`UPDATE "t" SET "a" = @p1, "b" = @p2 WHERE "id" = @p3`);
    expect(sent.inputs).toEqual([
      ["p1", "nvarchar(4000)", "x"],
      ["p2", "bit", true],
      ["p3", "bigint", 3_000_000_000],
    ]);
  });

  it("run returns the first result set, BIGINT values normalised, and the last row count", async () => {
    const recordset = Object.defineProperty([["7"], ["9007199254740993"]], "columns", {
      value: [{ name: "id", type: { declaration: "bigint" } }],
    });
    const pool = poolDouble({ respond: () => ({ recordset, rowsAffected: [2, 2] }) });
    const driver = new MssqlDriver(pool);
    expect(await driver.run("INSERT …", [])).toEqual({
      affectedRows: 2,
      rows: [{ id: 7 }, { id: "9007199254740993" }],
    });
  });

  // a trigger without SET NOCOUNT ON (nested ones too) reports its counts before its statement's
  it.each([
    [[2, 0], 0],
    [[2, 1], 1],
    [[3, 0, 2, 3], 3],
    [[], 0],
  ])("the row counts %j are %i rows written", async (rowsAffected, rows) => {
    const pool = poolDouble({ respond: () => ({ recordset: [], rowsAffected }) });
    const driver = new MssqlDriver(pool);
    expect((await driver.run("UPDATE …", [])).affectedRows).toBe(rows);
    const tx = await driver.begin();
    expect((await tx.run("UPDATE …", [])).affectedRows).toBe(rows);
    await tx.commit();
  });

  it("every request reads its rows as value arrays; a repeated column name has one value", async () => {
    // as node-mssql answers `SELECT "id", "id", "name"` in array row mode
    const recordset = Object.defineProperty([["1", "1", "a"]], "columns", {
      value: [
        { name: "id", type: { declaration: "bigint" } },
        { name: "id", type: { declaration: "bigint" } },
        { name: "name", type: { declaration: "nvarchar" } },
      ],
    });
    const pool = poolDouble({ respond: () => ({ recordset, rowsAffected: [1] }) });
    const driver = new MssqlDriver(pool);
    expect(await driver.all(`SELECT "id", "id", "name" FROM "t"`)).toEqual([{ id: 1, name: "a" }]);
    await driver.exec(`CREATE TABLE "x" ("a" INT)`);
    const tx = await driver.begin("serializable");
    expect(await tx.get(`SELECT "id", "id", "name" FROM "t"`)).toEqual({ id: 1, name: "a" });
    await tx.commit();
    expect(pool.sent.map((s) => s.arrayRowMode)).toEqual(pool.sent.map(() => true));
  });

  it("exec runs DDL as written, without numbering", async () => {
    const pool = poolDouble();
    const driver = new MssqlDriver(pool);
    await driver.exec(`CREATE TABLE "t" ("a" NVARCHAR(10) DEFAULT (N'?'))`);
    expect(pool.sent.at(-1)).toMatchObject({
      sql: `CREATE TABLE "t" ("a" NVARCHAR(10) DEFAULT (N'?'))`,
      inputs: [],
    });
  });

  it("a server error arrives as a MssqlDriverError with its number", async () => {
    const pool = poolDouble({
      respond: () => requestError(2627, "Violation of PRIMARY KEY constraint 'PK_t'."),
    });
    const error = (await new MssqlDriver(pool).run("INSERT …").catch((e: unknown) => e)) as
      | MssqlDriverError
      | undefined;
    expect(error).toBeInstanceOf(MssqlDriverError);
    expect(error).toMatchObject({ number: 2627, state: 1, class: 16, code: "EREQUEST" });
    expect(error!.message).toBe("Violation of PRIMARY KEY constraint 'PK_t'.");
  });
});

describe("MssqlDriver: transactions", () => {
  it("begins at READ COMMITTED whatever the level", async () => {
    const pool = poolDouble();
    const driver = new MssqlDriver(pool);
    await driver.begin("serializable");
    await driver.begin();
    expect(pool.transactions.map((t) => t.begunAt)).toEqual([2, 2]);
  });

  it.each([
    ["repeatable read", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; "],
    ["serializable", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; "],
    ["read committed", ""],
  ] as const)("%s: run / all / get carry the prefix %j, exec none", async (level, prefix) => {
    const pool = poolDouble();
    const tx = await new MssqlDriver(pool).begin(level);
    await tx.run(`DELETE FROM "t" WHERE "a" = ?`, [1]);
    await tx.all(`SELECT * FROM "t"`);
    await tx.get(`SELECT 1`);
    await tx.exec(`CREATE VIEW "v" AS SELECT 1 AS "x"`);
    expect(pool.sent.filter((s) => s.via === "tx").map((s) => s.sql)).toEqual([
      `${prefix}DELETE FROM "t" WHERE "a" = @p1`,
      `${prefix}SELECT * FROM "t"`,
      `${prefix}SELECT 1`,
      `CREATE VIEW "v" AS SELECT 1 AS "x"`,
    ]);
  });

  it("commit and rollback end it; a second rollback does nothing", async () => {
    const pool = poolDouble();
    const driver = new MssqlDriver(pool);
    const a = await driver.begin();
    await a.commit();
    expect(a.ended).toBe(true);
    await a.rollback();
    const b = await driver.begin();
    await b.rollback();
    await b.rollback();
    expect(pool.transactions.map((t) => [t.commits, t.rollbacks])).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it("a server-ended transaction: rollback is a no-op, later statements and commit throw what ended it", async () => {
    const pool = poolDouble({
      respond: (sql, via) => {
        if (via === "tx" && sql.includes("UPDATE")) {
          // node-mssql emits rollback(true) while the failing request runs
          pool.transactions[0]!.emit("rollback", true);
          return requestError(1205, "Transaction (Process ID 53) was deadlocked …");
        }
        return undefined;
      },
    });
    const tx = await new MssqlDriver(pool).begin();
    const first = await tx.run(`UPDATE "t" SET "a" = 1`).catch((e: unknown) => e);
    expect(first).toMatchObject({ number: 1205 });
    expect(tx.ended).toBe(true);
    await expect(tx.get("SELECT 1")).rejects.toBe(first);
    await expect(tx.commit()).rejects.toBe(first);
    await tx.rollback();
    expect(pool.transactions[0]).toMatchObject({ commits: 0, rollbacks: 0 });
  });

  it("statements started together run one at a time, in order; none once rollback is called", async () => {
    const pool = poolDouble();
    const tx = await new MssqlDriver(pool).begin();
    // node-mssql refuses a request while another one runs: count the overlap
    const native = pool.transactions[0]! as any;
    const plain = native.request;
    let running = 0;
    let most = 0;
    native.request = () => {
      const request = plain();
      const query = request.query.bind(request);
      request.query = async (sql: string) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return query(sql);
      };
      return request;
    };
    const sent = () => pool.sent.filter((s) => s.via === "tx").map((s) => s.sql);
    await Promise.all([tx.run("INSERT 1"), tx.run("INSERT 2"), tx.exec("INSERT 3")]);
    expect([most, sent()]).toEqual([1, ["INSERT 1", "INSERT 2", "INSERT 3"]]);

    const late = [tx.run("INSERT 4"), tx.run("INSERT 5"), tx.run("INSERT 6")];
    // INSERT 4 runs
    await new Promise((resolve) => setTimeout(resolve, 1));
    const rolledBack = tx.rollback();
    const settled = await Promise.allSettled(late);
    await rolledBack;
    // the one that runs finishes first
    expect(sent()).toEqual(["INSERT 1", "INSERT 2", "INSERT 3", "INSERT 4"]);
    expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({
      message: "The transaction has already ended",
    });
    expect(native.rollbacks).toBe(1);
  });

  it("commit waits for the statements queued before it", async () => {
    const pool = poolDouble();
    const tx = await new MssqlDriver(pool).begin();
    const order: string[] = [];
    const native = pool.transactions[0]! as any;
    const commit = native.commit;
    native.commit = async () => {
      order.push("COMMIT");
      await commit();
    };
    const writes = [tx.run("INSERT 1").then(() => order.push("INSERT 1"))];
    await tx.commit();
    await Promise.all(writes);
    expect(order).toEqual(["INSERT 1", "COMMIT"]);
    await expect(tx.run("INSERT 2")).rejects.toThrow("The transaction has already ended");
  });

  it("an error that ends only its statement leaves the transaction open", async () => {
    const pool = poolDouble({
      respond: (sql) => (sql.includes("INSERT") ? requestError(2627, "Violation …") : undefined),
    });
    const tx = await new MssqlDriver(pool).begin();
    await expect(tx.run(`INSERT INTO "t" VALUES (1)`)).rejects.toMatchObject({ number: 2627 });
    expect(tx.ended).toBe(false);
    await tx.commit();
    expect(pool.transactions[0]!.commits).toBe(1);
  });

  it("withSavepoint saves, and rolls back to the savepoint when fn fails", async () => {
    const pool = poolDouble();
    const tx = await new MssqlDriver(pool).begin();
    await expect(withSavepoint(tx, "atscript_sp1", async () => 5)).resolves.toBe(5);
    await expect(
      withSavepoint(tx, "atscript_sp2", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(pool.sent.filter((s) => s.via === "tx").map((s) => s.sql)).toEqual([
      "SAVE TRANSACTION atscript_sp1",
      "SAVE TRANSACTION atscript_sp2",
      "ROLLBACK TRANSACTION atscript_sp2",
    ]);
    await expect(withSavepoint(tx, "bad name", async () => 1)).rejects.toThrow("savepoint name");
  });

  it("withSavepoint does not roll back a transaction the server ended", async () => {
    const pool = poolDouble();
    const tx = await new MssqlDriver(pool).begin();
    await expect(
      withSavepoint(tx, "sp", async () => {
        pool.transactions[0]!.emit("rollback", true);
        throw new Error("deadlocked");
      }),
    ).rejects.toThrow("deadlocked");
    expect(pool.sent.filter((s) => s.via === "tx").map((s) => s.sql)).toEqual([
      "SAVE TRANSACTION sp",
    ]);
  });
});

describe("toDriverError", () => {
  it("1750 reports the first preceding error", () => {
    const error = toDriverError(
      requestError(1750, "Could not create constraint or index. See previous errors.", [
        requestError(1776, "There are no primary or candidate keys in the referenced table …"),
        requestError(1999, "later"),
      ]),
    ) as MssqlDriverError;
    expect(error).toMatchObject({ number: 1776, code: "EREQUEST" });
    expect(error.message).toBe("There are no primary or candidate keys in the referenced table …");
  });

  it("4922 names the objects that access the column, as the errors before it do", () => {
    const error = toDriverError(
      requestError(
        4922,
        "ALTER TABLE DROP COLUMN cid failed because one or more objects access this column.",
        [requestError(5074, "The index 'ATSCRIPT__hand' is dependent on column 'cid'.")],
      ),
    ) as MssqlDriverError;
    expect(error).toMatchObject({ number: 4922 });
    expect(error.message).toBe(
      "The index 'ATSCRIPT__hand' is dependent on column 'cid'. ALTER TABLE DROP COLUMN cid failed because one or more objects access this column.",
    );
  });

  it.each([
    [3609, "The transaction ended in the trigger. The batch has been aborted."],
    [
      3616,
      "An error was raised during trigger execution. The batch has been aborted and the user transaction, if any, has been rolled back.",
    ],
  ])(
    "%i (a trigger ended the transaction) reports the trigger's own error before it; alone it stays",
    (n, ended) => {
      const error = toDriverError(
        requestError(n, ended, [requestError(50000, "rv:negative")]),
      ) as MssqlDriverError;
      expect(error).toMatchObject({ number: 50000, message: "rv:negative", code: "EREQUEST" });
      expect(toDriverError(requestError(n, ended))).toMatchObject({ number: n, message: ended });
    },
  );

  it("an aborted transaction reports the error that ended it", () => {
    const reason = requestError(1205, "deadlocked");
    const aborted = Object.assign(new Error("Transaction has been aborted."), {
      name: "TransactionError",
      code: "EABORT",
      originalError: reason,
    });
    expect(toDriverError(aborted)).toMatchObject({ number: 1205, message: "deadlocked" });
  });

  it("keeps node-mssql's error as the cause; other errors pass through", () => {
    const original = requestError(208, "Invalid object name 't'.");
    expect((toDriverError(original) as Error).cause).toBe(original);
    const plain = new Error("bug");
    expect(toDriverError(plain)).toBe(plain);
    expect(toDriverError("text")).toBe("text");
  });
});

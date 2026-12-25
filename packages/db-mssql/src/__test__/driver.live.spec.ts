import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbError } from "@atscript/db";

import { MssqlDriverError } from "../driver/driver-error";
import { MssqlDriver, withSavepoint } from "../driver/mssql-driver";
import { MSSQL_MAX_PARAMS } from "../driver/params";
import type { TMssqlTransaction } from "../types";
import {
  LEVEL_SQL,
  dropMssqlDatabase,
  mssqlReachable,
  onAzure,
  quiet,
  recreateMssqlDatabase,
} from "./live-server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// The driver against a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): session facts, numbering and typed binding,
// the per-statement isolation prefix (the session level never leaks to the
// next borrower), server-ended transactions and error normalisation.

const DB = "atscript_1a_driver";

const reachable = await mssqlReachable();

/** One pooled connection: every statement outside a transaction runs on the session a transaction used. */
let driver: MssqlDriver;
/** Another pool: other sessions. */
let other: MssqlDriver;

const level = async (on: { get: MssqlDriver["get"] }) =>
  (await on.get<{ iso: number }>(LEVEL_SQL))!.iso;

/** A count over `n` bound ids that no row has. */
const countIn = (n: number): [string, number[]] => [
  `SELECT COUNT(*) AS "n" FROM "k" WHERE "id" IN (${Array.from({ length: n }, () => "?").join(", ")})`,
  Array.from({ length: n }, (_, i) => 10_000 + i),
];

const failure = (promise: Promise<unknown>): Promise<MssqlDriverError> =>
  promise.then(
    () => {
      throw new Error("expected the statement to fail");
    },
    (error: unknown) => error as MssqlDriverError,
  );

describe.skipIf(!reachable)("[mssql live] driver", () => {
  beforeAll(async () => {
    const url = await recreateMssqlDatabase(DB);
    driver = new MssqlDriver(url, { pool: { max: 1 }, logger: quiet });
    other = new MssqlDriver(url, { pool: { max: 2 }, logger: quiet });
    await driver.exec(`CREATE TABLE "k" ("id" INT NOT NULL PRIMARY KEY, "v" INT NULL)`);
    await driver.exec(
      `CREATE TABLE "vals" ("id" INT IDENTITY(1, 1) NOT NULL PRIMARY KEY, "s" NVARCHAR(MAX) NULL, ` +
        `"i" INT NULL, "b" BIGINT NULL, "f" FLOAT NULL, "bit" BIT NULL, "bin" VARBINARY(MAX) NULL, ` +
        `"dt" DATETIME2(3) NULL, "short" NVARCHAR(5) NULL)`,
    );
    // the range checks read ids 1–5
    await driver.run(`INSERT INTO "k" VALUES (1, 0), (2, 0), (5, 0), (6, 0)`, []);
  });

  afterAll(async () => {
    await driver?.close();
    await other?.close();
    await dropMssqlDatabase(DB);
  });

  it("reads the server and session facts", async () => {
    const info = await driver.serverInfo();
    // Azure SQL Database reads major version 12 whatever its engine; the
    // adapter decides features by compat level, never by the major version
    if (onAzure) expect(info).toMatchObject({ engineEdition: 5, majorVersion: 12 });
    else expect(info.majorVersion).toBeGreaterThanOrEqual(16);
    expect(info.compatibilityLevel).toBeGreaterThanOrEqual(130);
    expect(info).toMatchObject({
      readCommittedSnapshot: true,
      xactAbort: false,
      ansiWarnings: true,
      arithAbort: true,
      ansiPadding: true,
      concatNullYieldsNull: true,
    });
  });

  it("numbers ? to @pN, leaving N'…' literals and quoted identifiers alone", async () => {
    expect(
      await driver.get(`SELECT ? AS "a", N'it''s ? not a param' AS "b", ? AS "c?"`, [1, "x"]),
    ).toEqual({ a: 1, b: "it's ? not a param", "c?": "x" });
  });

  it("binds every JS value with its type and reads it back", async () => {
    const long = "ü".repeat(5000);
    const at = new Date(Date.UTC(2026, 11, 24, 12, 30, 15, 123));
    const { rows } = await driver.run(
      `INSERT INTO "vals" ("s", "i", "b", "f", "bit", "bin", "dt") OUTPUT INSERTED."id" VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [long, 2_147_483_647, 9_007_199_254_740_993n, 0.1, true, Buffer.from([0, 255]), at],
    );
    expect(rows).toHaveLength(1);
    const row = await driver.get(`SELECT * FROM "vals" WHERE "id" = ?`, [rows[0]!.id]);
    expect(row).toMatchObject({
      s: long,
      i: 2_147_483_647,
      b: "9007199254740993",
      f: 0.1,
      bit: true,
      dt: at,
    });
    expect([...(row!.bin as Buffer)]).toEqual([0, 255]);
  });

  it("BIGINT reads as a number while safe: columns, COUNT_BIG, identities", async () => {
    expect(
      await driver.get(
        `SELECT CAST(? AS BIGINT) AS "safe", CAST(? AS BIGINT) AS "neg", ` +
          `(SELECT COUNT_BIG(*) FROM (VALUES (1), (2)) AS "v" ("x")) AS "n"`,
        [42, -9_007_199_254_740_991],
      ),
    ).toEqual({ safe: 42, neg: -9_007_199_254_740_991, n: 2 });
    const { rows } = await driver.run(
      `DECLARE @t TABLE ("id" BIGINT IDENTITY(9007199254740990, 1), "x" INT); ` +
        `INSERT INTO @t ("x") OUTPUT INSERTED."id" VALUES (1), (2), (3)`,
      [],
    );
    expect(rows.map((r) => r.id)).toEqual([
      9_007_199_254_740_990,
      9_007_199_254_740_991,
      "9007199254740992",
    ]);
  });

  it("a column name a result repeats has one value, typed by its column", async () => {
    const at = new Date(Date.UTC(2026, 11, 25, 9, 30, 0, 250));
    const row = await driver.get(
      `SELECT CAST(? AS BIGINT) AS "x", CAST(? AS BIGINT) AS "x", ` +
        `CAST(? AS DECIMAL(10, 2)) AS "d", CAST(? AS DATETIME2(3)) AS "dt", ` +
        `CAST(? AS VARBINARY(8)) AS "bin", CAST(? AS BIGINT) AS "big"`,
      [7, 7, 12.5, at, Buffer.from([1, 2]), 9_007_199_254_740_993n],
    );
    expect(row).toEqual({
      x: 7,
      d: 12.5,
      dt: at,
      bin: Buffer.from([1, 2]),
      big: "9007199254740993",
    });
    // as pg and mysql2: the last one's value
    expect(await driver.all(`SELECT "id", "v" AS "id" FROM "k" WHERE "id" = 1`)).toEqual([
      { id: 0 },
    ]);
  });

  it("a NULL param converts to any column type, also in a multi-row list", async () => {
    const { affectedRows } = await driver.run(
      `INSERT INTO "vals" ("s", "i", "b", "f", "bit", "dt") VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
      ["a", null, null, null, null, null, null, 5, 6n, 1.5, false, null],
    );
    expect(affectedRows).toBe(2);
  });

  it("text longer than its column is refused, never cut", async () => {
    const error = await failure(driver.run(`INSERT INTO "vals" ("short") VALUES (?)`, ["toolong"]));
    expect(error).toBeInstanceOf(MssqlDriverError);
    expect(error.number).toBe(2628);
  });

  it("takes 2,098 params in one statement; 2,099 fail with 8003", async () => {
    expect(await driver.get(...countIn(MSSQL_MAX_PARAMS))).toEqual({ n: 0 });
    const error = await failure(driver.get(...countIn(MSSQL_MAX_PARAMS + 1)));
    expect(error.number).toBe(8003);
  });

  it("refuses a non-finite number before sending", async () => {
    await expect(driver.get("SELECT ? AS x", [Number.NaN])).rejects.toBeInstanceOf(DbError);
  });

  it("a SET inside a statement does not outlive it", async () => {
    await driver.run("SET LOCK_TIMEOUT 1234; SELECT 1 AS x", []);
    expect(await driver.get(`SELECT @@LOCK_TIMEOUT AS "t"`)).toEqual({ t: -1 });
  });

  it("serializable: the level holds inside each statement, its locks to COMMIT, and never leaks", async () => {
    const tx = await driver.begin("serializable");
    expect(await level(tx)).toBe(4);
    expect(
      await tx.get(`SELECT COUNT(*) AS "n" FROM "k" WHERE "id" BETWEEN ? AND ?`, [1, 5]),
    ).toEqual({ n: 3 });
    // the range lock blocks an insert into the range from another session
    const blocked = await failure(
      other.run(`SET LOCK_TIMEOUT 1500; INSERT INTO "k" VALUES (3, 0)`),
    );
    expect(blocked.number).toBe(1222);
    await tx.commit();
    expect(tx.ended).toBe(true);
    // the next borrower of the (only) pooled session runs at READ COMMITTED
    expect(await level(driver)).toBe(2);
  });

  it("repeatable read: the read row stays locked; after ROLLBACK the session is at READ COMMITTED", async () => {
    const tx = await driver.begin("repeatable read");
    expect(await level(tx)).toBe(3);
    await tx.get(`SELECT "v" FROM "k" WHERE "id" = ?`, [1]);
    const blocked = await failure(
      other.run(`SET LOCK_TIMEOUT 1500; UPDATE "k" SET "v" = 9 WHERE "id" = 1`),
    );
    expect(blocked.number).toBe(1222);
    await tx.rollback();
    expect(await level(driver)).toBe(2);
  });

  it("read committed: no prefix, level 2", async () => {
    const tx = await driver.begin();
    expect(await level(tx)).toBe(2);
    await tx.commit();
  });

  it("an error that ends only its statement leaves the transaction open", async () => {
    const tx = await driver.begin();
    await tx.run(`INSERT INTO "k" VALUES (?, ?)`, [100, 1]);
    const dup = await failure(tx.run(`INSERT INTO "k" VALUES (?, ?)`, [100, 2]));
    expect(dup.number).toBe(2627);
    expect(tx.ended).toBe(false);
    await tx.commit();
    expect(await driver.get(`SELECT "v" FROM "k" WHERE "id" = 100`)).toEqual({ v: 1 });
  });

  it("a conversion error ends the transaction on the server: later statements and COMMIT report it", async () => {
    const tx = await driver.begin();
    await tx.run(`INSERT INTO "k" VALUES (?, ?)`, [200, 1]);
    const error = await failure(tx.get(`SELECT CAST(? AS INT) AS "x"`, ["abc"]));
    expect(error.number).toBe(245);
    expect(tx.ended).toBe(true);
    expect(await failure(tx.get("SELECT 1 AS x"))).toBe(error);
    expect(await failure(tx.commit())).toBe(error);
    await tx.rollback();
    expect(await driver.get(`SELECT "v" FROM "k" WHERE "id" = 200`)).toBeNull();
    expect(await level(driver)).toBe(2);
  });

  it("a deadlock victim's transaction is ended with 1205; the survivor commits", async () => {
    await driver.run(`INSERT INTO "k" VALUES (?, 0), (?, 0)`, [301, 302]);
    const a = await other.begin("serializable");
    const b = await other.begin("serializable");
    await a.run(`UPDATE "k" SET "v" = 1 WHERE "id" = ?`, [301]);
    await b.run(`UPDATE "k" SET "v" = 2 WHERE "id" = ?`, [302]);
    const settled = await Promise.allSettled([
      a.run(`UPDATE "k" SET "v" = 1 WHERE "id" = ?`, [302]),
      b.run(`UPDATE "k" SET "v" = 2 WHERE "id" = ?`, [301]),
    ]);
    const victims = settled.flatMap((s, i) => (s.status === "rejected" ? [i] : []));
    expect(victims).toHaveLength(1);
    const [victim, survivor]: TMssqlTransaction[] = victims[0] === 0 ? [a, b] : [b, a];
    const reason = (settled[victims[0]!] as PromiseRejectedResult).reason as MssqlDriverError;
    expect(reason.number).toBe(1205);
    expect(victim.ended).toBe(true);
    await victim.rollback();
    expect(await failure(victim.commit())).toBe(reason);
    await survivor.commit();
  });

  it("withSavepoint undoes the failed part and keeps the transaction", async () => {
    const tx = await driver.begin();
    await tx.run(`INSERT INTO "k" VALUES (?, ?)`, [400, 1]);
    const dup = await failure(
      withSavepoint(tx, "atscript_sp1", async () => {
        await tx.run(`INSERT INTO "k" VALUES (?, ?)`, [401, 1]);
        await tx.run(`INSERT INTO "k" VALUES (?, ?)`, [400, 2]);
      }),
    );
    expect(dup.number).toBe(2627);
    expect(tx.ended).toBe(false);
    expect(await tx.get(`SELECT @@TRANCOUNT AS "n"`)).toEqual({ n: 1 });
    await tx.commit();
    expect(await driver.all(`SELECT "id" FROM "k" WHERE "id" IN (400, 401) ORDER BY "id"`)).toEqual(
      [{ id: 400 }],
    );
  });

  it("a failed CREATE of a constraint reports the error before 'see previous errors'", async () => {
    await driver.exec(
      `CREATE TABLE "par" ("id" INT NOT NULL PRIMARY KEY, "code" NVARCHAR(10) NULL)`,
    );
    const error = await failure(
      driver.exec(
        `CREATE TABLE "kid" ("id" INT NOT NULL PRIMARY KEY, "code" NVARCHAR(10) NULL, ` +
          `CONSTRAINT "FK_kid_code" FOREIGN KEY ("code") REFERENCES "par" ("code"))`,
      ),
    );
    expect(error.number).toBe(1776);
    expect(error.message).toMatch(/no primary or candidate keys/);
  });
});

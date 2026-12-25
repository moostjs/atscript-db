import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { declaredCollations } from "../sql-builder";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// WHY: a `@db.column.collate` added to or changed on an existing column was never applied, and sync
// said `up-to-date`: a voucher code made `'binary'` went on ignoring case.
let fx: any;
let driver: BetterSqlite3Driver;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/collation-change.as");
});
beforeEach(() => {
  driver = new BetterSqlite3Driver(":memory:");
});
afterEach(() => driver.close());

const space = () => new DbSpace(() => new SqliteAdapter(driver));
const table = (type: string) => space().getTable(fx[type]) as any;
const sync = (type: string, opts = {}) =>
  new SchemaSync(space()).run([fx[type]], { onError: "silent", ...opts });
const plan = async (type: string, opts = {}) =>
  (await new SchemaSync(space()).plan([fx[type]], opts)).entries[0]!;
const idsOf = async (type: string, code: string) =>
  ((await table(type).findMany({ filter: { code } })) as any[]).map((r) => r.id);

it("a changed collation is planned, applied with the rows and the index, and then in sync", async () => {
  await sync("CcPlain");
  await table("CcPlain").insertMany([{ id: 1, code: "Ab", note: "n" }]);

  const planned = await plan("CcNocase");
  expect(planned.collationChanges).toEqual([{ column: "code", from: "BINARY", to: "NOCASE" }]);
  expect(planned.print("plan").join("\n")).toContain("~ code — collation BINARY → NOCASE");
  const result = await sync("CcNocase");
  expect(result.status).toBe("synced");
  const entry = result.entries.find((e) => e.name === "cc_vouchers")!;
  expect(entry.print("result").join("\n")).toContain("~ code — collation BINARY → NOCASE");
  expect(await idsOf("CcNocase", "aB")).toEqual([1]);
  await expect(table("CcNocase").insertOne({ id: 2, code: "AB" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await sync("CcNocase")).status).toBe("up-to-date");
  expect((await plan("CcNocase", { force: true })).status).toBe("in-sync");

  // …and back
  expect((await sync("CcBinary")).status).toBe("synced");
  expect(await idsOf("CcBinary", "aB")).toEqual([]);
  await table("CcBinary").insertOne({ id: 2, code: "AB" });
  expect(await table("CcBinary").findById(1)).toEqual({ id: 1, code: "Ab", note: "n" });
});

it("rows that a unique index holds for duplicates under the new collation fail the table", async () => {
  await sync("CcPlain");
  await table("CcPlain").insertMany([
    { id: 1, code: "a" },
    { id: 2, code: "A" },
  ]);
  for (let run = 0; run < 2; run++) {
    const result = await sync("CcNocase");
    expect(result.status).toBe("failed");
    expect(result.entries.find((e) => e.name === "cc_vouchers")!.errors.join()).toContain(
      "UNIQUE constraint failed: cc_vouchers.code",
    );
  }
  expect(await table("CcPlain").count()).toBe(2);
  // the table and its index are the old ones
  await expect(table("CcPlain").insertOne({ id: 3, code: "a" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

it("a safe run leaves it pending; a field without the annotation keeps what its column has", async () => {
  await sync("CcNocase");
  const entry = (await sync("CcBinary", { safe: true })).entries.find(
    (e) => e.name === "cc_vouchers",
  )!;
  expect(entry.print("result").join("\n")).toContain(
    "~ code — collation NOCASE → BINARY — skipped (safe mode)",
  );
  expect((await plan("CcPlain", { force: true })).collationChanges).toEqual([]);
});

it("reads the collations of a stored CREATE TABLE", () => {
  const sql = `CREATE TABLE "t" ("a" TEXT NOT NULL DEFAULT 'x, "b" COLLATE NOCASE' COLLATE BINARY, "b""c" TEXT COLLATE NOCASE, d TEXT GENERATED ALWAYS AS (json_extract("a", '$.x')) VIRTUAL COLLATE nocase, "e" NUMERIC, PRIMARY KEY ("a", "e"), CHECK (length("a" COLLATE RTRIM) > 1), "f" TEXT COLLATE RTRIM)`;
  expect(Object.fromEntries(declaredCollations(sql))).toEqual({
    a: "BINARY",
    'b"c': "NOCASE",
    d: "NOCASE",
    f: "RTRIM",
  });
});

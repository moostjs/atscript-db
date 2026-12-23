import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { caught, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let space: DbSpace;

const t = (type: unknown): any => space.getTable(type as never);

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/constraint-errors.as");
});

beforeEach(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  for (const type of [
    fx.CePerson,
    fx.CeClient,
    fx.CeOrder,
    fx.CeNote,
    fx.CeToken,
    fx.CeSettings,
    fx.CeTokenUse,
  ]) {
    await t(type).ensureTable();
    await t(type).syncIndexes();
  }
  await t(fx.CePerson).insertOne({ id: 1, name: "p" });
  await t(fx.CeClient).insertOne({ id: 1, code: "old" });
  await t(fx.CeOrder).insertOne({ id: 1, clientId: 1, ownerId: 1 });
  await t(fx.CeNote).insertOne({ id: 1, clientCode: "old" });
});

afterEach(() => {
  driver.close();
});

describe("[sqlite] a change of a key that other rows reference", () => {
  const restrict = [
    expect.objectContaining({
      code: "FK_RESTRICT",
      message: 'Cannot update "ce_clients": referenced by child records (RESTRICT)',
      params: { table: "ce_clients" },
    }),
  ];

  it("is an FK_RESTRICT, for a patch and a replace", async () => {
    for (const write of ["updateOne", "replaceOne"]) {
      const error = await caught(t(fx.CeClient)[write]({ id: 1, code: "new" }));
      expect(error.code).toBe("FK_VIOLATION");
      expect(error.errors).toEqual(restrict);
    }
  });

  it("as a nested write: the outer table's own keys are not blamed", async () => {
    const error = await caught(t(fx.CeOrder).updateOne({ id: 1, client: { id: 1, code: "new" } }));
    expect(error.code).toBe("FK_VIOLATION");
    expect(error.errors.map((e: any) => e.code)).toEqual(["FK_RESTRICT"]);
  });

  it("a key of its own that names no row is still the one reported", async () => {
    const error = await caught(t(fx.CeOrder).updateOne({ id: 1, ownerId: 9 }));
    expect(error.errors.map((e: any) => [e.path, e.code])).toEqual([["ownerId", "FK_MISSING"]]);
  });
});

describe("[sqlite] a replace without its key", () => {
  it("names the missing key and generates none", async () => {
    await t(fx.CeToken).insertOne({ id: "a", name: "first" });
    for (const name of ["first", "second"]) {
      await expect(t(fx.CeToken).replaceOne({ name })).rejects.toMatchObject({
        errors: [{ path: "id" }],
      });
    }
    expect(await t(fx.CeToken).findMany({ filter: {}, controls: {} })).toEqual([
      { id: "a", name: "first" },
    ]);
  });

  it("a nested object without its key is refused at its own path, nothing written", async () => {
    await t(fx.CeToken).insertOne({ id: "a", name: "n" });
    await t(fx.CeTokenUse).insertOne({ id: 1, tokenName: "n" });
    const error = await caught(t(fx.CeTokenUse).replaceOne({ id: 1, token: { name: "n" } }));
    expect(error.errors).toEqual([
      expect.objectContaining({
        path: "token.id",
        message: 'A replaced "token" must carry its key "id"',
      }),
    ]);
    const kept = { id: 1, token: { id: "a", name: "n" } };
    expect((await t(fx.CeTokenUse).replaceOne(kept)).matchedCount).toBe(1);
  });

  it("an insert still gets a generated key", async () => {
    const { insertedId } = await t(fx.CeToken).insertOne({ name: "x" });
    expect(insertedId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a constant default names the row", async () => {
    await t(fx.CeSettings).insertOne({ theme: "dark" });
    const result = await t(fx.CeSettings).replaceOne({ theme: "light" });
    expect(result.matchedCount).toBe(1);
    expect(await t(fx.CeSettings).findById(1)).toEqual({ id: 1, theme: "light" });
  });
});

it("[sqlite] an integer key past 64 bits is out of range", async () => {
  const error = await caught(t(fx.CePerson).insertOne({ id: 1e21, name: "big" }));
  expect(error.code).toBe("INVALID_QUERY");
  expect(error.message).toBe("Numeric value out of range");
});

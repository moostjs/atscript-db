import { randomBytes } from "node:crypto";

import { DbSpace } from "@atscript/db";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// A sealed field inside an array or a `@db.json` value is never answered by a
// read that leaves it out: the value goes whole, or the request / the view is
// refused. TWIN: keep the cases identical.

let fx: Record<string, any>;
let space: DbSpace;

const read = async (type: any) => space.getView(type).findMany({ filter: {}, controls: {} });
let driver: BetterSqlite3Driver;

const ACCOUNT = {
  id: 1,
  title: "t",
  items: [{ name: "i", key: "IKEY" }],
  cfg: { theme: "dark", token: "TOKN" },
  profile: { city: "Paris", codes: [{ label: "l", code: "CODE" }] },
  notes: [{ text: "n" }],
  bank: { iban: "I", pin: "PIN" },
  ownerId: 1,
};

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/sealed-values.as");
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver), {
    encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
  });
  for (const type of [fx.SvOwner, fx.SvAccount]) await space.getTable(type).ensureTable();
  for (const type of [fx.SvWithout, fx.SvAgain, fx.SvWhole]) {
    await space.getAdapter(type).ensureTable();
  }
  await space.getTable(fx.SvOwner).insertOne({ id: 1, name: "o" });
  await space.getTable(fx.SvAccount).insertOne(ACCOUNT);
});

afterAll(() => driver.close());

describe("sqlite: views over a value with a sealed field", () => {
  it("refuses a view that takes the value without declaring the field", async () => {
    await expect(read(fx.SvPartItems)).rejects.toThrow(
      'View "sv_part_items" field "items": "items" is read whole, with the sealed field "items.key" the view does not declare — declare "key" there too (it stays sealed), or leave "items" out of the view',
    );
    await expect(read(fx.SvPartCfg)).rejects.toThrow(/"cfg" is read whole, .* "cfg\.token"/);
    await expect(read(fx.SvPartCodes)).rejects.toThrow(
      /field "profile": "profile\.codes" is read whole, .* "profile\.codes\.code"/,
    );
    await expect(read(fx.SvPartBank)).rejects.toThrow(/"bank" is read whole, .* "bank\.pin"/);
  });

  it("refuses the max of such a value", async () => {
    await expect(read(fx.SvMaxItems)).rejects.toThrow(
      /@db\.agg\.max over "items", which holds the sealed field "items\.key"/,
    );
  });

  it("the value left out: the view reads the rest", async () => {
    const [row] = await read(fx.SvWithout);
    expect(row).toEqual({ id: 1, profile: { city: "Paris" }, notes: [{ text: "n" }] });
  });

  it("a field declared again, or through the source's type, stays sealed", async () => {
    for (const type of [fx.SvAgain, fx.SvWhole]) {
      const view = space.getView(type);
      for (const path of ["items.key", "cfg.token"]) {
        expect(view.flatMap.get(path)!.metadata.has("db.writeOnly")).toBe(true);
      }
      expect(view.flatMap.get("items.name")!.metadata.has("db.writeOnly")).toBe(false);
    }
    // the fixture's own table is untouched
    expect(space.getTable(fx.SvAccount).flatMap.get("items.name")!.metadata.size).toBe(0);
  });
});

describe("sqlite: $select exclusions inside a value with a sealed field", () => {
  const tableRow = async ($select: unknown) =>
    (
      await space.getTable(fx.SvAccount).findMany({ filter: {}, controls: { $select } } as never)
    )[0];
  const withRow = async ($select: unknown) => {
    const [owner] = await space.getTable(fx.SvOwner).findMany({
      filter: {},
      controls: { $with: [{ name: "accounts", filter: {}, controls: { $select } }] },
    } as never);
    return (owner as any).accounts[0];
  };

  it("an array goes whole, at the root and in $with", async () => {
    const { items: _, ...rest } = ACCOUNT;
    for (const rowOf of [tableRow, withRow]) {
      expect(await rowOf({ "items.key": 0 })).toEqual(rest);
      expect(await rowOf({ title: 0, "items.key": 0 })).toEqual({ ...rest, title: undefined });
      expect(await rowOf({ "profile.codes.code": 0 })).toEqual({
        ...ACCOUNT,
        profile: { city: "Paris" },
      });
    }
  });

  it("a JSON column: the column goes whole", async () => {
    for (const rowOf of [tableRow, withRow]) {
      expect(((await rowOf({ "cfg.token": 0 })) as any).cfg).toEqual(undefined);
    }
  });

  it("an encrypted object goes whole", async () => {
    const { bank: _, ...rest } = ACCOUNT;
    for (const rowOf of [tableRow, withRow]) expect(await rowOf({ "bank.pin": 0 })).toEqual(rest);
  });

  it("through a view", async () => {
    const rows = await space
      .getView(fx.SvAgain)
      .findMany({ filter: {}, controls: { $select: { "items.key": 0, cfg: 0 } } } as never);
    expect(rows).toEqual([{ id: 1 }]);
  });

  it("an unknown path is refused", async () => {
    await expect(tableRow({ "items.nope": 0 })).rejects.toThrow(/items\.nope/);
  });
});

describe("sqlite: grouping by a value with a sealed field", () => {
  it("refuses it as a key and as an operand, in the inner level too", async () => {
    const table = space.getTable(fx.SvAccount);
    const count = { $fn: "count", $field: "*", $as: "n" };
    for (const field of ["items", "cfg", "profile.codes"]) {
      const queries = [
        { $groupBy: [field], $select: [field, count] },
        ...["max", "min"].map(($fn) => ({
          $groupBy: ["title"],
          $select: ["title", { $fn, $field: field, $as: "v" }],
        })),
        {
          $groupBy: ["title"],
          $rowOrder: { id: 1 },
          $select: ["title", { $fn: "first", $field: field, $as: "v" }],
        },
        {
          $from: {
            $groupBy: ["title"],
            $select: ["title", { $fn: "max", $field: field, $as: "v" }],
          },
          $groupBy: ["v"],
          $select: ["v", count],
        },
        {
          $from: { $groupBy: ["title", field], $select: ["title", field] },
          $groupBy: [field],
          $select: [field, count],
        },
      ];
      for (const readable of [
        table,
        ...(field === "profile.codes" ? [] : [space.getView(fx.SvWhole)]),
      ]) {
        for (const controls of queries) {
          if (readable !== table && JSON.stringify(controls).includes("title")) continue;
          await expect(
            readable.aggregate({ filter: {}, controls } as never),
            JSON.stringify(controls),
          ).rejects.toThrow(/holds the sealed field/);
        }
      }
    }
  });
});

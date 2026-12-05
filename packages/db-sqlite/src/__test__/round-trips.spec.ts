import { describe, it, expect, beforeAll, beforeEach } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { caught, prepareFixtures, RecordingDriver } from "./test-utils";

/**
 * Statements per call (since 0.1.216), over a driver that logs every
 * statement in order — transaction control included.
 */

let fx: Record<string, any>;

/** Puts `exec` (`BEGIN IMMEDIATE` / `COMMIT`) in the ordered `statements` log too. */
class OrderedDriver extends RecordingDriver {
  override exec(sql: string) {
    this.statements.push(sql);
    super.exec(sql);
  }
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/round-trips.as");
});

let driver: OrderedDriver;
let t: (type: unknown) => any;
/** The first word of every statement since the last call (resets the log). */
const verbs = () => driver.statements.splice(0).map((sql) => sql.split(" ")[0]);
const ids = async (type: unknown, key = "id") =>
  ((await t(type).findMany({ filter: {}, controls: { $sort: { [key]: 1 } } })) as any[]).map(
    (r) => r[key],
  );

beforeEach(async () => {
  driver = new OrderedDriver(new BetterSqlite3Driver(":memory:"));
  const space = new DbSpace(() => new SqliteAdapter(driver));
  t = (type) => space.getTable(type as never) as any;
  const types = [
    fx.RtUser,
    fx.RtAccount,
    fx.RtCode,
    fx.RtOrg,
    fx.RtMember,
    fx.RtPin,
    fx.RtProduct,
    fx.RtSlug,
    fx.RtTri,
  ];
  expect((await new SchemaSync(space).run(types, { force: true })).status).toBe("synced");
  // "abc" is the key of one row AND the email of another
  await t(fx.RtUser).insertMany([
    { id: "abc", email: "a@x", tenant: "t1" },
    { id: "zz", email: "abc", tenant: "t2" },
  ]);
  verbs();
});

const PINNED = ["BEGIN", "SELECT", "DELETE", "COMMIT"];

describe("[sqlite] deleteOne by an id that fits the primary key and a unique index", () => {
  it("by the primary key: one DELETE, no transaction", async () => {
    // WHY: an in-scope row with that key is the row the pin picks, so the
    // delete by the key alone is the whole delete — 1 statement instead of 4.
    expect(await t(fx.RtUser).deleteOne("abc")).toEqual({ deletedCount: 1 });
    expect(verbs()).toEqual(["DELETE"]);
    expect(await ids(fx.RtUser)).toEqual(["zz"]);
  });

  it("by the unique key: the key-first DELETE misses, then the pinned delete runs unchanged", async () => {
    // WHY: a delete by the secondary key costs one extra statement: the
    // key-first DELETE, then the old path (pin + delete in a transaction).
    expect(await t(fx.RtUser).deleteOne("a@x")).toEqual({ deletedCount: 1 });
    expect(verbs()).toEqual(["DELETE", ...PINNED]);
    expect(await ids(fx.RtUser)).toEqual(["zz"]);
  });

  it("a miss: nothing deleted, after the key-first DELETE and the pin", async () => {
    // WHY: a missing id goes through both paths and still answers 0.
    expect(await t(fx.RtUser).deleteOne("nope")).toEqual({ deletedCount: 0 });
    expect(verbs()).toEqual(["DELETE", ...PINNED]);
    expect(await ids(fx.RtUser)).toEqual(["abc", "zz"]);
  });

  it("a scope that excludes the primary-key row deletes the in-scope unique-key row", async () => {
    // WHY: the key-first DELETE carries the scope, so it misses the
    // out-of-scope key row; the pin then picks the in-scope row as before.
    expect(await t(fx.RtUser).deleteOne("abc", { scope: { tenant: "t2" } })).toEqual({
      deletedCount: 1,
    });
    expect(verbs()).toEqual(["DELETE", ...PINNED]);
    expect(await ids(fx.RtUser)).toEqual(["abc"]);
  });

  it("a string.uuid key: an id that is no uuid skips the key-first DELETE", async () => {
    // WHY: the key field's validator rules the key out, so a delete by email
    // costs what it did before; a delete by the uuid takes the key-first path.
    const accounts = t(fx.RtAccount);
    const other = "1c6fab2d-3e5f-4f9b-8d4c-8e7f6a5b4c3d";
    await accounts.insertMany([
      { id: "0b5e9a1c-2f4d-4e8a-9c3b-7d6e5f4a3b2c", email: "e@x" },
      { id: other, email: "f@x" },
    ]);
    verbs();
    expect(await accounts.deleteOne("e@x")).toEqual({ deletedCount: 1 });
    expect(verbs()).toEqual(PINNED);
    expect(await accounts.deleteOne(other)).toEqual({ deletedCount: 1 });
    expect(verbs()).toEqual(["DELETE"]);
    expect(await accounts.count({ filter: {} })).toBe(0);
  });

  it("a key compared case-insensitively deletes the row findById returns", async () => {
    // WHY: "ABC" names the key "abc" (nocase) and, exactly, another row's
    // alias. findById returns the key row; the delete now targets it too
    // (the pin's in-memory pass used to prefer the exact alias match).
    const codes = t(fx.RtCode);
    await codes.insertMany([
      { code: "abc", alias: "x" },
      { code: "zzz", alias: "ABC" },
    ]);
    expect(await codes.findById("ABC")).toMatchObject({ code: "abc" });
    verbs();
    expect(await codes.deleteOne("ABC")).toEqual({ deletedCount: 1 });
    expect(verbs()).toEqual(["DELETE"]);
    expect(await ids(fx.RtCode, "code")).toEqual(["zzz"]);
  });

  it("a native ON DELETE CASCADE runs inside the key-first DELETE", async () => {
    // WHY: with database foreign keys the cascade is part of the DELETE
    // statement itself, so the key-first path needs no core cascade pass.
    await t(fx.RtOrg).insertMany([
      { id: "o1", code: "acme" },
      { id: "o2", code: "o1" },
    ]);
    await t(fx.RtMember).insertMany([
      { id: 1, orgId: "o1" },
      { id: 2, orgId: "o2" },
    ]);
    verbs();
    expect(await t(fx.RtOrg).deleteOne("o1")).toEqual({ deletedCount: 1 });
    expect(verbs()).toEqual(["DELETE"]);
    expect(await ids(fx.RtOrg)).toEqual(["o2"]);
    expect(await ids(fx.RtMember)).toEqual([2]);
  });

  it("a restricting reference: the key-first DELETE fails with the same CONFLICT", async () => {
    // WHY: the database refuses the key-first DELETE exactly as it refused
    // the pinned one: the same mapped error, and nothing is retried after it.
    await t(fx.RtPin).insertOne({ id: 1, userId: "abc" });
    verbs();
    const error = await caught(t(fx.RtUser).deleteOne("abc"));
    expect(error.code).toBe("CONFLICT");
    expect(error.errors[0]).toMatchObject({ path: "rt_users" });
    expect(verbs()).toEqual(["DELETE"]);
    expect(await ids(fx.RtUser)).toEqual(["abc", "zz"]);
  });
});

/** A delete guard that records the row the delete targets. */
function recording() {
  const seen: { current?: unknown } = {};
  const guard = async (ctx: { current(): Promise<unknown> }) => {
    seen.current = await ctx.current();
  };
  return { seen, guard };
}

describe("[sqlite] an id the database equals to a key without the same text", () => {
  it("numeric text: resolveRowFilter and deleteOne, guarded or not, address findById's row", async () => {
    // WHY: SQLite equals "0042" to the integer key 42 while another row's
    // code is exactly "0042". Every path must address the row findById
    // returns — the pin preferred the exact code match before.
    const products = t(fx.RtProduct);
    const seed = () => products.insertOne({ id: 42, code: "A" });
    await seed();
    await products.insertOne({ id: 7, code: "0042" });
    expect(await products.findById("0042")).toMatchObject({ id: 42 });
    expect(await products.resolveRowFilter("0042")).toEqual({ id: 42 });
    expect(await products.deleteOne("0042")).toEqual({ deletedCount: 1 });
    expect(await ids(fx.RtProduct)).toEqual([7]);
    await seed();
    const { seen, guard } = recording();
    expect(await products.deleteOne("0042", { guard })).toEqual({ deletedCount: 1 });
    expect(seen.current).toMatchObject({ id: 42 });
    expect(await ids(fx.RtProduct)).toEqual([7]);
  });

  it("a nocase key: resolveRowFilter and the guarded deleteOne address findById's row", async () => {
    // WHY: "ABC" names the key "abc" (nocase) and, exactly, another row's
    // alias; the pin behind the guard must agree with findById and with the
    // unguarded delete.
    const codes = t(fx.RtCode);
    await codes.insertMany([
      { code: "abc", alias: "x" },
      { code: "zzz", alias: "ABC" },
    ]);
    expect(await codes.resolveRowFilter("ABC")).toEqual({ code: "abc" });
    const { seen, guard } = recording();
    expect(await codes.deleteOne("ABC", { guard })).toEqual({ deletedCount: 1 });
    expect(seen.current).toMatchObject({ code: "abc" });
    expect(await ids(fx.RtCode, "code")).toEqual(["zzz"]);
  });

  it("three identifications: the key row wins though it is exact on a later unique key", async () => {
    // WHY: "ABC" names row abc by the nocase key and, exactly, by its email,
    // while row zz2 carries it exactly as its alias (the middle candidate).
    // Every row the pin reads matches some candidate exactly, yet the key
    // (first) wins — so the pin must probe, not trust the exact alias match.
    const tris = t(fx.RtTri);
    await tris.insertMany([
      { code: "abc", alias: "p", email: "ABC" },
      { code: "zz2", alias: "ABC", email: "r" },
    ]);
    expect(await tris.findById("ABC")).toMatchObject({ code: "abc" });
    expect(await tris.resolveRowFilter("ABC")).toEqual({ code: "abc" });
    const { seen, guard } = recording();
    expect(await tris.deleteOne("ABC", { guard })).toEqual({ deletedCount: 1 });
    expect(seen.current).toMatchObject({ code: "abc" });
    expect(await ids(fx.RtTri, "code")).toEqual(["zz2"]);
  });

  it("a nocase key whose validator rejects the id's case still wins", async () => {
    // WHY: the validator skips the key-first DELETE ("My-Post" is no
    // lower-case slug), so the pin decides — and it must probe the key first
    // by the database's comparison, as findById does.
    const slugs = t(fx.RtSlug);
    await slugs.insertMany([
      { slug: "my-post", title: "x" },
      { slug: "other", title: "My-Post" },
    ]);
    expect(await slugs.findById("My-Post")).toMatchObject({ slug: "my-post" });
    expect(await slugs.deleteOne("My-Post")).toEqual({ deletedCount: 1 });
    expect(await ids(fx.RtSlug, "slug")).toEqual(["other"]);
  });
});

describe("[sqlite] one-row insert with onConflict: ignore", () => {
  it("is one INSERT without a transaction, inserted or skipped; two rows keep it", async () => {
    // WHY: one `INSERT … ON CONFLICT DO NOTHING` is atomic on its own, so a
    // one-row ignore-insert skips the BEGIN / COMMIT like a plain insert.
    const users = t(fx.RtUser);
    const row = { id: "n1", email: "n@x", tenant: "t1" };
    expect(await users.insertOne(row, { onConflict: "ignore" })).toEqual({
      insertedId: "n1",
      conflict: false,
    });
    expect(verbs()).toEqual(["INSERT"]);
    expect(await users.insertOne({ ...row, id: "n2" }, { onConflict: "ignore" })).toEqual({
      conflict: true,
    });
    expect(verbs()).toEqual(["INSERT"]);
    const two = [
      { id: "n3", email: "n3@x", tenant: "t1" },
      { id: "n4", email: "n@x", tenant: "t1" },
    ];
    expect((await users.insertMany(two, { onConflict: "ignore" })).conflicts).toEqual([1]);
    expect(verbs()).toEqual(["BEGIN", "INSERT", "INSERT", "COMMIT"]);
  });
});

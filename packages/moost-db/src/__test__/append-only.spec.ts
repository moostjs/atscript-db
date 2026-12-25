/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { createAdapter } from "@atscript/db-sqlite";
import { SchemaSync } from "@atscript/db/sync";
import { Inherit, getMoostInfact } from "moost";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// The HTTP side of a `@db.table.appendOnly` table, bound directly and through
// a writable view: `/meta` lists `insert` and the reads, a request that would
// change or remove a row answers 400 `INSERT_ONLY`.

let send: THttpSend;
let entries: any;

beforeAll(async () => {
  await prepareFixtures();
  const { AoAccount, AoEntry, AoEntryRow } = (await import("./fixtures/append-only.as")) as any;
  getMoostInfact()._cleanup();
  const db = createAdapter(":memory:");
  await new SchemaSync(db).run([AoAccount, AoEntry, AoEntryRow], { force: true });
  const accounts = db.getTable(AoAccount) as any;
  entries = db.getTable(AoEntry) as any;
  await accounts.insertOne({ id: 1, name: "a" });

  @TableController(entries, "entries")
  @Inherit()
  class Entries extends AsDbController {}
  @TableController(db.getView(AoEntryRow) as any, "entry-rows")
  @Inherit()
  class EntryRows extends AsDbController {}
  @TableController(accounts, "accounts")
  @Inherit()
  class Accounts extends AsDbController {}

  send = await bootHttp(Entries, EntryRows, Accounts);
});

describe.each(["entries", "entry-rows"])("an append-only table over HTTP: /%s", (path) => {
  it("lists insert and the reads", async () => {
    const { crud } = (await send("GET", `/${path}/meta`)).body;
    expect(crud).toMatchObject({ insert: ["onConflict"], one: expect.any(Array) });
    expect(crud).toHaveProperty("query");
    for (const op of ["update", "replace", "remove"]) expect(crud).not.toHaveProperty(op);
  });

  it("inserts, skips a row that exists, and reads one", async () => {
    const id = path === "entries" ? 1 : 2;
    const row = { id, accountId: 1, amount: 5 };
    expect((await send("POST", `/${path}`, row)).status).toBe(201);
    const again = await send("POST", `/${path}?$onConflict=ignore`, row);
    expect(again.body).toMatchObject({ conflict: true });
    expect((await send("GET", `/${path}/one/${id}`)).body).toMatchObject({ id, amount: 5 });
  });

  it.each([
    ["PATCH", "", { id: 1, amount: 6 }],
    ["PATCH", "", [{ id: 1, amount: 6 }]],
    ["PUT", "", { id: 1, accountId: 1, amount: 6 }],
    ["PUT", "", [{ id: 1, accountId: 1, amount: 6 }]],
    ["DELETE", "/1", undefined],
    ["DELETE", "?id=1", undefined],
    ["DELETE", "?amount=5", undefined],
  ])("%s %s answers 400 INSERT_ONLY", async (method, tail, body) => {
    const res = await send(method, `/${path}${tail}`, body);
    expect(res.body).toMatchObject({
      statusCode: 400,
      code: "INSERT_ONLY",
      errors: [{ code: "INSERT_ONLY", message: expect.stringContaining("@db.table.appendOnly") }],
    });
    expect(await entries.findById(1)).toMatchObject({ amount: 5 });
  });
});

describe("its parent over HTTP", () => {
  it("inserts entries, and refuses to change them", async () => {
    const patch = (op: string, entry: object) =>
      send("PATCH", "/accounts", { id: 1, entries: { [op]: [entry] } });
    expect((await patch("$insert", { id: 9, amount: 1 })).status).toBe(200);
    const res = await patch("$update", { id: 9, amount: 2 });
    expect(res.body).toMatchObject({
      statusCode: 400,
      code: "INSERT_ONLY",
      errors: [{ path: "entries" }],
    });
    expect((await send("DELETE", "/accounts/1")).status).toBe(409);
  });
});

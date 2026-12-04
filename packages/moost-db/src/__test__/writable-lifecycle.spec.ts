/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { MemoryAdapter } from "@atscript/db-memory";
import { clearGlobalWooks, getMoostInfact } from "moost";

import { AsDbController } from "../as-db.controller";
import { clearDbSpaces, provideDbSpace } from "../db-space-registry";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// `@db.writable.create` / `@db.writable.update` over HTTP (since 0.1.213):
// `/meta` serves both flags; on a space with `unwritable: "reject"` a write
// carrying a field it may not set answers 400 `FIELD_NOT_WRITABLE`, one
// field-level entry per field; with the default `"strip"` the field is dropped.

let http: THttpSend;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/writable-lifecycle.as");
  const { WlOrder } = fx;
  getMoostInfact()._cleanup();
  const strict = new DbSpace(() => new MemoryAdapter(), { unwritable: "reject" });
  const lenient = new DbSpace(() => new MemoryAdapter());

  @TableController(strict.getTable(WlOrder), "wl-strict")
  class Strict extends AsDbController {}

  @TableController(lenient.getTable(WlOrder), "wl-lenient")
  class Lenient extends AsDbController {}

  http = await bootHttp(Strict, Lenient);
  for (const prefix of ["wl-strict", "wl-lenient"]) {
    const res = await http("POST", `/${prefix}`, { id: 1, code: "C1", title: "t" });
    expect(res.status, prefix).toBe(201);
  }
});

describe("@db.writable.* over HTTP", () => {
  // WHY: forms read the write lifecycle of each field from /meta's served type.
  it("/meta serves both flags", async () => {
    const meta = (await http("GET", "/wl-strict/meta")).body;
    expect(meta.type.type.props.code.metadata).toMatchObject({ "db.writable.create": true });
    expect(meta.type.type.props.approvedBy.metadata).toMatchObject({ "db.writable.update": true });
    expect(meta.type.type.props.title.metadata).not.toHaveProperty("db.writable.create");
  });

  // WHY: a form shows the refusal at the field — the entry carries its path, code and params.
  it('"reject": an insert with an update-only field → 400 at the field', async () => {
    const res = await http("POST", "/wl-strict", {
      id: 2,
      code: "C2",
      title: "t",
      approvedBy: "x",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body).toMatchObject({
      statusCode: 400,
      code: "FIELD_NOT_WRITABLE",
      errors: [
        {
          path: "approvedBy",
          code: "FIELD_NOT_WRITABLE",
          params: { field: "approvedBy", write: "insert" },
          message: expect.stringContaining('"approvedBy"'),
        },
      ],
    });
    expect((await http("GET", "/wl-strict/one/2")).status).toBe(404);
  });

  // WHY: PATCH and PUT carrying a create-only field are refused the same way, the row untouched.
  it('"reject": PATCH / PUT with a create-only field → 400 at the field', async () => {
    const patch = await http("PATCH", "/wl-strict", { id: 1, code: "X", title: "n" });
    expect(patch.status, JSON.stringify(patch.body)).toBe(400);
    expect(patch.body.errors).toEqual([
      expect.objectContaining({
        path: "code",
        code: "FIELD_NOT_WRITABLE",
        params: { field: "code", write: "update" },
      }),
    ]);
    const put = await http("PUT", "/wl-strict", [
      { id: 1, title: "n" },
      { id: 1, code: "X", title: "n" },
    ]);
    expect(put.status, JSON.stringify(put.body)).toBe(400);
    expect(put.body.errors).toEqual([expect.objectContaining({ path: "[1].code" })]);
    expect((await http("GET", "/wl-strict/one/1")).body).toMatchObject({ code: "C1", title: "t" });
  });

  // WHY: the default drops the field and writes the rest.
  it('"strip": the field is dropped, the rest written', async () => {
    expect(
      (await http("POST", "/wl-lenient", { id: 2, code: "C2", title: "t", approvedBy: "x" }))
        .status,
    ).toBe(201);
    expect((await http("GET", "/wl-lenient/one/2")).body).toEqual({
      id: 2,
      code: "C2",
      title: "t",
    });
    expect((await http("PATCH", "/wl-lenient", { id: 1, code: "X", title: "n" })).status).toBe(200);
    expect((await http("GET", "/wl-lenient/one/1")).body).toEqual({
      id: 1,
      code: "C1",
      title: "n",
    });
  });
});

describe("@db.writable.* through a writable view", () => {
  let send: THttpSend;

  beforeAll(async () => {
    clearGlobalWooks();
    getMoostInfact()._cleanup();
    clearDbSpaces();
    const space = new DbSpace(() => new MemoryAdapter(), { unwritable: "reject" });
    provideDbSpace(space);
    await space.getTable(fx.WlOrder).insertOne({ id: 1, code: "C1", title: "t" });

    @TableController(fx.WlOrderRow, "wl-rows")
    class Rows extends AsDbController {}

    send = await bootHttp(Rows);
  });

  // WHY: a writable view writes its table, so the table's flags apply and its /meta shows them.
  it("serves the flags and refuses a create-only field in a PATCH", async () => {
    const meta = (await send("GET", "/wl-rows/meta")).body;
    expect(meta.type.type.props.code.metadata).toMatchObject({ "db.writable.create": true });
    const res = await send("PATCH", "/wl-rows", { id: 1, code: "X", title: "n" });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.errors).toEqual([
      expect.objectContaining({ path: "code", code: "FIELD_NOT_WRITABLE" }),
    ]);
    expect((await send("PATCH", "/wl-rows", { id: 1, title: "n" })).status).toBe(200);
    expect((await send("GET", "/wl-rows/one/1")).body).toMatchObject({ code: "C1", title: "n" });
  });
});

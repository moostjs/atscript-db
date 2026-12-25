/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import { DB_ERROR_MESSAGES } from "@atscript/db";
import { createAdapter } from "@atscript/db-memory";
import { Get, Post } from "@moostjs/event-http";
import { Inherit, formatMessage, getMoostInfact, setTranslator } from "moost";

import { DbAction, DbActionID, DbActionIDs, perRow } from "../actions";
import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { MOOST_DB_MESSAGES, versionMismatchError } from "../http-errors";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

/**
 * Every 400 / 409 moost-db answers is coded (since 0.1.175): the envelope's
 * top-level `code` / `params` and its entry's, so a translator keys on the
 * code, never on the English text. One envelope per code.
 */

let EcItem: any;
let EcOwner: any;
let send: THttpSend;
let SEQ = 0;
let prefix = "";

beforeAll(async () => {
  await prepareFixtures();
  ({ EcItem, EcOwner } = await import("./fixtures/error-codes.as"));
  getMoostInfact()._cleanup();
  const adapter = createAdapter();
  const items = adapter.getTable(EcItem);
  adapter.getTable(EcOwner);
  prefix = `ec${++SEQ}`;

  @TableController(items, prefix)
  @Inherit()
  class Items extends AsDbController {
    /** A vector search on an adapter without one: the base class's `NOT_SUPPORTED`. */
    @Get("vector")
    vector() {
      return this.readable.vectorSearch([1, 0]);
    }

    /** A nested `join: 'same'` call inside a transaction opened without a level. */
    @Get("nested-tx")
    nestedTx() {
      return this.withTransaction(() =>
        this.withTransaction(async () => 1, { isolation: "read committed", join: "same" }),
      );
    }

    @Post("lock")
    @DbAction("lock", {
      label: "Lock",
      requiredFields: ["title"],
      disabled: perRow((row: any) => (row.title === "why" ? "Already locked" : true)),
    })
    lock(@DbActionID() _id: unknown) {}

    @Post("lock-all")
    @DbAction("lock-all", { label: "Lock", maxIds: 2 })
    lockAll(@DbActionIDs() _ids: unknown) {}
  }

  send = await bootHttp(Items);
  expect((await send("POST", `/${prefix}`, { id: 1, title: "a", version: 1 })).status).toBe(201);
});

/** The envelope `res` must be: `code` / `params` on top and on its single entry. */
function expectCoded(
  res: { status: number; body: any },
  status: number,
  code: string,
  params: Record<string, unknown> | undefined,
  path?: string,
) {
  expect(res.status).toBe(status);
  expect(res.body.code).toBe(code);
  expect(res.body.params).toEqual(params);
  expect(res.body.errors).toHaveLength(1);
  expect(res.body.errors[0].code).toBe(code);
  expect(res.body.errors[0].params).toEqual(params);
  if (path !== undefined) expect(res.body.errors[0].path).toBe(path);
  expect(Object.hasOwn(MOOST_DB_MESSAGES, code)).toBe(true);
}

describe("coded error envelopes", () => {
  it("UNKNOWN_FIELD { field }", async () => {
    const res = await send("GET", `/${prefix}/query?nope=1`);
    expectCoded(res, 400, "UNKNOWN_FIELD", { field: "nope" }, "nope");
    expect(res.body.message).toBe('Unknown field "nope"');
  });

  it("UNKNOWN_RELATION { relation } (the top message keeps the list of relations)", async () => {
    const res = await send("GET", `/${prefix}/query?$with=nope`);
    expectCoded(res, 400, "UNKNOWN_RELATION", { relation: "nope" }, "$with");
    expect(res.body.message).toBe('Unknown relation "nope" in $with. Available relations: owner');
  });

  it("FIELD_NOT_PERMITTED { field, op }", async () => {
    const res = await send("GET", `/${prefix}/query?note=x`);
    expectCoded(res, 400, "FIELD_NOT_PERMITTED", { field: "note", op: "filter" }, "note");
    expect(res.body.message).toContain("add @db.column.filterable to enable");
  });

  it("FIELD_WRITE_ONLY { field, op }", async () => {
    const res = await send("GET", `/${prefix}/query?secret=x`);
    expectCoded(res, 400, "FIELD_WRITE_ONLY", { field: "secret", op: "filter" });
  });

  it("FIELD_NESTED_OBJECT { field, op }", async () => {
    const res = await send("GET", `/${prefix}/query?$sort=contact`);
    expectCoded(res, 400, "FIELD_NESTED_OBJECT", { field: "contact", op: "sort" });
  });

  it("NAVIGATION_PATH { field, op }", async () => {
    const res = await send("GET", `/${prefix}/query?$sort=owner`);
    expectCoded(res, 400, "NAVIGATION_PATH", { field: "owner", op: "sort" });
  });

  it("NOT_A_RELATION { field }", async () => {
    const res = await send("GET", `/${prefix}/query?title=$some(x=1)`);
    expectCoded(res, 400, "NOT_A_RELATION", { field: "title" });
  });

  it("RELATION_NOT_FILTERABLE { relation }", async () => {
    const res = await send("GET", `/${prefix}/query?owner=$some(name=a)`);
    expectCoded(res, 400, "RELATION_NOT_FILTERABLE", { relation: "owner" });
  });

  it("INVALID_QUERY (no params)", async () => {
    for (const qs of ["?title=json-", "?$sort=title&$with=owner&$groupBy=title"]) {
      const res = await send("GET", `/${prefix}/query${qs}`);
      expectCoded(res, 400, "INVALID_QUERY", undefined);
    }
  });

  it("INVALID_QUERY names a refused control, on the message and the path", async () => {
    const refused: Array<[string, string, string]> = [
      ["/pages?$limit=2", "$limit", "$limit: Unexpected property"],
      ["/query?$page=2", "$page", "$page: Unexpected property"],
      ["/query?$rank=x", "$rank", "$rank: Expected boolean, got string"],
      ["/query?$limit=-1", "$limit", "$limit: Expected minimum 0, got -1"],
      ["/one/1?$limit=2", "$limit", "$limit: Unexpected property"],
      ["/query?$groupBy=title&$foo=1", "$foo", 'Unknown aggregate control "$foo"'],
      [
        "/query?$with=owner($count)",
        "$with.0.controls.$count",
        "$with.0.controls.$count: Unexpected property",
      ],
      ["/one?id=1&id=2", "id", 'Duplicate key "id"'],
      ["/meta/actions?id=1&id=2", "id", 'Duplicate key "id"'],
    ];
    for (const [url, path, message] of refused) {
      const res = await send("GET", `/${prefix}${url}`);
      expectCoded(res, 400, "INVALID_QUERY", undefined, path);
      expect(res.body.message).toBe(message);
      // `custom` marks an app's own text (custom-refusal.spec.ts)
      expect(res.body.errors[0], url).toEqual({ path, message, code: "INVALID_QUERY" });
    }
    const res = await send("DELETE", `/${prefix}?id=1&id=2`);
    expectCoded(res, 400, "INVALID_QUERY", undefined, "id");
  });

  it("INVALID_QUERY: refused action ids", async () => {
    const refused: Array<[string, unknown, string]> = [
      ["lock", {}, ""],
      ["lock", [1], ""],
      ["lock", { ids: { nope: 1 } }, ""],
      ["lock", { ids: { id: "1" } }, "id"],
      ["lock-all", { ids: { id: 1 } }, ""],
      ["lock-all", { ids: [1] }, "[0]"],
      ["lock-all", { ids: [{ id: 1 }, { id: 2 }, { id: 3 }] }, ""],
    ];
    for (const [action, body, path] of refused) {
      const res = await send("POST", `/${prefix}/${action}`, body);
      expectCoded(res, 400, "INVALID_QUERY", undefined, path);
    }
  });

  it("ACTION_DISABLED { action } — a reason stays the text, whatever the template says", async () => {
    await send("POST", `/${prefix}`, { id: 10, title: "why", version: 1 });
    const de = { "accept-language": "de" };
    const lock = (id: number) => send("POST", `/${prefix}/lock`, { ids: { id } }, de);
    setTranslator({
      en: {},
      de: { ACTION_DISABLED: 'Aktion "{action}" ist gesperrt', "Already locked": "Schon gesperrt" },
    });
    try {
      const plain = await lock(1);
      expect(plain.status).toBe(409);
      expect(plain.body).toMatchObject({
        name: "ActionDisabledError",
        code: "ACTION_DISABLED",
        params: { action: "lock" },
        message: 'Aktion "lock" ist gesperrt',
      });
      const reasoned = await lock(10);
      expect(reasoned.status).toBe(409);
      expect(reasoned.body).toMatchObject({
        name: "ActionDisabledError",
        message: "Schon gesperrt",
        reason: "Schon gesperrt",
      });
    } finally {
      setTranslator(undefined);
    }
  });

  it("NOT_SUPPORTED (no params) — what the adapter cannot perform, the capability in the message", async () => {
    const res = await send("GET", `/${prefix}/vector`);
    expectCoded(res, 400, "NOT_SUPPORTED", undefined, "");
    expect(res.body.message).toBe("Vector search not supported by this adapter");
  });

  it("a refused write: the DbError's code on top, the constraint's on its entry", async () => {
    const taken = await send("POST", `/${prefix}`, { id: 1, title: "b", version: 1 });
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({ code: "CONFLICT", errors: [{ code: "UNIQUE" }] });
    expect(taken.body.errors[0].message).toBe(DB_ERROR_MESSAGES.UNIQUE);

    const orphan = await send("POST", `/${prefix}`, { id: 2, title: "b", version: 1, ownerId: 9 });
    expect(orphan.status).toBe(400);
    expect(orphan.body).toMatchObject({ code: "FK_VIOLATION", errors: [{ code: "FK_MISSING" }] });
  });

  it("EXPECTED_OBJECT", async () => {
    const res = await send("POST", `/${prefix}`, [1]);
    expectCoded(res, 400, "EXPECTED_OBJECT", undefined, "[0]");
    expect(res.body.message).toBe("Expected an object");
  });

  it("ARRAY_OP_ON_JSON: array operators on a @db.json field (send the whole array)", async () => {
    const res = await send("PATCH", `/${prefix}`, { id: 1, tags: { $insert: ["x"] } });
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      expect.objectContaining({
        path: "tags",
        code: "ARRAY_OP_ON_JSON",
        message:
          "Array patch operators are not supported on a @db.json or @db.encrypted field — send the whole array",
      }),
    ]);
    const whole = await send("PATCH", `/${prefix}`, { id: 1, tags: ["x", "y"] });
    expect(whole.status).toBe(200);
  });

  // The core's entry code (since 0.1.177) has a template since 0.1.178. Its
  // `open` param is `null` here, so the template names `{requested}` only.
  // Since 0.1.179 the answer is 500 under that code (400 `INVALID_QUERY`
  // before): the server's code opened the transaction at the wrong level — no
  // request can fix it. The HTTP layer does not log an `HttpError` reply, so
  // the interceptor logs it.
  it("ISOLATION_MISMATCH { requested, open, join } — a nested withTransaction refused: 500, logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await send("GET", `/${prefix}/nested-tx`);
      expectCoded(
        res,
        500,
        "ISOLATION_MISMATCH",
        { requested: "read committed", open: null, join: "same" },
        "isolation",
      );
      expect(res.body.errors[0].message).toContain("join 'same'");
      expect(formatMessage(MOOST_DB_MESSAGES.ISOLATION_MISMATCH, res.body.params)).toBe(
        'The open transaction does not satisfy isolation "read committed" — set the level on the outermost call',
      );
      expect(logged).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls[0][0]).toContain("moost-db");
      expect(logged.mock.calls[0][0]).toContain("join 'same'");
    } finally {
      logged.mockRestore();
    }
  });

  it("ISOLATION_MISMATCH: the template is registered (served in $i18n), the entry and the top message translated by code", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const german = 'Isolation "{requested}" ist nicht erfüllt';
    setTranslator({ en: {}, de: { ISOLATION_MISMATCH: german } });
    try {
      const de = { "accept-language": "de" };
      const res = await send("GET", `/${prefix}/nested-tx`, undefined, de);
      expect(res.body.errors[0].message).toBe('Isolation "read committed" ist nicht erfüllt');
      // the top message is translated by the same code, with the same params
      expect(res.body.message).toBe('Isolation "read committed" ist nicht erfüllt');
      const meta = await send("GET", `/${prefix}/meta`, undefined, de);
      expect(meta.body.type.$i18n.ISOLATION_MISMATCH).toBe(german);
    } finally {
      setTranslator(undefined);
      logged.mockRestore();
    }
  });

  it("VERSION_MISMATCH { currentVersion } — `kind` kept", async () => {
    const { version } = (await send("GET", `/${prefix}/one/1`)).body;
    const res = await send("PATCH", `/${prefix}`, { id: 1, title: "b", $cas: { version: 99 } });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "VERSION_MISMATCH",
      params: { currentVersion: version },
      kind: "version_mismatch",
      message: "version_mismatch",
      currentVersion: version,
    });
  });

  it("versionMismatchError(currentVersion) is the answer of a stale write", async () => {
    const { version } = (await send("GET", `/${prefix}/one/1`)).body;
    const res = await send("PUT", `/${prefix}`, { id: 1, title: "b", $cas: { version: 99 } });
    expect(res.status).toBe(409);
    expect(res.body).toEqual(versionMismatchError(version).body);
  });

  it("versionMismatchError builds the 409 body", () => {
    expect(versionMismatchError("tok-2").body).toEqual({
      statusCode: 409,
      error: "Conflict",
      message: "version_mismatch",
      code: "VERSION_MISMATCH",
      params: { currentVersion: "tok-2" },
      kind: "version_mismatch",
      currentVersion: "tok-2",
    });
  });
});

import { inspect } from "node:util";

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vite-plus/test";
import { DbError } from "@atscript/db";
import { ValidatorError } from "@atscript/typescript/utils";
import { createAdapter } from "@atscript/db-memory";
import { Get, MoostHttp } from "@moostjs/event-http";
import {
  clearGlobalWooks,
  Controller,
  defineErrorInterceptor,
  getMoostInfact,
  Intercept,
  Moost,
  setTranslator,
  useLogger,
} from "moost";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { dbErrorToHttp, validatorErrorToHttp } from "../index";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

/**
 * A refusal text an application chose (a `validateControls` /
 * `validateInsights` override) reaches the translator by that text, as it did
 * before the errors were coded (since 0.1.175): the entry is `custom`, the
 * envelope has no top-level `code`. The core's own `INVALID_QUERY` entries
 * without a code get their error's.
 */

let I18nItem: any;
let I18nPlace: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ I18nItem, I18nPlace } = await import("./fixtures/i18n.as"));
});

beforeEach(() => {
  clearGlobalWooks();
  getMoostInfact()._cleanup();
  setTranslator(undefined);
});

afterEach(() => {
  setTranslator(undefined);
});

async function boot(): Promise<THttpSend> {
  const db = createAdapter();
  const table = db.getTable(I18nItem) as any;
  await db.getAdapter(I18nItem).ensureTable();
  class Items extends AsDbController {
    protected override validateControls(controls: Record<string, unknown>, type: any) {
      if (typeof controls.$limit === "number" && controls.$limit > 5) return "At most 5 rows";
      return super.validateControls(controls, type);
    }

    protected override validateInsights(insights: Map<string, unknown>) {
      if (insights.has("code")) return "Searching by code is off";
      return super.validateInsights(insights);
    }
  }
  TableController(table, "items")(Items);
  return bootHttp(Items);
}

const de = { "accept-language": "de" };

describe("an override's refusal text is translated by its text", () => {
  it("validateControls", async () => {
    setTranslator({ en: {}, de: { "At most 5 rows": "Höchstens 5 Zeilen" } });
    const send = await boot();
    const res = await send("GET", "/items/query?$limit=9", undefined, de);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Höchstens 5 Zeilen");
    expect(res.body.code).toBeUndefined();
    expect(res.body.errors).toEqual([
      { path: "", message: "Höchstens 5 Zeilen", code: "INVALID_QUERY", custom: true },
    ]);
    // no translation for the locale: the English text
    const en = await send("GET", "/items/query?$limit=9");
    expect(en.body.message).toBe("At most 5 rows");
  });

  it("validateInsights", async () => {
    setTranslator({ en: {}, de: { "Searching by code is off": "Suche nach Code ist aus" } });
    const send = await boot();
    const res = await send("GET", "/items/query?code=x", undefined, de);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Suche nach Code ist aus");
    expect(res.body.code).toBeUndefined();
    expect(res.body.errors[0]).toMatchObject({ custom: true, code: "INVALID_QUERY" });
  });

  it("the controller's own refusals stay coded", async () => {
    setTranslator({ en: {}, de: { UNKNOWN_FIELD: 'Unbekanntes Feld "{field}"' } });
    const send = await boot();
    const res = await send("GET", "/items/query?nope=1", undefined, de);
    expect(res.body.code).toBe("UNKNOWN_FIELD");
    expect(res.body.message).toBe('Unbekanntes Feld "nope"');
    expect(res.body.errors[0].custom).toBeUndefined();
  });
});

describe("the message of an @db.index.unique is translated by its text", () => {
  const taken = "There is a place with this name already";

  async function conflict(body: Record<string, unknown>, headers?: Record<string, string>) {
    const db = createAdapter();
    const table = db.getTable(I18nPlace) as any;
    await table.ensureTable();
    await table.syncIndexes();
    class Places extends AsDbController {}
    TableController(table, "places")(Places);
    const send = await bootHttp(Places);
    await send("POST", "/places", { id: 1, name: "Park", code: "P" });
    const res = await send("POST", "/places", { id: 2, name: "Park", code: "Q", ...body }, headers);
    expect(res.status).toBe(409);
    return res.body;
  }

  const entry = (field: string) => ({
    path: field,
    code: "UNIQUE",
    params: { index: `place_${field}`, fields: [field] },
  });

  it("without a translator: the text, marked as the app's own", async () => {
    const body = await conflict({});
    expect(body).toMatchObject({ message: taken, code: "CONFLICT" });
    expect(body.errors).toEqual([{ ...entry("name"), message: taken, custom: true }]);
  });

  it("with one: by the text; the entry of the other index by its code", async () => {
    setTranslator({
      en: {},
      de: { [taken]: "Diesen Ort gibt es schon", UNIQUE: "Schon vergeben" },
    });
    const own = await conflict({}, de);
    expect(own.errors).toEqual([
      { ...entry("name"), message: "Diesen Ort gibt es schon", custom: true },
    ]);
    clearGlobalWooks();
    getMoostInfact()._cleanup();
    const coded = await conflict({ name: "Lake", code: "P" }, de);
    expect(coded.errors).toEqual([{ ...entry("code"), message: "Schon vergeben" }]);
  });

  it("a text without a translation stays, not the one of the code", async () => {
    setTranslator({ en: {}, de: { UNIQUE: "Schon vergeben" } });
    const body = await conflict({}, de);
    expect(body.message).toBe(taken);
    expect(body.errors[0].message).toBe(taken);
  });
});

describe("dbErrorToHttp", () => {
  it("gives an INVALID_QUERY entry without a code its error's", () => {
    const body = dbErrorToHttp(
      new DbError("INVALID_QUERY", [
        { path: "$rank", message: "No rank here" },
        { path: "x", message: "Unknown", code: "UNKNOWN_FIELD" },
      ]),
    ).body as any;
    expect(body.code).toBe("INVALID_QUERY");
    expect(body.errors.map((e: any) => e.code)).toEqual(["INVALID_QUERY", "UNKNOWN_FIELD"]);
  });

  it("leaves the entries of other errors as they are", () => {
    const body = dbErrorToHttp(new DbError("CONFLICT", [{ path: "id", message: "Dup" }]))
      .body as any;
    expect(body.errors[0].code).toBeUndefined();
  });
});

describe("the cause of a mapped error", () => {
  const engine = new Error("connect ECONNREFUSED 10.0.0.7");
  const entry = { path: "", message: "The data store failed" };
  const store = new DbError("STORE_FAILED", [entry], undefined, { cause: engine });
  const validation = new ValidatorError([{ path: "name", message: "Required" }]);

  it("is the original error", () => {
    const refused = new DbError("RULE_VIOLATION", [entry]);
    const nested = new DbError("INVALID_QUERY", [{ ...entry, code: "ISOLATION_MISMATCH" }]);
    for (const error of [store, refused, nested]) {
      expect(dbErrorToHttp(error).cause).toBe(error);
    }
    expect(validatorErrorToHttp(validation)?.cause).toBe(validation);
  });

  it("is not part of the error's JSON", () => {
    const http = dbErrorToHttp(store);
    expect(Object.keys(http)).not.toContain("cause");
    expect(JSON.stringify([http, http.body])).not.toContain("ECONNREFUSED");
  });

  it.each(["application/json", "text/html", "text/plain"])(
    "is for the app's log and its transformErrorBody, not for the client: %s",
    async (accept) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const seen: unknown[] = [];
      const mapErrors = defineErrorInterceptor((error, reply) => {
        if (!(error instanceof DbError)) return;
        const http = dbErrorToHttp(error);
        if (http.body.statusCode >= 500) useLogger("db").error(inspect(error));
        reply(http);
      });
      @Controller("own")
      @Intercept(mapErrors)
      class Own {
        @Get("fail")
        fail() {
          throw store;
        }
      }
      const http = new MoostHttp({
        transformErrorBody: (body, error) => {
          seen.push(error.cause);
          return body;
        },
      });
      const app = new Moost();
      app.adapter(http);
      await app.registerControllers(Own).init();
      const res = (await http.request("/own/fail", { headers: { accept } }))!;
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).toContain("The data store failed");
      expect(text).not.toContain("ECONNREFUSED");
      expect(seen).toEqual([store]);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0]![0])).toContain("ECONNREFUSED");
      logged.mockRestore();
    },
  );
});

describe("validatorErrorToHttp", () => {
  it("answers a ValidatorError as a controller does, and no other error", () => {
    const errors = [{ path: "name", message: "Required" }];
    const http = validatorErrorToHttp(new ValidatorError(errors));
    expect(http?.body).toMatchObject({ statusCode: 400, errors });
    expect(validatorErrorToHttp(new DbError("CONFLICT", []))).toBeUndefined();
    expect(validatorErrorToHttp(new Error("x"))).toBeUndefined();
  });
});

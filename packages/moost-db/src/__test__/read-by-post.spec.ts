/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { request } from "node:http";
import { gzipSync } from "node:zlib";

import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { createAdapter } from "@atscript/db-memory";
import { HttpError, MoostHttp, Post, Url } from "@moostjs/event-http";
import { useHeaders, useRequest, useResponse } from "@wooksjs/event-http";
import {
  Controller,
  defineAfterInterceptor,
  defineBeforeInterceptor,
  Inherit,
  Intercept,
  Moost,
  getMoostInfact,
  getMoostMate,
} from "moost";

import { AsDbController } from "../as-db.controller";
import { AsJsonValueHelpController } from "../as-json-value-help.controller";
import type { TDbRequestContext } from "../as-readable.controller";
import { TableController } from "../decorators";
import { prepareFixtures } from "./test-utils";

/**
 * `POST /query`, `/pages`, `/geo` with `{ q }`: the query of a GET that is too
 * long for an address. The GET route of the same path answers it, so whatever
 * an app has put on that route counts.
 */

let IrepNote: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ IrepNote } = await import("./fixtures/insert-representation.as"));
});

const ROWS = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  title: `note ${i + 1}`,
  secret: "s",
  tenant: i % 2 ? "b" : "a",
}));

/** Which routes ran, in order: `GET guard`, `POST global`, … */
let ran: string[];
const note = (what: string) =>
  defineBeforeInterceptor(() => {
    ran.push(`${useRequest().method} ${what}`);
  });

let stop: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

let SEQ = 0;

async function boot(
  make: (Base: typeof AsDbController) => Function = (Base) => Base,
  options = {},
) {
  getMoostInfact()._cleanup();
  ran = [];
  const notes = createAdapter().getTable(IrepNote);
  await notes.insertMany(structuredClone(ROWS));
  const prefix = `rbp${++SEQ}`;

  @Inherit()
  class Base extends AsDbController {
    protected prepareRequest(ctx: TDbRequestContext) {
      ran.push(`prepare ${ctx.endpoint}`);
      if (useHeaders().authorization === "no") throw new HttpError(403, "not yours");
    }
    protected override transformProjection(projection?: any): any {
      return projection ?? { secret: 0 };
    }
  }
  const app = new Moost();
  const http = new MoostHttp(options);
  app.adapter(http);
  app.applyGlobalInterceptors(note("global"));
  @TableController(notes, prefix)
  @Inherit()
  class Notes extends (make(Base as never) as typeof AsDbController) {}
  app.registerControllers(Notes);
  await app.init();
  await http.listen(0, "127.0.0.1");
  const server = http.getHttpApp().getServer() as { address(): { port: number } };
  stop = () => http.getHttpApp().close();
  const base = `http://127.0.0.1:${server.address().port}/${prefix}`;
  const send = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}/${path}`, init);
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
  };
  const post = (path: string, q: unknown, headers: Record<string, string> = {}) =>
    send(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ q }),
    });
  return {
    get: send,
    send: Object.assign(send, { url: (path: string) => `${base}/${path}` }),
    post,
  };
}

describe("reading by POST", () => {
  it("answers what GET answers", async () => {
    const { get, post } = await boot();
    for (const [path, q] of [
      ["query", ""],
      ["query", "tenant=a&$sort=-id&$limit=3"],
      ["query", "$count=true"],
      ["query", "$groupBy=tenant&$select=tenant,count(*):n"],
      ["pages", "tenant=b&$size=4&$page=2"],
      ["query", "title=note%201"],
      ["query", "nope=1"],
      ["query", "tenant={"],
      ["geo", "$center=1,2"],
    ] as const) {
      const [a, b] = [await get(`${path}?${q}`), await post(path, q)];
      expect(b.body, `${path} ${q}`).toEqual(a.body);
      expect(b.status, `${path} ${q}`).toBe(a.status);
      expect(b.headers.get("content-type")).toBe(a.headers.get("content-type"));
    }
    expect((await post("query", "?tenant=a")).body).toHaveLength(15);
  });

  it("takes a query that no address can hold", async () => {
    const { get, post } = await boot();
    const ids = Array.from({ length: 5000 }, (_, i) => i + 1).join(",");
    const res = await post("query", `id{${ids}}&title=note 7`);
    expect(res.body).toEqual([{ id: 7, title: "note 7", tenant: "a", status: "draft" }]);
    expect((await get(`query?id{${ids}}`)).status).toBe(431);
  });

  it("runs the guards and the override of the GET route", async () => {
    const { post } = await boot((Base) => {
      @Inherit()
      class Own extends Base {
        @Intercept(note("guard"))
        override async query(@Url() url: string) {
          ran.push(url.slice(url.indexOf("?")));
          const rows = (await super.query(url)) as any[];
          return rows.slice(0, 1) as never;
        }
      }
      return Own;
    });
    expect((await post("query", "tenant=a")).body).toHaveLength(1);
    expect(ran).toEqual(["POST global", "GET global", "GET guard", "?tenant=a", "prepare query"]);
    const refused = await post("query", "tenant=a", { authorization: "no" });
    expect([refused.status, refused.body.message]).toEqual([403, "not yours"]);
  });

  it("passes on headers, cookies and a status, each once", async () => {
    const { post } = await boot((Base) => {
      const mark = defineAfterInterceptor(() => {
        const response = useResponse();
        response.setHeader("x-total", "30");
        response.setCookie("seen", "1");
        response.setCookie("last", "2");
        response.status = 206;
      });
      @Inherit()
      class Own extends Base {
        @Intercept(mark)
        override query(@Url() url: string) {
          return super.query(url);
        }
      }
      return Own;
    });
    const res = await post("query", "$limit=1");
    expect([res.status, res.headers.get("x-total")]).toEqual([206, "30"]);
    expect(res.headers.getSetCookie().map((c) => c.split(";")[0])).toEqual(["seen=1", "last=2"]);
  });

  it("answers a conditional request in full", async () => {
    const { post } = await boot();
    const res = await post("query", "$limit=1", { "if-none-match": "*" });
    expect([res.status, res.body.length]).toEqual([200, 1]);
  });

  it("compresses the answer once", async () => {
    const { send } = await boot(undefined, { compression: { threshold: 1 } });
    const res = await send("query", {
      method: "POST",
      headers: { "content-type": "application/json", "accept-encoding": "gzip" },
      body: JSON.stringify({ q: "" }),
    });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.body).toHaveLength(30);
  });

  it("passes on an answer that is no JSON as it is", async () => {
    const { send } = await boot((Base) => {
      @Inherit()
      class Own extends Base {
        override query(): never {
          const lines = new Response("1\n2\n", { headers: { "content-type": "text/csv" } });
          return lines as never;
        }
      }
      return Own;
    });
    const res = await fetch(send.url("query"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"q":""}',
    });
    expect([res.headers.get("content-type"), await res.text()]).toEqual(["text/csv", "1\n2\n"]);
  });

  it("refuses what is no query", async () => {
    const { send, post } = await boot();
    const status = async (body: string, type = "application/json") =>
      (await send("query", { method: "POST", headers: { "content-type": type }, body })).status;
    for (const body of [
      "",
      "[]",
      "null",
      '"tenant=a"',
      "{}",
      '{"q":1}',
      '{"q":["tenant=a"]}',
      "{",
    ]) {
      expect(await status(body), body).toBe(400);
    }
    expect(await status("q=tenant%3Da", "application/x-www-form-urlencoded")).toBe(415);
    expect(await status("tenant=a", "text/plain")).toBe(415);
    // Raw, it would cut off what stands behind it
    const cut = await post("query", "title=x#&tenant=a");
    expect([cut.status, cut.body.message]).toEqual([400, expect.stringContaining("%23")]);
    // …and these would vanish
    for (const q of ["title=a\nb", "title=a\tb"]) expect((await post("query", q)).status).toBe(400);
    expect(await status('{"q":""}', "application/json, application/json")).toBe(200);
    expect(await status('{"q":""}', "application/jsonp")).toBe(415);
    expect(await status(JSON.stringify({ q: `title=${"x".repeat(1_100_000)}` }))).toBe(413);
  });

  it("a route of the app at the same path stays, also when it refuses", async () => {
    for (const path of ["query", "/query"]) {
      const { get, post } = await boot((Base) => {
        @Inherit()
        class Own extends Base {
          @Post("pages")
          refuse() {
            throw new HttpError(403, "not yours");
          }
          @Post(path)
          search() {
            return { own: true };
          }
          @Post("geo/more")
          more() {}
        }
        return Own;
      });
      expect((await post("query", "tenant=a")).body).toEqual({ own: true });
      const refused = await post("pages", "tenant=a");
      expect([refused.status, refused.body.message]).toEqual([403, "not yours"]);
      expect((await get("query?tenant=a")).body).toHaveLength(15);
      // The client would send its reads to the route of the app.
      expect((await get("meta")).body.readsByPost).toBeUndefined();
    }
  });

  it("the route of a subclass takes nothing from its parent", async () => {
    getMoostInfact()._cleanup();
    const notes = createAdapter().getTable(IrepNote);
    @TableController(notes, "rbp-parent")
    class Parent extends AsDbController {}
    @TableController(notes, { prefix: "rbp-child", canonical: false })
    @Inherit()
    class Child extends Parent {
      @Post("query")
      own() {
        return { own: true };
      }
    }
    const app = new Moost();
    const http = new MoostHttp();
    app.adapter(http);
    app.registerControllers(Parent, Child);
    await app.init();
    const read = async (prefix: string) =>
      (await http.request(`/${prefix}/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"q":""}',
      }))!.json();
    expect(await read("rbp-parent")).toEqual([]);
    expect(await read("rbp-child")).toEqual({ own: true });
  });

  it("runs the GET route of its own path only", async () => {
    getMoostInfact()._cleanup();
    const notes = createAdapter().getTable(IrepNote);
    const seen: string[] = [];
    @Inherit()
    class Notes extends AsDbController {
      protected prepareRequest() {
        seen.push(useRequest().url!);
      }
    }
    @TableController(notes, "rbpt/:tenant/notes")
    @Inherit()
    class Tenants extends Notes {}
    @TableController(notes, { prefix: "notes", canonical: false })
    @Inherit()
    class All extends Notes {}
    const app = new Moost();
    const http = new MoostHttp();
    app.adapter(http);
    app.registerControllers(Tenants, All);
    await app.init();
    await http.listen(0, "127.0.0.1");
    const { port } = (http.getHttpApp().getServer() as any).address();
    stop = () => http.getHttpApp().close();
    const post = (path: string) =>
      new Promise<number>((done, fail) => {
        const headers = { "content-type": "application/json" };
        const req = request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
          res.resume();
          done(res.statusCode!);
        });
        req.on("error", fail).end('{"q":""}');
      });
    expect(await post("/rbpt/a%20b{1}/notes/query")).toBe(200);
    expect(seen.map(decodeURI)).toEqual(["/rbpt/a b{1}/notes/query"]);
    seen.length = 0;
    for (const tenant of ["..", "%2e%2e", ".%2E", ".", "%2e", "a\\b", "x#"]) {
      expect(await post(`/rbpt/${tenant}/notes/query`), tenant).toBe(400);
    }
    // A filter in the address would be left out
    expect(await post("/rbpt/a/notes/query?tenant=a")).toBe(400);
    expect(seen).toEqual([]);
  });

  it("the GET route sees the same client", async () => {
    const seen: unknown[] = [];
    const { post } = await boot((Base) => {
      @Inherit()
      class Own extends Base {
        override query(): never {
          const { raw, getIp } = useRequest();
          seen.push(raw.socket.remoteAddress, getIp({ trustProxy: false }), raw.headers.host);
          return [] as never;
        }
      }
      return Own;
    });
    await post("query", "");
    expect(seen).toEqual(["127.0.0.1", "127.0.0.1", expect.stringMatching(/^127\.0\.0\.1:/)]);
  });

  it("passes on an answer that is compressed already", async () => {
    const { send } = await boot((Base) => {
      @Inherit()
      class Own extends Base {
        override query(): never {
          const headers = { "content-type": "application/json", "content-encoding": "gzip" };
          return new Response(gzipSync('["zipped"]'), { headers }) as never;
        }
      }
      return Own;
    });
    const headers = { "content-type": "application/json" };
    expect((await send("query", { method: "POST", headers, body: '{"q":""}' })).body).toEqual([
      "zipped",
    ]);
  });

  it("refuses more conditions and values than any database takes", async () => {
    const { get, post } = await boot();
    const many = (length: number, text: string) => Array.from({ length }, () => text);
    expect((await post("query", many(5000, "id=1").join("^"))).status).toBe(200);
    expect((await post("query", `id{${many(29_000, "1").join(",")}}`)).status).toBe(200);
    for (const q of [
      many(5001, "id=1").join("^"),
      `$having=${many(5001, "n>1").join("^")}&$groupBy=tenant&$select=tenant,count(*):n`,
      `id{${many(30_001, "1").join(",")}}`,
    ]) {
      const res = await post("query", q);
      expect([res.status, res.body.message]).toEqual([400, expect.stringMatching(/at most/)]);
    }
    expect((await get("query?id=1^id=2")).body).toHaveLength(2);
  });

  it("names the handler of the GET route it runs, for permissions named after handlers", () => {
    const read = (ctor: Function, method: string) =>
      getMoostMate().read(ctor.prototype as object, method) as {
        atscript_db_runs?: string;
        handlers?: { method?: string; path?: string }[];
      };
    for (const ctor of [AsDbController, AsJsonValueHelpController]) {
      const twins = ["queryByPost", "pagesByPost", "geoByPost"].filter((m) => m in ctor.prototype);
      expect(twins.length).toBeGreaterThan(1);
      for (const twin of twins) {
        const { atscript_db_runs: runs, handlers } = read(ctor, twin);
        const get = read(ctor, runs!).handlers!.map(({ method, path }) => [method, path]);
        expect(get, twin).toEqual([["GET", handlers![0]!.path]]);
      }
    }
  });

  it("/meta tells the client", async () => {
    const { get } = await boot();
    expect((await get("meta")).body.readsByPost).toBe(true);
  });
});

const ROWS_VH = [
  { attribute: "status", value: "a", label: "Active" },
  { attribute: "status", value: "b", label: "Blocked" },
];

describe("reading value help by POST", () => {
  it("answers what GET answers", async () => {
    getMoostInfact()._cleanup();
    const prefix = `rbpvh${++SEQ}`;
    const { VhDict } = (await import("./fixtures-vh/vh-dict.as")) as any;
    @Controller(prefix)
    @Inherit()
    class Statuses extends AsJsonValueHelpController {
      constructor(app: Moost) {
        super(VhDict, ROWS_VH as never, app);
      }
    }
    const app = new Moost();
    const http = new MoostHttp();
    app.adapter(http);
    app.registerControllers(Statuses);
    await app.init();
    const json = async (path: string, init?: RequestInit) =>
      (await http.request(`/${prefix}/${path}`, init))!.json();
    for (const path of ["query", "pages"]) {
      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: "value=b" }),
      };
      const got = await json(path, init);
      expect(JSON.stringify(got)).toContain("Blocked");
      expect(got).toEqual(await json(`${path}?value=b`));
    }
    expect(((await json("meta")) as any).readsByPost).toBe(true);
  });
});

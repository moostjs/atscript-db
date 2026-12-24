/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { createAdapter } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { SchemaSync } from "@atscript/db/sync";
import { Post } from "@moostjs/event-http";
import { clearGlobalWooks, getMoostInfact, Inherit } from "moost";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { DbActionID } from "../actions/db-action-id.decorator";
import { DbAction } from "../actions/db-action.decorator";
import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// `actionFieldVisible`: a request listing several actions judges each on the
// fields that action may see. `keptOnReplace`: the fields a PUT leaves as stored.

let AfDoc: any;
let AfRow: any;
let table: any;
let http: THttpSend;
/** Per action, the paths it may not see. */
let hidden: Record<string, string[]>;
let requestHidden: string[];
let kept: string[] | undefined;
let judged: Record<string, unknown[]>;

const under = (paths: readonly string[], path: string) =>
  paths.some((p) => path === p || path.startsWith(`${p}.`));

const rule = (name: string) => ({
  label: name,
  requiredFields: ["secret", "info"],
  disabled: (rows: Array<{ secret?: string }>) => {
    judged[name] = structuredClone(rows);
    return rows.map((r) => (r.secret ? `secret is ${r.secret}` : false));
  },
});

beforeAll(async () => {
  await prepareFixtures();
  ({ AfDoc, AfRow } = await import("./fixtures/action-fields.as"));
});

beforeEach(async () => {
  getMoostInfact()._cleanup();
  clearGlobalWooks();
  hidden = {};
  requestHidden = [];
  kept = undefined;
  judged = {};
  const space = createAdapter();
  table = space.getTable(AfDoc);
  await table.ensureTable();
  await table.insertOne({ id: 1, code: "c1", title: "t", secret: "s1", info: { a: "A", b: "B" } });

  @TableController(table, "docs")
  @Inherit()
  class Docs extends AsDbController {
    protected override hasField(path: string): boolean {
      return super.hasField(path) && !under(requestHidden, path);
    }
    protected override actionFieldVisible(action: string) {
      const paths = hidden[action];
      return paths && ((path: string) => !under(paths, path));
    }
    protected override keptOnReplace() {
      return kept;
    }
    @Post("actions/close")
    @DbAction("close", rule("close"))
    close(@DbActionID() id: unknown) {
      return { id };
    }
    @Post("actions/open")
    @DbAction("open", rule("open"))
    open(@DbActionID() id: unknown) {
      return { id };
    }
  }
  http = await bootHttp(Docs);
});

describe("actionFieldVisible", () => {
  const reason = "secret is s1";

  it("GET /meta/actions/:id judges each action on its own fields", async () => {
    hidden = { close: ["secret", "info.b"] };
    const res = await http("GET", "/docs/meta/actions/1");
    expect(res.body).toEqual({ actions: ["close"], disabledReasons: { open: reason } });
    expect(judged.close).toEqual([{ id: 1, info: { a: "A" } }]);
    expect(judged.open).toEqual([{ id: 1, secret: "s1", info: { a: "A", b: "B" } }]);
  });

  it.each(["/docs/query?$actions=true", "/docs/one/1?$actions=true", "/docs/pages?$actions=true"])(
    "GET %s does too, whatever the read selects",
    async (url) => {
      hidden = { close: ["secret", "info.b"] };
      for (const select of ["", "&$select=id,secret,info"]) {
        const res = await http("GET", url + select);
        const row = Array.isArray(res.body) ? res.body[0] : (res.body.data?.[0] ?? res.body);
        expect(row).toMatchObject({ $actions: ["close"], $disabledReasons: { open: reason } });
        expect(judged.close).toEqual([{ id: 1, info: { a: "A" } }]);
      }
    },
  );

  it("an id naming the row by a key an action does not see lists it no more", async () => {
    hidden = { open: ["secret"], close: ["code", "secret"] };
    expect((await http("GET", "/docs/meta/actions/1")).body).toEqual({
      actions: ["close", "open"],
    });
    expect((await http("GET", "/docs/meta/actions?code=c1")).body).toEqual({ actions: ["open"] });
    expect((await http("GET", "/docs/meta/actions?code=nope")).body).toEqual({ actions: [] });
    hidden.open = ["code"];
    expect((await http("GET", "/docs/meta/actions?code=c1")).body).toEqual({ actions: [] });
  });

  it("only narrows what the request may see", async () => {
    requestHidden = ["secret"];
    hidden = { close: [] };
    expect((await http("GET", "/docs/meta/actions/1")).body).toEqual({
      actions: ["close", "open"],
    });
  });
});

describe("an action's own route", () => {
  it("judges it without the hidden part of a required object", async () => {
    requestHidden = ["secret", "info.b"];
    const res = await http("POST", "/docs/actions/close", { ids: { id: 1 } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(judged.close).toEqual([{ id: 1, info: { a: "A" } }]);
  });

  it("a hidden unique key names no row: a stored value answers like a missing one and an unknown key", async () => {
    @TableController(table, "plain")
    class Plain extends AsDbController {
      protected override hasField(path: string): boolean {
        return super.hasField(path) && !under(requestHidden, path);
      }
      @Post("actions/plain")
      @DbAction("plain", { label: "plain" })
      plain(@DbActionID() id: unknown) {
        return { id };
      }
    }
    const plain = await bootHttp(Plain);
    const ask = (action: string, ids: object) =>
      action === "plain"
        ? plain("POST", "/plain/actions/plain", { ids })
        : http("POST", `/docs/actions/${action}`, { ids });
    expect((await ask("plain", { code: "c1" })).status).toBe(201);
    requestHidden = ["code"];
    for (const action of ["close", "plain"]) {
      const [stored, missing, unknown] = [
        await ask(action, { code: "c1" }),
        await ask(action, { code: "nope" }),
        await ask(action, { zz: "c1" }),
      ];
      expect(stored.status).toBe(400);
      expect(stored.body).toEqual(missing.body);
      expect(stored.body).toEqual(unknown.body);
      expect(JSON.stringify(stored.body)).not.toContain("code]");
      expect((await ask(action, { id: 1 })).status).toBe(action === "plain" ? 201 : 409);
    }
  });
});

describe("keptOnReplace", () => {
  it("PUT keeps the named fields a row leaves out, single and bulk", async () => {
    await table.insertOne({ id: 2, code: "c2", secret: "s2", info: { a: "A2", b: "B2" } });
    kept = ["code", "secret", "info.b"];
    const one = await http("PUT", "/docs", { id: 1, title: "x", info: { a: "new" } });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(await table.findById(1)).toEqual({
      id: 1,
      code: "c1",
      title: "x",
      secret: "s1",
      info: { a: "new", b: "B" },
    });
    const many = await http("PUT", "/docs", [{ id: 1 }, { id: 2, secret: "own" }]);
    expect(many.status, JSON.stringify(many.body)).toBe(200);
    expect(await table.findById(1)).toEqual({
      id: 1,
      code: "c1",
      secret: "s1",
      info: { a: "new", b: "B" },
    });
    expect(await table.findById(2)).toEqual({
      id: 2,
      code: "c2",
      secret: "own",
      info: { a: "A2", b: "B2" },
    });
  });

  it("through a writable view: the view's own fields are no fields of the table to keep", async () => {
    const space = createSqlite(":memory:");
    try {
      await new SchemaSync(space).run([AfDoc, AfRow], { force: true });
      const docs = space.getTable(AfDoc);
      await docs.insertOne({ id: 1, code: "c1", secret: "s1" } as never);
      kept = ["code", "secret", "doubled"];
      @TableController(space.getView(AfRow) as never, "rows")
      class Rows extends AsDbController {
        protected override keptOnReplace() {
          return kept;
        }
      }
      const send = await bootHttp(Rows);
      const put = await send("PUT", "/rows", { id: 1, title: "x" });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(await docs.findById(1 as never)).toMatchObject({
        code: "c1",
        title: "x",
        secret: "s1",
      });
      kept = ["nope"];
      expect((await send("PUT", "/rows", { id: 1, code: "c" })).status).toBe(400);
    } finally {
      await space.close();
    }
  });

  it("none named: a plain replace", async () => {
    expect((await http("PUT", "/docs", { id: 1, title: "x" })).status).toBe(400);
    expect((await http("PUT", "/docs", { id: 1, code: "c9" })).status).toBe(200);
    expect(await table.findById(1)).toEqual({ id: 1, code: "c9" });
  });
});

import { createAdapter } from "@atscript/db-sqlite";
import type { DbSpace } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";
import { current } from "@wooksjs/event-core";
import { setControllerContext } from "moost";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { AsDbController } from "../as-db.controller";
import { buildThinInterceptor } from "../actions/gate-interceptor";
import { dbActionIdSlot } from "../actions/id-cache";
import { runInActionCtx } from "./actions-test-utils";
import { createMockApp, prepareFixtures } from "./test-utils";

/**
 * A unique `@db.writeOnly` field names no row over HTTP: a client could try
 * values, learn which one is stored, and change or delete the row it hits.
 * The answer is the one for a field that is no key at all.
 */

let WoKeyUser: any;
let WoKeyUserRow: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ WoKeyUser, WoKeyUserRow } = await import("./fixtures/write-only-key.as"));
});

/** What the call answered or threw. */
const outcome = async (run: () => unknown): Promise<unknown> => {
  try {
    return await run();
  } catch (error) {
    return error;
  }
};
const statusOf = (answer: unknown) =>
  answer instanceof HttpError ? answer.body.statusCode : answer;
/** An answer as text, with the tried value taken out. */
const text = (answer: unknown, ...values: string[]) =>
  values.reduce(
    (out, value) => out.split(value).join("<value>"),
    answer instanceof HttpError ? JSON.stringify(answer.body) : String(answer),
  );

const spaces: DbSpace[] = [];
afterEach(async () => {
  for (const space of spaces.splice(0)) await space.close();
});

describe.each([
  { name: "table", bound: (space: DbSpace) => space.getTable(WoKeyUser) },
  { name: "writable view", bound: (space: DbSpace) => space.getView(WoKeyUserRow) },
])("a unique write-only field is no key over HTTP: $name", ({ bound }) => {
  async function boot() {
    const space = createAdapter(":memory:");
    spaces.push(space);
    const users = space.getTable(WoKeyUser);
    await users.ensureTable();
    await users.syncIndexes();
    const readable = bound(space);
    if (readable.isView) await space.getAdapter(WoKeyUserRow).ensureTable();
    await users.insertOne({
      id: 1,
      email: "a@x",
      name: "Ann",
      store: "s1",
      pin: "7341",
      card: "C-9",
    } as never);
    const controller = new AsDbController(createMockApp(), readable as any);
    const stored = () => users.findOne({ filter: { id: 1 } } as never) as Promise<any>;
    return { controller, stored, users };
  }

  it("GET /one/:id answers the right value like a wrong one", async () => {
    const { controller } = await boot();
    const hit = await outcome(() => controller.getOne("7341", ""));
    const miss = await outcome(() => controller.getOne("9999", ""));
    expect(statusOf(hit)).toBe(404);
    expect(text(hit, "7341")).toBe(text(miss, "9999"));
  });

  it.each([{ pin: "7341" }, { store: "s1", card: "C-9" }])(
    "GET /one, DELETE and /meta/actions by %j answer like ?nope=x",
    async (key) => {
      const { controller, stored } = await boot();
      const query = key as Record<string, string>;
      const url = `?${new URLSearchParams(query)}`;
      for (const call of [
        (q: Record<string, string>, u: string) => controller.getOneComposite(q, u),
        (q: Record<string, string>) => controller.removeComposite(q),
      ]) {
        const hit = await outcome(() => call(query, url));
        expect(statusOf(hit)).toBe(400);
        expect(text(hit)).toBe(text(await outcome(() => call({ nope: "x" }, "?nope=x"))));
      }
      expect(controller.idSource.identifications.map((i) => i.fields)).toEqual([["id"], ["email"]]);
      expect(await stored()).toMatchObject({ name: "Ann" });
    },
  );

  it("PATCH and DELETE /:id change no row", async () => {
    const { controller, stored } = await boot();
    expect(await outcome(() => controller.update({ pin: "7341", name: "Eve" }))).toBeInstanceOf(
      Error,
    );
    expect(statusOf(await outcome(() => controller.remove("7341")))).toBe(404);
    expect(await stored()).toMatchObject({ name: "Ann" });
  });

  it("an action takes no id by it", async () => {
    const { controller } = await boot();
    const load = (body: string) =>
      runInActionCtx(body, async () => {
        setControllerContext(controller as never, "query", "/c/act");
        await buildThinInterceptor({}).before!(() => {});
        return outcome(() => current().get(dbActionIdSlot));
      });
    const hit = await load('{"ids":{"pin":"7341"}}');
    expect(hit).toBeInstanceOf(Error);
    expect((hit as Error).message).toBe(((await load('{"ids":{"nope":"x"}}')) as Error).message);
    expect((hit as Error).message).not.toMatch(/pin|card/);
  });

  it("the primary key and a readable unique key still name the row", async () => {
    const { controller, stored } = await boot();
    expect(await controller.getOne("1", "")).toMatchObject({ id: 1 });
    expect(await controller.getOneComposite({ email: "a@x" }, "?email=a@x")).toMatchObject({
      id: 1,
    });
    await controller.update({ email: "a@x", name: "Bea" });
    expect(await stored()).toMatchObject({ name: "Bea" });
    expect(await controller.remove("a@x")).toEqual({ deletedCount: 1 });
  });

  it("server code still finds the row by it", async () => {
    const { users } = await boot();
    expect(await users.findOne({ filter: { pin: "7341" } } as never)).toMatchObject({ id: 1 });
    expect(await users.findById({ pin: "7341" } as never)).toMatchObject({ id: 1 });
  });
});

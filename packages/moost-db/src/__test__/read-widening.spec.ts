/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { createAdapter as createMemory } from "@atscript/db-memory";
import type { FilterExpr, UniqueryControls } from "@atscript/db";
import { Post } from "@moostjs/event-http";
import { getMoostInfact, Inherit } from "moost";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { DbAction } from "../actions/db-action.decorator";
import { DbActionIDs } from "../actions/db-action-ids.decorator";
import { excludeFilter } from "../actions/query-target";
import { findRowsByIds } from "../actions/rows-by-id";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

/**
 * What a read loads for the server only never reaches the response, and what
 * a client passes as a row count or a target exclusion is taken literally —
 * also past an engine's bound-value limit.
 */

const ROWS = 12;

describe.each([
  { name: "sqlite", create: () => createSqlite(":memory:"), sql: true },
  { name: "memory", create: () => createMemory(), sql: false },
])("reads over HTTP — $name", ({ name, create, sql }) => {
  let send: THttpSend;
  let space: ReturnType<typeof createSqlite>;
  const get = (path: string) => send("GET", `/${name}-${path}`);

  beforeAll(async () => {
    await prepareFixtures();
    const { WcUser, WcPost } = await import("./fixtures/with-client-rules.as");
    getMoostInfact()._cleanup();
    space = create() as ReturnType<typeof createSqlite>;
    if (sql) for (const t of [WcUser, WcPost]) await space.getAdapter(t).ensureTable();
    const posts = space.getTable(WcPost);
    await posts.insertMany(
      Array.from({ length: ROWS }, (_, i) => ({
        id: i + 1,
        title: `t${i + 1}`,
        status: "open",
        addr: i === 11 ? undefined : { city: `C${i + 1}`, zip: `Z${i + 1}` },
        code: i % 4 === 3 ? undefined : `c${i + 1}`,
      })) as never,
    );

    @TableController(posts, `${name}-posts`)
    @Inherit()
    class Posts extends AsDbController {
      @Post("actions/ship")
      @DbAction("ship", {
        label: "Ship",
        requiredFields: ["addr.city", "status"],
        disabled: (rows: any[]) => rows.map((r) => r.addr?.city === "C2"),
      } as never)
      ship(@DbActionIDs() ids: unknown[]) {
        return { ids };
      }

      @Post("actions/archive")
      @DbAction("archive", { label: "Archive", queryTarget: true })
      archive(@DbActionIDs() ids: unknown[]) {
        return { ids };
      }
    }

    @TableController(posts, `${name}-hiding`)
    @Inherit()
    class Hiding extends AsDbController {
      protected override transformProjection(select?: UniqueryControls["$select"]) {
        return select ?? ({ "addr.city": 0, "addr.zip": 0 } as UniqueryControls["$select"]);
      }

      @Post("actions/ship")
      @DbAction("ship", {
        label: "Ship",
        requiredFields: ["addr.city"],
        disabled: (rows: any[]) => rows.map(() => false),
      } as never)
      ship(@DbActionIDs() ids: unknown[]) {
        return { ids };
      }
    }
    send = await bootHttp(Posts, Hiding);
  });

  afterAll(() => space.close());

  describe("$actions strips nested requiredFields by path", () => {
    const strip = ({ $actions: _actions, ...row }: Record<string, unknown>) => row;

    it.each([
      "$select=id",
      "$select=id,addr.zip",
      "$select=id,addr.city",
      "$select=id,addr",
      "$select=-addr.city",
      "$select=-addr.city,-addr.zip",
    ])("%s: the same row with and without $actions", async (select) => {
      for (const id of [1, 2, ROWS]) {
        const urls: Array<[string, (body: any) => any]> = [
          [`query?id=${id}&`, (b) => b[0]],
          [`pages?id=${id}&`, (b) => b.data[0]],
          [`one/${id}?`, (b) => b],
        ];
        for (const [url, row] of urls) {
          const plain = row((await get(`posts/${url}${select}`)).body);
          const augmented = row((await get(`posts/${url}${select}&$actions=true`)).body);
          expect(strip(augmented), `${url}${select}`).toEqual(plain);
          expect(augmented.$actions).toEqual(id === 2 ? ["archive"] : ["ship", "archive"]);
        }
      }
    });

    it("a field transformProjection leaves out stays out", async () => {
      const plain = (await get("hiding/query?id=1")).body[0];
      expect(plain).not.toHaveProperty("addr");
      const augmented = (await get("hiding/query?id=1&$actions=true")).body[0];
      expect(augmented).toEqual({ ...plain, $actions: ["ship"] });
    });
  });

  describe("row counts", () => {
    it("$limit=0 returns no rows; without $limit all come", async () => {
      expect(await get("posts/query?$limit=0")).toMatchObject({ status: 200, body: [] });
      expect((await get("posts/query")).body).toHaveLength(ROWS);
      expect((await get("posts/query?$limit=0&$select=nope")).status).toBe(400);
    });

    it.each([
      "query?$limit=1e30",
      "query?$skip=1e30",
      "query?$limit=9007199254740993",
      "query?$with=author($limit=1e30)",
      "query?$select=status,count(*):n&$groupBy=status&$limit=1e30",
      "pages?$page=99999999999999999999999",
      "pages?$page=2&$size=99999999999999999999999",
    ])("%s → 400", async (url) => {
      const res = await get(`posts/${url}`);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
    });

    it("a page past the end is empty", async () => {
      expect((await get("posts/pages?$page=99999999&$size=10")).body).toMatchObject({
        data: [],
        count: ROWS,
      });
    });
  });

  describe("a query target's exclude", () => {
    const archived = async (exclude: unknown[]) => {
      const res = await send("POST", `/${name}-posts/actions/archive`, {
        query: { q: "id<=8", exclude },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body.ids.map((id: { id: number }) => id.id);
    };

    it("by a nullable unique key keeps the rows without one", async () => {
      expect(await archived([{ code: "c1" }])).toEqual([2, 3, 4, 5, 6, 7, 8]);
      expect(await archived([{ code: "c1" }, { code: "c3" }, { id: 4 }])).toEqual([2, 5, 6, 7, 8]);
    });

    it("by primary key", async () => {
      expect(await archived([{ id: 1 }, { id: 8 }])).toEqual([2, 3, 4, 5, 6, 7]);
    });
  });
});

describe("excludeFilter", () => {
  it("lets rows without a value in by name, per set of fields; an id naming null still excludes", () => {
    expect(excludeFilter([], ["id"])).toBeUndefined();
    expect(excludeFilter([{ id: 1 }, { id: 2 }], ["id"])).toEqual({
      $not: { $or: [{ id: 1 }, { id: 2 }] },
    });
    expect(excludeFilter([{ a: 1, b: 2 }, { id: 1 }, { a: null }], ["id"])).toEqual({
      $and: [
        { $or: [{ a: null }, { b: null }, { $not: { $or: [{ a: 1, b: 2 }] } }] },
        { $not: { $or: [{ id: 1 }, { a: null }] } },
      ],
    });
  });
});

describe("findRowsByIds past an engine's bound-value limit", () => {
  it("reads in parts and answers in request order", async () => {
    const space = createSqlite(":memory:");
    const { WcUser, WcPost } = await import("./fixtures/with-client-rules.as");
    for (const t of [WcUser, WcPost]) await space.getAdapter(t).ensureTable();
    const posts = space.getTable(WcPost);
    const N = 40_000;
    await posts.insertMany(
      Array.from({ length: N }, (_, i) => ({
        id: i + 1,
        title: "t",
        status: i % 2 ? "a" : "b",
      })) as never,
    );
    const ids = Array.from({ length: N }, (_, i) => ({ id: N - i }));
    const rows = await findRowsByIds(posts as never, ids, { status: "a" } as FilterExpr, []);
    expect(rows).toHaveLength(N);
    expect(rows.every((row, i) => row?.id === ((N - i) % 2 ? undefined : N - i))).toBe(true);
    await space.close();
  });
});

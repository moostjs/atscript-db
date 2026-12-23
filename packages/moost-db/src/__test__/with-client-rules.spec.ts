/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vite-plus/test";
import { createAdapter } from "@atscript/db-sqlite";
import { DbSpace } from "@atscript/db";
import { MoostHttp } from "@moostjs/event-http";
import { Moost, getMoostInfact } from "moost";

// Cross-package source import: moost-db does not depend on db-client.
import { Client } from "../../../db-client/src";
import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { WITH_CLIENT_MAX_DEPTH } from "../index";
import { MockAdapter } from "../../../db/src/__test__/test-utils";
import { createMockApp, createMockReadable, prepareFixtures } from "./test-utils";

/**
 * What a client may ask of `$with` over HTTP, on every endpoint that takes
 * it: the nesting cap, the `/one` forms answering like `/query`, and one
 * visibility rule for its filters, sorts and selections.
 */

/** Paths the scoped controllers hide — reset per test. */
let HIDDEN: string[] = [];
const hidden = (path: string) => HIDDEN.some((h) => path === h || path.startsWith(`${h}.`));

type TReply = { status: number; body: any };
let get: (path: string) => Promise<TReply>;
let users: Client<any>;
let cells: Client<any>;
let space: ReturnType<typeof createAdapter>;

beforeAll(async () => {
  await prepareFixtures();
  const { WcUser, WcPost, WcCell } = await import("./fixtures/with-client-rules.as");
  getMoostInfact()._cleanup();
  space = createAdapter(":memory:");
  for (const type of [WcUser, WcPost, WcCell]) await space.getAdapter(type).ensureTable();
  await space.getTable(WcUser).insertMany([
    { id: 1, name: "Ann", secret: { level: "gold" } },
    { id: 2, name: "Bob", secret: { level: "iron" } },
  ] as never);
  await space.getTable(WcPost).insertMany(
    Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      title: `t${i}`,
      status: i % 2 ? "draft" : "published",
      active: i % 3 === 0,
      authorId: 1 + (i % 2),
    })) as never,
  );
  await space.getTable(WcPost).updateOne({ id: 3, title: "a&b" } as never);
  await space
    .getTable(WcCell)
    .insertMany([
      ...["a(b", "a)b", "a)(b", "a'b"].map((row) => ({ row, col: "x", postId: 1 })),
      { row: "r", col: "it's", postId: 2 },
    ] as never);

  @TableController(space.getTable(WcUser), "wc-users")
  class Users extends AsDbController {
    protected override hasField(path: string): boolean {
      return super.hasField(path) && !hidden(path);
    }
  }
  @TableController(space.getTable(WcPost), "wc-posts")
  class Posts extends AsDbController {
    protected override hasField(path: string): boolean {
      return super.hasField(path) && !hidden(path);
    }
  }
  @TableController(space.getTable(WcCell), "wc-cells")
  class Cells extends AsDbController {
    protected override hasField(path: string): boolean {
      return super.hasField(path) && !hidden(path);
    }
  }

  const app = new Moost();
  const http = new MoostHttp();
  app.adapter(http);
  app.registerControllers(Users, Posts, Cells);
  await app.init();
  get = async (path) => {
    const res = (await http.request(path))!;
    return { status: res.status, body: await res.json() };
  };
  const opts = {
    baseUrl: "http://x",
    metaStore: false as const,
    fetch: ((url: string, init: RequestInit) =>
      http.request(url.replace("http://x", ""), init)) as typeof fetch,
  };
  users = new Client("/wc-users", opts);
  cells = new Client("/wc-cells", opts);
});

afterAll(() => space.close());

beforeEach(() => {
  HIDDEN = [];
});

/** `author($select=id&$with=posts(…))`, `levels` relations deep. */
function nested(levels: number, name = "author"): string {
  if (levels === 0) return "";
  const inner = nested(levels - 1, name === "author" ? "posts" : "author");
  return `${name}($select=id${inner && `&$with=${inner}`})`;
}
const dotted = (levels: number): string =>
  Array.from({ length: levels }, (_, i) => (i % 2 ? "posts" : "author")).join(".");

describe("a client's $with nests at most WITH_CLIENT_MAX_DEPTH levels", () => {
  const ENDPOINTS = ["query?id=1&", "pages?id=1&", "one/1?", "one?id=1&"];
  const cases = ENDPOINTS.flatMap((endpoint) => [
    { endpoint, form: "nested", of: nested },
    { endpoint, form: "dotted", of: dotted },
  ]);

  it("the cap is 4", () => expect(WITH_CLIENT_MAX_DEPTH).toBe(4));

  it.each(cases)("$endpoint $form form: the cap passes, one more is a 400", async (c) => {
    const at = await get(`/wc-posts/${c.endpoint}$with=${c.of(WITH_CLIENT_MAX_DEPTH)}`);
    expect(at.status, JSON.stringify(at.body)).toBe(200);
    const over = await get(`/wc-posts/${c.endpoint}$with=${c.of(WITH_CLIENT_MAX_DEPTH + 1)}`);
    expect(over.status).toBe(400);
    expect(over.body.code).toBe("INVALID_QUERY");
    expect(over.body.errors[0].path).toBe("$with");
    expect(over.body.errors[0].message).toContain("at most 4 levels");
  });

  it("a dotted entry with a nested $with counts both", async () => {
    expect((await get(`/wc-posts/query?$with=author.posts($with=author.posts)`)).status).toBe(200);
    expect(
      (await get(`/wc-posts/query?$with=author.posts($with=author.posts.author)`)).status,
    ).toBe(400);
  });

  it("siblings do not add up, and a server-side read has no cap", async () => {
    const two = `${dotted(4)},author.name`;
    expect((await get(`/wc-posts/query?$with=${two}`)).body.errors[0].message).toContain(
      'Unknown relation "name"',
    );
    const { WcPost } = await import("./fixtures/with-client-rules.as");
    const rows = await space.getTable(WcPost).findMany({
      filter: { id: 1 },
      controls: { $with: [{ name: "author.posts.author.posts.author" }] },
    } as never);
    expect((rows as any)[0].author.posts[0].author.posts[0].author.id).toBe(1);
  });
});

describe("/one answers a $with like /query", () => {
  const WITHS = [
    "posts(status=published&active=false&$limit=3)",
    "posts($limit=2&status=published&$sort=-id)",
    "posts(title='a&b'&status=published)",
    "posts(title='a%26b'&status=published)",
    "posts(id=5&status=published)",
    "posts($select=id&$sort=-id&$with=author($select=id&$sort=id))",
    "posts(active=true&(id=1^id=7)&$select=id,title)",
  ];

  it.each(WITHS)("$with=%s", async (withs) => {
    const query = await get(`/wc-users/query?id=1&$with=${withs}`);
    expect(query.status, JSON.stringify(query.body)).toBe(200);
    expect(query.body[0].posts.length).toBeGreaterThan(0);
    for (const url of [
      `one/1?$with=${withs}`,
      `one?id=1&$with=${withs}`,
      `one?$with=${withs}&id=1`,
    ]) {
      expect(await get(`/wc-users/${url}`), url).toEqual({ status: 200, body: query.body[0] });
    }
  });

  it("a filter beside the controls is still refused on /one/:id", async () => {
    const res = await get("/wc-users/one/1?$with=posts(status=published)&name=Ann");
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("Filtering is not allowed");
  });

  it("a key only inside $with(...) does not address the row", async () => {
    expect((await get("/wc-users/one?$with=posts(status=published&id=1)")).status).toBe(400);
  });

  it("a key given twice is a 400", async () => {
    expect((await get("/wc-users/one?id=1&id=2")).status).toBe(400);
  });

  it("a bracket or quote left open in a key value hides no control after it", async () => {
    const open = await get("/wc-cells/one?row=a(b&col=x&$select=col&$with=post($select=id)");
    expect(open.body).toEqual({ row: "a(b", col: "x", post: { id: 1 } });
    const quote = await get("/wc-cells/one?col=it's&$select=row&row=r");
    expect(quote.body).toEqual({ row: "r", col: "it's" });
  });

  it("a key value holding a bracket or quote never cuts a control beside it", async () => {
    for (const row of ["a(b", "a)b", "a)(b", "a'b"]) {
      // post 1 is published and active
      for (const [filter, post] of [
        ["status=published&active=true", { id: 1 }],
        ["status=published&active=false", null],
      ] as const) {
        const nested = `$with=post(${filter}&$select=id)`;
        for (const url of [
          `row=${row}&col=x&${nested}`,
          `${nested}&row=${row}&col=x`,
          `row=${row}&${nested}&col=x`,
        ]) {
          const res = await get(`/wc-cells/one?${url}`);
          expect(res, url).toMatchObject({ status: 200, body: { row, col: "x", post } });
        }
      }
    }
  });

  it("db-client: a scalar and an object id give the same row as query()", async () => {
    const controls = {
      $with: [
        {
          name: "posts",
          filter: { status: "published", active: false },
          controls: { $select: ["id", "title"], $sort: { id: -1 }, $limit: 2 },
        },
      ],
    };
    const [row] = (await users.query({ filter: { id: 1 }, controls } as never)) as any[];
    expect(row.posts).toHaveLength(2);
    expect(await users.one(1 as never, { controls } as never)).toEqual(row);
    expect(await users.one({ id: 1 } as never, { controls } as never)).toEqual(row);
    for (const title of ["a&b", "a b", "a+b"]) {
      const one = { controls: { $with: [{ name: "posts", filter: { title } }] } } as never;
      expect(await users.one({ id: 1 } as never, one)).toEqual(await users.one(1 as never, one));
    }
    const cell = (await cells.one(
      { row: "a(b", col: "x" } as never,
      {
        controls: { $with: [{ name: "post", controls: { $select: ["id"] } }] },
      } as never,
    )) as any;
    expect(cell.post).toEqual({ id: 1 });
  });
});

describe("$with: a field computed from a hidden source is an unknown field", () => {
  const POSITIONS = ["level=gold", "$sort=level", "$select=id,level", "$exists=level"];
  const LEVELS = [
    { path: "author.level", of: (q: string) => `author(${q})`, hide: "author.secret" },
    {
      path: "author.posts.author.level",
      of: (q: string) => `author($with=posts($with=author(${q})))`,
      hide: "author.posts.author.secret",
    },
  ];
  const cases = LEVELS.flatMap((level) => POSITIONS.map((q) => ({ ...level, q })));

  it.each(cases)("$path: $q", async ({ path, of, hide, q }) => {
    const urls = [`query?id=1&$with=${of(q)}`, `one/1?$with=${of(q)}`, `pages?$with=${of(q)}`];
    for (const url of urls) expect((await get(`/wc-posts/${url}`)).status, url).toBe(200);
    HIDDEN = [hide];
    for (const url of urls) {
      const res = await get(`/wc-posts/${url}`);
      expect(res.status, url).toBe(400);
      expect(res.body.errors[0]).toMatchObject({ path, code: "UNKNOWN_FIELD" });
    }
  });

  it("hidden at one level only, it stays readable at another", async () => {
    HIDDEN = ["author.posts.author.secret"];
    expect((await get("/wc-posts/query?id=1&$with=author(level=gold)")).status).toBe(200);
  });

  it("without being asked for, it is left out of the joined rows", async () => {
    HIDDEN = ["author.secret"];
    const { body } = await get("/wc-posts/query?id=1&$with=author");
    expect(body[0].author).not.toHaveProperty("level");
  });

  it("a relational predicate refuses it the same way", async () => {
    HIDDEN = ["author.secret"];
    const res = await get("/wc-posts/query?author=$some(level=gold)");
    expect(res.body.errors[0]).toMatchObject({ path: "author.level", code: "UNKNOWN_FIELD" });
  });

  it("a @db.compute column follows its operands, those it reads through included", async () => {
    const { CvEmployee, CvPay } = await import("./fixtures/computed-view.as");
    const db = new DbSpace(() => new MockAdapter());
    db.getTable(CvEmployee as never);
    const view = db.getView(CvPay as never);
    const readable = createMockReadable({
      navFields: new Set(["pay"]),
      relations: new Map([["pay", {}]]),
      relatedTable: (name: string) => (name === "pay" ? view : undefined),
    });
    class PayController extends AsDbController {
      protected override hasField(path: string): boolean {
        return !HIDDEN.includes(path);
      }
    }
    const controller = new PayController(createMockApp(), readable) as any;
    const check = () => controller.validateInsights(new Map([["pay.total", new Set(["$gt"])]]));
    expect(check()).toBeUndefined();
    HIDDEN = ["pay.salary"];
    expect(check()).toBe('Unknown field "pay.total"');
  });
});

describe("$with: a join column the caller may not see is not added to the related rows", () => {
  const rowsOf = async (url: string, rel: string): Promise<any[]> => {
    const { status, body } = await get(url);
    expect(status, url).toBe(200);
    return [body.data ?? body].flat().flatMap((row: any) => row[rel]);
  };

  it("hidden by hasField: to-many, to-one, on every endpoint and level", async () => {
    const many = "posts($select=title&$sort=id&$limit=2)";
    expect(await rowsOf(`/wc-users/query?id=1&$with=${many}`, "posts")).toEqual([
      { title: "t0", authorId: 1 },
      { title: "a&b", authorId: 1 },
    ]);
    HIDDEN = ["posts.authorId", "author.id", "post.author.posts.authorId"];
    for (const url of [
      `query?id=1&$with=${many}`,
      `one/1?$with=${many}`,
      `pages?id=1&$with=${many}`,
    ])
      expect(await rowsOf(`/wc-users/${url}`, "posts"), url).toEqual([
        { title: "t0" },
        { title: "a&b" },
      ]);
    expect(await rowsOf("/wc-posts/query?id=1&$with=author($select=name)", "author")).toEqual([
      { name: "Ann" },
    ]);
    const [post] = await rowsOf(
      "/wc-cells/query?row=r&$with=post($select=title&$with=author($select=name&$with=posts($select=title&$limit=1)))",
      "post",
    );
    expect(post).toEqual({
      id: 2,
      title: "t1",
      author: { id: 2, name: "Bob", posts: [{ title: "t1" }] },
    });
  });

  it("a nested $with joined by the same key still loads", async () => {
    HIDDEN = ["posts.authorId"];
    const [post] = await rowsOf(
      "/wc-users/query?id=1&$with=posts($select=title&$limit=1&$with=author($select=name))",
      "posts",
    );
    expect(post).toEqual({ title: "t0", author: { id: 1, name: "Ann" } });
  });

  it("@db.writeOnly: neither with a $select nor without", async () => {
    await space.getTable((await import("./fixtures/with-client-rules.as")).WcCell).insertOne({
      row: "w",
      col: "w",
      reviewerId: 1,
    } as never);
    for (const sub of ["", "($select=col)", "($select=col,reviewerId)"]) {
      const [cell] = await rowsOf(`/wc-users/query?id=1&$with=reviews${sub}`, "reviews");
      expect(cell, sub).toHaveProperty("col", "w");
      expect(cell, sub).not.toHaveProperty("reviewerId");
    }
  });

  it("a $select of @db.writeOnly fields only reads the visible identity, or is a 400", async () => {
    const url = "/wc-users/query?id=1&$with=reviews($select=reviewerId&$limit=1)";
    expect(await rowsOf(url, "reviews")).toEqual([{ row: "w", col: "w" }]);
    HIDDEN = ["reviews.row"];
    expect(await rowsOf(url, "reviews")).toEqual([{ col: "w" }]);
    HIDDEN = ["reviews.row", "reviews.col"];
    expect((await get(url)).status).toBe(400);
  });

  it("a client cannot mix the forms itself", async () => {
    expect((await get("/wc-users/query?$with=posts($select=title,-authorId)")).status).toBe(400);
  });
});

describe("$with: a join column can be left out of the related rows", () => {
  it.each([
    ["/wc-posts/query?$with=author($select=-id)", "author", "id"],
    ["/wc-users/query?$with=posts($select=-authorId&$limit=1)", "posts", "authorId"],
  ])("%s loads them without it", async (url, relation, key) => {
    const res = await get(url);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const related = res.body.flatMap((row: any) => row[relation] ?? []);
    expect(related.length).toBeGreaterThan(0);
    for (const row of related) expect(row).not.toHaveProperty(key);
  });
});

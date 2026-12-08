/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll } from "vite-plus/test";
import { createAdapter as createMemory } from "@atscript/db-memory";
import {
  BetterSqlite3Driver,
  createAdapter as createSqlite,
  SqliteAdapter,
} from "@atscript/db-sqlite";
import { getMoostInfact, Inherit } from "moost";
import { DbSpace, type DbQuery, type UniqueryControls } from "@atscript/db";

import { AsDbReadableController } from "../as-db-readable.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

/**
 * `$snippet` over HTTP: `?$search=…&$snippet=field[:size]` puts each returned
 * row's excerpt on it as `$snippet`; the field must be one the caller could
 * `$select` — hidden (`hasField`), stripped by `transformProjection`, or
 * `@db.writeOnly`, it is never snippeted.
 */

let fx: Record<string, any>;

const ROWS = [
  {
    id: 1,
    title: "Syrup",
    body: "A persistent cough can last weeks.",
    secret: "the cough code is 1234",
    pin: "p",
    note: "n",
  },
  { id: 2, title: "Night", body: "Honey helps a dry cough at night.", secret: "x", note: "n" },
  { id: 3, title: "Other", body: "nothing to see", secret: "x", note: "n" },
];

let SEQ = 0;

interface TBoot {
  /** Paths `hasField` hides. */
  hide?: string[];
  /** Paths `transformProjection` strips (an inclusion of every other field). */
  strip?: string[];
  /** The table's space (default: SQLite in memory). */
  space?: DbSpace;
}

async function boot(opts: TBoot = {}) {
  getMoostInfact()._cleanup();
  const space = opts.space ?? createSqlite(":memory:");
  const table = space.getTable(fx.SnippetDoc);
  await table.ensureTable();
  await table.syncIndexes();
  await table.insertMany(structuredClone(ROWS) as never);
  const prefix = `snip${++SEQ}`;

  @TableController(table, prefix)
  @Inherit()
  class Docs extends AsDbReadableController<any> {
    protected override hasField(path: string): boolean {
      return !opts.hide?.includes(path) && super.hasField(path);
    }

    protected override transformProjection(
      projection?: UniqueryControls["$select"],
    ): UniqueryControls["$select"] | undefined {
      if (!opts.strip) return projection;
      const all = ["id", "title", "body", "secret", "note"].filter((f) => !opts.strip!.includes(f));
      const asked = Array.isArray(projection)
        ? projection.filter((f) => typeof f === "string")
        : all;
      const kept = (asked as string[]).filter((f) => all.includes(f));
      return kept.length > 0 ? kept : ["id"];
    }
  }

  const http = await bootHttp(Docs);
  return { http, prefix };
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/search-snippet.as");
});

describe("GET /query, /pages — $snippet", () => {
  it("?$search=cough&$snippet=body: each row carries the excerpt parts", async () => {
    // protects: the URL syntax and the output shape over HTTP
    const { http, prefix } = await boot();
    const res = await http(
      "GET",
      `/${prefix}/query?$search=cough&$snippet=body&$select=id&$sort=id`,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([
      {
        id: 1,
        $snippet: [
          { text: "A persistent " },
          { text: "cough", hit: true },
          { text: " can last weeks." },
        ],
      },
      {
        id: 2,
        $snippet: [
          { text: "Honey helps a dry " },
          { text: "cough", hit: true },
          { text: " at night." },
        ],
      },
    ]);
  });

  it("$snippet=body:3 sets the size; /pages carries it too", async () => {
    // protects: the size suffix and the /pages envelope
    const { http, prefix } = await boot();
    const res = await http(
      "GET",
      `/${prefix}/pages?$search=cough&$snippet=body:3&$sort=id&$size=1`,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.data).toHaveLength(1);
    const text = res.body.data[0].$snippet.map((p: any) => p.text).join("");
    expect(text.replace(/…/g, "").trim().split(/\s+/).length).toBeLessThanOrEqual(3);
    expect(text).toMatch(/…/);
  });

  it("a hidden field (hasField) answers exactly like an unknown field", async () => {
    // protects: SECURITY — no snippet (nor an existence oracle) for a field the caller cannot see
    const { http, prefix } = await boot({ hide: ["secret"] });
    const hidden = await http("GET", `/${prefix}/query?$search=cough&$snippet=secret`);
    const unknown = await http("GET", `/${prefix}/query?$search=cough&$snippet=nope`);
    expect(hidden.status).toBe(400);
    expect(hidden.body.errors).toEqual([
      {
        path: "secret",
        message: expect.any(String),
        code: "UNKNOWN_FIELD",
        params: { field: "secret" },
      },
    ]);
    expect(unknown.body.errors[0].message).toBe(
      hidden.body.errors[0].message.replace("secret", "nope"),
    );
    // through the index that reads it, the same
    const viaIndex = await http(
      "GET",
      `/${prefix}/query?$search=cough&$index=snippet_private&$snippet=secret`,
    );
    expect(viaIndex.status).toBe(400);
    expect(JSON.stringify(viaIndex.body)).not.toContain("1234");
  });

  it("a field transformProjection strips answers like an unknown field", async () => {
    // protects: SECURITY — field masks applied by the projection hook (ARBAC-style) hold for snippets
    const { http, prefix } = await boot({ strip: ["secret"] });
    const selected = await http(
      "GET",
      `/${prefix}/query?$search=cough&$index=snippet_private&$select=secret`,
    );
    expect(selected.status).toBe(200);
    expect(JSON.stringify(selected.body)).not.toContain("1234");
    const res = await http(
      "GET",
      `/${prefix}/query?$search=cough&$index=snippet_private&$snippet=secret`,
    );
    expect(res.status).toBe(400);
    expect(res.body.errors[0]).toMatchObject({ path: "secret", code: "UNKNOWN_FIELD" });
    expect(JSON.stringify(res.body)).not.toContain("1234");
    // a field the hook keeps is served
    const ok = await http("GET", `/${prefix}/query?$search=cough&$snippet=body&$select=id`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body[0].$snippet.length).toBeGreaterThan(0);
  });

  it("a @db.writeOnly field is refused (FIELD_WRITE_ONLY)", async () => {
    // protects: SECURITY — write-only values never leave through an excerpt (a fulltext
    // index over one is refused at compile time; this is the HTTP answer for one named here)
    const { http, prefix } = await boot();
    const res = await http("GET", `/${prefix}/query?$search=cough&$snippet=pin`);
    expect(res.status).toBe(400);
    expect(res.body.errors[0]).toMatchObject({
      path: "pin",
      code: "FIELD_WRITE_ONLY",
      params: { field: "pin", op: "snippet" },
    });
  });

  it("refuses $snippet without $search, with $count, with $groupBy, a bad size, a non-member field", async () => {
    // protects: the coded refusals over HTTP
    const { http, prefix } = await boot();
    const cases: Array<[string, string]> = [
      ["$snippet=body", "INVALID_QUERY"],
      ["$search=cough&$snippet=body&$count=true", "INVALID_QUERY"],
      ["$search=cough&$snippet=body:0", "INVALID_QUERY"],
      ["$search=cough&$snippet=body:65", "INVALID_QUERY"],
      ["$search=cough&$snippet=note", "INVALID_QUERY"],
    ];
    for (const [qs, code] of cases) {
      const res = await http("GET", `/${prefix}/query?${qs}`);
      expect(res.status, qs).toBe(400);
      expect(res.body.code ?? res.body.errors?.[0]?.code, `${qs} ${JSON.stringify(res.body)}`).toBe(
        code,
      );
    }
    const grouped = await http(
      "GET",
      `/${prefix}/query?$search=cough&$snippet=body&$groupBy=title&$select=title`,
    );
    expect(grouped.status).toBe(400);
    expect(grouped.body.message).toContain('Unknown aggregate control "$snippet"');
    const one = await http("GET", `/${prefix}/one/1?$snippet=body`);
    expect(one.status).toBe(400);
  });

  it("/meta lists `snippet` while a text index the caller can see returns excerpts", async () => {
    // protects: crud advertises `$snippet` exactly where a request may use it
    const listed = async (opts: TBoot) => {
      const { http, prefix } = await boot(opts);
      const { crud } = (await http("GET", `/${prefix}/meta`)).body;
      expect(crud.pages.includes("snippet")).toBe(crud.query.includes("snippet"));
      return crud.query.includes("snippet") as boolean;
    };
    expect(await listed({})).toBe(true);
    // the default index reads a hidden field; `snippet_private` is still visible
    expect(await listed({ hide: ["body"] })).toBe(true);
    // no text index left to see
    expect(await listed({ hide: ["body", "secret"] })).toBe(false);
  });

  it("/meta leaves `snippet` out on an engine without a highlighter, which refuses it", async () => {
    // protects: crud and the refusal agree (MySQL, MongoDB's `$text` index answer like this)
    class NoHighlighter extends SqliteAdapter {
      override supportsSearchSnippets(): boolean {
        return false;
      }
    }
    const driver = new BetterSqlite3Driver(":memory:");
    const { http, prefix } = await boot({ space: new DbSpace(() => new NoHighlighter(driver)) });
    const { crud } = (await http("GET", `/${prefix}/meta`)).body;
    expect(crud.query).not.toContain("snippet");
    expect(crud.pages).not.toContain("snippet");
    expect(crud.query).toContain("search");
    const res = await http("GET", `/${prefix}/query?$search=cough&$snippet=body`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NOT_SUPPORTED");
  });
});

describe("$snippet without a search index", () => {
  it("the @db.column.searchable fallback refuses $snippet with NOT_SUPPORTED", async () => {
    // protects: no JavaScript highlighter over a substring match
    getMoostInfact()._cleanup();
    const table = createMemory().getTable(fx.SnippetFallback);
    await table.insertMany([{ id: 1, body: "a cough" }] as never);

    @TableController(table, "snip-fallback")
    @Inherit()
    class Fallback extends AsDbReadableController<any> {}

    const http = await bootHttp(Fallback);
    const plain = await http("GET", "/snip-fallback/query?$search=cough");
    expect(plain.body).toEqual([{ id: 1, body: "a cough" }]);
    const res = await http("GET", "/snip-fallback/query?$search=cough&$snippet=body");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NOT_SUPPORTED");
    expect(res.body.errors[0].path).toBe("$snippet");
    // and `/meta` does not offer it
    const meta = await http("GET", "/snip-fallback/meta");
    expect(meta.body.crud.query).toContain("search");
    expect(meta.body.crud.query).not.toContain("snippet");
    expect(meta.body.crud.pages).not.toContain("snippet");
  });
});

describe("GET /query — $search with | alternatives", () => {
  it("a raw or %7C-encoded | reaches the adapter as typed", async () => {
    // protects: the URL parser treats | in a $search value as text; the adapter groups it
    const terms: string[] = [];
    class Recording extends SqliteAdapter {
      override search(text: string, query: DbQuery, indexName?: string) {
        terms.push(text);
        return super.search(text, query, indexName);
      }
    }
    const driver = new BetterSqlite3Driver(":memory:");
    const { http, prefix } = await boot({ space: new DbSpace(() => new Recording(driver)) });
    for (const pipe of ["|", "%7C"]) {
      const res = await http(
        "GET",
        `/${prefix}/query?$search=persistent${pipe}honey%20cough&$select=id&$sort=id`,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual([{ id: 1 }, { id: 2 }]);
    }
    expect(new Set(terms)).toEqual(new Set(["persistent|honey cough"]));
  });
});

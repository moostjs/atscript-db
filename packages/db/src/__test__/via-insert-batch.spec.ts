import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import type { AtscriptDbTable } from "../table/db-table";
import type { TDbInsertManyResult } from "../types";
import { MockAdapter, prepareFixtures } from "./test-utils";

/**
 * The M:N entries of an `insertMany` are written per level, not per parent:
 * one insert of the new targets, one of the junction rows.
 */

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fk-writes.as");
});

/** Gives rows without an id the next one, like an auto-increment column. */
class SerialAdapter extends MockAdapter {
  private _next = 100;

  override async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    return super.insertMany(data.map((row) => ("id" in row ? row : { ...row, id: this._next++ })));
  }
}

function setup() {
  const store: MockAdapter["store"] = new Map();
  const inserts: Array<{ table: string; rows: Array<Record<string, unknown>> }> = [];
  const space = new DbSpace(() => {
    const adapter = new SerialAdapter();
    adapter.store = store;
    const insertMany = adapter.insertMany.bind(adapter);
    adapter.insertMany = (rows) => {
      inserts.push({ table: (adapter as any)._table.tableName, rows });
      return insertMany(rows);
    };
    return adapter;
  });
  for (const name of ["FwUser", "FwTag", "FwArticleTag"]) space.getTable(fx[name]);
  const articles = space.getTable(fx.FwArticle) as AtscriptDbTable<any>;
  store.set("fw_tags", [
    { id: 1, name: "one" },
    { id: 2, name: "two" },
  ]);
  return { articles, store, inserts };
}

const linksOf = (store: MockAdapter["store"]) =>
  store.get("fw_article_tags")!.map((r) => [r.articleId, r.tagId]);

describe("insertMany with M:N entries", () => {
  it("writes the new targets and the junction rows of all parents in one insert each", async () => {
    const { articles, inserts, store } = setup();
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      tags: [{ name: `t${i}` }, { id: 1 + (i % 2) }],
    }));
    await articles.insertMany(rows);
    expect(inserts.map(({ table, rows: r }) => [table, r.length])).toEqual([
      ["fw_articles", 100],
      ["fw_tags", 100],
      ["fw_article_tags", 200],
    ]);
    // each parent keeps its own targets
    const links = linksOf(store);
    expect(links.slice(0, 4)).toEqual([
      [1, 1],
      [1, 100],
      [2, 2],
      [2, 101],
    ]);
    expect(links.slice(-2)).toEqual([
      [100, 2],
      [100, 199],
    ]);
  });

  it("links equal new entries of two parents to a target each", async () => {
    const { articles, store } = setup();
    const tag = { name: "same" };
    await articles.insertMany([
      { id: 1, tags: [tag] },
      { id: 2, tags: [tag, tag] },
      { id: 3, tags: [] },
      { id: 4 },
    ]);
    expect(linksOf(store)).toEqual([
      [1, 100],
      [2, 101],
      [2, 102],
    ]);
  });

  it("names the parent of a bad entry, before any write", async () => {
    const { articles, inserts } = setup();
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1,
      tags: i === 57 ? [{ name: "ok" }, { name: 5 }] : [{ name: `t${i}` }],
    }));
    await expect(articles.insertMany(rows)).rejects.toMatchObject({
      name: "Validation Error",
      errors: [{ path: "[57].tags.1.name" }],
    });
    expect(inserts).toEqual([]);
  });

  it("refuses an entry whose own foreign key names no row", async () => {
    const { articles } = setup();
    const rows = [
      { id: 1, tags: [{ name: "a" }] },
      { id: 2, tags: [{ name: "b", ownerId: 9 }] },
    ];
    await expect(articles.insertMany(rows)).rejects.toMatchObject({
      code: "FK_VIOLATION",
      errors: [{ path: "tags.ownerId" }],
    });
  });
});

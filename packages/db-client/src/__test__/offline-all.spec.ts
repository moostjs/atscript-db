import "fake-indexeddb/auto";
import { serializeMetaType } from "@atscript/db/meta";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Client, clearMetaStore, offlineInfo, TransportError, type MetaResponse } from "../index";
import { createOfflineStore, type OfflineStore } from "../offline";
import { fakeLocalStorage, FakeServer, kept, WHOLE, written } from "./offline-server";

// `@db.http.offline 'all'`: a small table is loaded completely while there is a
// network, and answers any query without one.

let server: FakeServer;
let store: OfflineStore;
let name: string;
let counter = 0;
let metas: Record<"products" | "categories", MetaResponse>;

const CATEGORIES = [
  { id: 1, name: "Drinks" },
  { id: 2, name: "Tea", parentId: 1 },
];
const PRODUCTS = [
  {
    id: 1,
    name: "Green Tea",
    code: 100,
    price: "9.90",
    currency: "EUR",
    categoryId: 2,
    version: 1,
  },
  {
    id: 2,
    name: "black tea",
    code: 201,
    price: "10.5",
    currency: "EUR",
    categoryId: 2,
    version: 1,
  },
  { id: 3, name: "Coffee", code: 300, price: "100", currency: "USD", categoryId: null, version: 4 },
];

beforeAll(async () => {
  const { Category, Product } = await import("./fixtures/offline.as");
  const metaOf = (type: TAtscriptAnnotatedType, fields: object, versionColumn?: string) =>
    JSON.parse(
      JSON.stringify({
        primaryKeys: ["id"],
        preferredId: ["id"],
        searchIndexes: [{ name: "text", type: "text", isDefault: true }],
        relations: [],
        actions: [],
        crud: {},
        offline: "all",
        fields,
        versionColumn,
        type: serializeMetaType(type),
      }),
    ) as MetaResponse;
  metas = {
    products: metaOf(
      Product as never,
      { id: {}, name: { searchable: true }, code: { searchable: true }, price: {} },
      "version",
    ),
    categories: metaOf(Category as never, { id: {}, name: {} }),
  };
});

beforeEach(async () => {
  vi.stubGlobal("localStorage", fakeLocalStorage());
  server = new FakeServer()
    .table("/products", metas.products, PRODUCTS)
    .table("/categories", metas.categories, CATEGORIES)
    .rows("/products/pages?$page=1&$size=1", { data: [PRODUCTS[0]], count: 3 }, "all");
  name = `offline-all-${counter++}`;
  store = createOfflineStore({ name });
  await store.setUser("ada");
});
afterEach(() => {
  clearMetaStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const products = (locale?: string) =>
  new Client("/products", { fetch: server.fetch, offline: store, locale });

/** Uses the table once with a network, waits for the copies, and takes the network away. */
async function usedOnline() {
  await products().pages({}, 1, 1);
  await vi.waitFor(async () => expect(await copies()).toHaveLength(2), { timeout: 5000 });
  server.online = false;
}
/** Until a refresh that has begun is over. */
const settled = async () => {
  for (let i = 0; i < 5; i++) await written(name);
};
const copies = async () => (await kept(name)).filter((entry) => entry.key.endsWith("*"));
const manyRows = (length: number) => Array.from({ length }, (_, id) => ({ id }));
const ids = (rows: unknown) => (rows as { id: number }[]).map((row) => row.id);

describe("a whole table on the device", () => {
  beforeEach(usedOnline);

  it("answers a query never asked before, marked with its time", async () => {
    const rows = await products().query({
      filter: { price: { $gt: 9.9 } },
      controls: { $sort: { price: -1 } },
    });
    expect(rows).toEqual([PRODUCTS[2], PRODUCTS[1]]);
    expect(offlineInfo(rows)!.fetchedAt).toBeLessThanOrEqual(Date.now());
  });

  it("answers pages, one row, counts and totals", async () => {
    expect(await products().pages({}, 2, 2)).toEqual({
      data: [PRODUCTS[2]],
      page: 2,
      itemsPerPage: 2,
      pages: 2,
      count: 3,
    });
    expect(await products().one(3)).toEqual(PRODUCTS[2]);
    expect(await products().one({ id: 2 })).toEqual(PRODUCTS[1]);
    expect(await products().count({ filter: { currency: "EUR" } })).toBe(2);
    const totals = await products().aggregate({
      controls: {
        $groupBy: ["currency"],
        $select: ["currency", { $fn: "sum", $field: "price", $as: "total" }],
        $sort: { currency: 1 },
      },
    } as never);
    expect(totals).toEqual([
      { currency: "EUR", total: "20.40" },
      { currency: "USD", total: "100" },
    ]);
  });

  it.each([
    ["TEA", [1, 2]],
    ["tea green", [1]],
    ["00", [1, 3]],
    ['"black tea"', [2]],
    ["coffee | green", [1, 3]],
    ["tea coffee", []],
  ])("searches %s: each word in one of the searchable fields", async ($search, expected) => {
    expect(ids(await products().query({ controls: { $search } }))).toEqual(expected);
    expect((await products().pages({ controls: { $search } })).count).toBe(expected.length);
  });

  it("$select brings the fields that the server adds: the id, the version, the currency", async () => {
    const [row] = await products().query({ controls: { $select: ["price"], $limit: 1 } });
    expect(row).toEqual({ id: 1, price: "9.90", currency: "EUR", version: 1 });
    const [without] = await products().query({
      controls: { $select: { name: 0, id: 0 } as never },
    });
    expect(without).not.toHaveProperty("name");
    expect(without).toHaveProperty("id", 1);
  });

  it("$with loads a row of another whole table, and of that one the next", async () => {
    const rows = await products().query({
      controls: {
        $with: [{ name: "category", controls: { $with: [{ name: "parent" }] } }] as never,
      },
    });
    expect((rows as any[]).map((row) => row.category)).toEqual([
      { ...CATEGORIES[1], parent: { ...CATEGORIES[0] } },
      { ...CATEGORIES[1], parent: { ...CATEGORIES[0] } },
      null,
    ]);
    const [chosen] = (await products().query({
      controls: {
        $select: ["name"],
        $with: [{ name: "category", controls: { $select: ["name"] } }] as never,
      },
    })) as any[];
    expect(chosen).toEqual({
      id: 1,
      name: "Green Tea",
      version: 1,
      category: { id: 2, name: "Tea" },
    });
  });

  it("what only the server can answer fails as without a copy", async () => {
    const refused: (() => Promise<unknown>)[] = [
      () => products().query({ controls: { $with: ["maker"] as never } }),
      () => products().query({ filter: { category: { $some: { id: 1 } } } as never }),
      () => products().query({ controls: { $search: "tea", $vector: "name" } }),
      () => products().query({ filter: { unknown: 1 } }),
      () => products().one(99), // it may be new: not in the copy is not "does not exist"
      () => products().geoSearch([1, 2]),
    ];
    for (const read of refused) await expect(read()).rejects.toThrow(TransportError);
  });

  it("is deleted when the server refuses the table", async () => {
    server.online = true;
    server.on("/products/query", { status: 403 });
    await products()
      .query()
      .catch(() => {});
    expect((await copies()).map((entry) => entry.key)).toEqual(["rows\n/categories\n\n*"]);
  });

  // Why: an app that checks whether an id exists would delete the table each time
  it("a 404 deletes the copy only when it has that row", async () => {
    server.online = true;
    expect(await products().one(99, { controls: { $select: ["name"] } })).toBeNull();
    await settled();
    expect(await copies()).toHaveLength(2);
    server.on("/products/one/1?$select=name", { status: 404 });
    expect(await products().one(1, { controls: { $select: ["name"] } })).toBeNull();
    await settled();
    expect((await copies()).map((entry) => entry.key)).toEqual(["rows\n/categories\n\n*"]);
  });

  it("an answer seen later than the copy was made wins", async () => {
    server.online = true;
    server.rows("/products/one/1", { id: 1, name: "Renamed" }, "all");
    await new Promise((next) => setTimeout(next, 5));
    await products().one(1);
    await written(name);
    server.online = false;
    expect(await products().one(1)).toEqual({ id: 1, name: "Renamed" });
  });

  it("goes with the user", async () => {
    await store.setUser(null);
    await expect(products().query()).rejects.toThrow(TransportError);
    expect(await kept(name)).toEqual([]);
  });
});

describe("a table without a text index", () => {
  // Why: there the server looks for the whole text too, not for each word
  it("is searched for the text as it was typed", async () => {
    server.table("/products", { ...metas.products, searchIndexes: [] }, PRODUCTS);
    await usedOnline();
    const found = async ($search: string) => ids(await products().query({ controls: { $search } }));
    expect(await found("REEN TEA")).toEqual([1]);
    expect(await found("tea green")).toEqual([]);
    expect(await found("00")).toEqual([1, 3]);
  });
});

describe("a table of a SQL database", () => {
  it("leaves rows without a value out of `$ne`, and sorts them last on PostgreSQL", async () => {
    server.table("/products", { ...metas.products, emptyValues: "unknown-last" }, PRODUCTS);
    await usedOnline();
    const others = await products().query({ filter: { categoryId: { $ne: 1 } } });
    expect(ids(others)).toEqual([1, 2]);
    const sorted = await products().query({ controls: { $sort: { categoryId: 1 } } });
    expect(ids(sorted)).toEqual([1, 2, 3]);
  });
});

describe("loading it", () => {
  const loads = () => server.requests.filter((r) => r === `GET /products/${WHOLE}`).length;

  it("not again for an hour when the server refuses all rows, but not a page", async () => {
    server.on(`/products/${WHOLE}`, { status: 403 });
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    for (let use = 0; use < 4; use++) {
      vi.setSystemTime(start + use * 90_000);
      await products().pages({}, 1, 1);
      await settled();
    }
    expect(server.requests.filter((request) => request.endsWith(WHOLE))).toHaveLength(1);
    expect(await kept(name)).toContainEqual(
      expect.objectContaining({ key: expect.stringContaining("$size=1") }),
    );
  });

  it("a row that is missing in the copy of this language is not taken from an older one", async () => {
    const loaded = (count: number) =>
      vi.waitFor(async () => expect(await copies()).toHaveLength(count), { timeout: 5000 });
    await products("de").pages({}, 1, 1);
    await loaded(2);
    server.table("/products", metas.products, PRODUCTS.slice(0, 2));
    await products("en").pages({}, 1, 1);
    await loaded(4);
    server.online = false;
    expect(ids(await products("en").query())).toEqual([1, 2]);
    await expect(products("en").one(3)).rejects.toThrow(TransportError);
    // Nothing in this language: the newest copy
    expect(ids(await products("fr").query())).toEqual([1, 2]);
    expect(await products("de").one(3)).toEqual(PRODUCTS[2]);
  });

  it("once, and again when it is used after refreshAfter", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await products().pages({}, 1, 1);
    await vi.waitFor(async () => expect(await copies()).toHaveLength(2));
    await products().pages({}, 1, 1);
    // another tab, or the next start of the app, takes the copy that is there
    store = createOfflineStore({ name });
    await store.setUser("ada");
    await products().pages({}, 1, 1);
    await written(name);
    expect(loads()).toBe(1);
    vi.setSystemTime(Date.now() + 3_600_001);
    await products().pages({}, 1, 1);
    await vi.waitFor(() => expect(loads()).toBe(2));
  });

  it("not without a user", async () => {
    await store.setUser(null);
    await products().pages({}, 1, 1);
    await written(name);
    expect(loads()).toBe(0);
  });

  it("over 5,000 rows it says so once, and keeps what was seen", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    server.table("/products", metas.products, manyRows(5001), 8211);
    await products().pages({}, 1, 1);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(warn.mock.calls[0]![0]).toContain("/products has 8211 rows");
    await products().pages({}, 1, 1);
    await written(name);
    expect(warn).toHaveBeenCalledTimes(1);
    server.online = false;
    expect(await products().pages({}, 1, 1)).toEqual({ data: [PRODUCTS[0]], count: 3 });
    await expect(products().query()).rejects.toThrow(TransportError);
  });

  // Why: half a table would answer "no such product"
  it("a server that answers only a part of the rows gives no copy", async () => {
    server.table("/products", metas.products, PRODUCTS, 4);
    await products().pages({}, 1, 1);
    await written(name);
    await written(name);
    expect(await copies()).toEqual([]);
  });

  // Why: each start of the app would load 5,000 rows and throw them away
  it("a table that is too large is not loaded again by the next start of the app", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    server.table("/products", metas.products, manyRows(5001), 6000);
    const start = async () => {
      store = createOfflineStore({ name });
      await store.setUser("ada");
      await products().pages({}, 1, 1);
      await settled();
    };
    for (let i = 0; i < 3; i++) await start();
    expect(loads()).toBe(1);
    vi.setSystemTime(Date.now() + 8 * 86_400_000); // it may be smaller now
    await start();
    expect(loads()).toBe(2);
  });

  it("nor is one with more than a quarter of maxSize kept, and the console says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store = createOfflineStore({ name, maxSize: 4000 });
    await store.setUser("ada");
    await products().pages({}, 1, 1);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(warn.mock.calls[0]![0]).toContain("/products is larger than a quarter of maxSize");
    await settled();
    expect(await copies()).toEqual([]);
  });

  it.each([400, 429, 500])("a %i is not asked for again with each read", async (status) => {
    store = createOfflineStore({ name, refreshAfter: 1 });
    await store.setUser("ada");
    server.on(`/products/${WHOLE}`, { status });
    for (let i = 0; i < 5; i++) {
      await products().pages({}, 1, 1);
      await settled();
    }
    expect(loads()).toBe(1);
  });

  it.each([401, 403, 404])("a %i of the refresh deletes the copy", async (status) => {
    store = createOfflineStore({ name, refreshAfter: 1 });
    await store.setUser("ada");
    await usedOnline();
    server.online = true;
    server.on(`/categories/${WHOLE}`, { status });
    await products().pages({}, 1, 1);
    await vi.waitFor(async () => {
      const left = (await copies()).map((entry) => entry.key);
      expect(left).toEqual(status === 401 ? [] : ["rows\n/products\n\n*"]);
    });
    if (status === 401) expect(await kept(name)).toEqual([]);
  });

  // Why: with a clock that was ahead once, nothing would be refreshed until then
  it("again when the copy is from the future", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    vi.setSystemTime(now + 365 * 86_400_000);
    await usedOnline();
    vi.setSystemTime(now);
    server.online = true;
    store = createOfflineStore({ name });
    await store.setUser("ada");
    await products().pages({}, 1, 1);
    await vi.waitFor(() => expect(loads()).toBe(2));
  });

  it("a late copy of the first user is dropped", async () => {
    let answer!: () => void;
    const waiting = new Promise<void>((done) => (answer = done));
    server.on(`/products/${WHOLE}`, async () => {
      await waiting;
      return { body: { data: PRODUCTS, count: 3 }, rows: "all" };
    });
    await products().pages({}, 1, 1);
    await vi.waitFor(() => expect(loads()).toBe(1));
    await store.setUser("bob");
    answer();
    await written(name);
    expect(await kept(name)).toEqual([]);
  });
});

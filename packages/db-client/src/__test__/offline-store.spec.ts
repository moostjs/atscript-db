import "fake-indexeddb/auto";
import { createRequire } from "node:module";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Client, clearMetaStore, offlineInfo, TransportError } from "../index";
import { createOfflineStore, type OfflineStore, type OfflineStoreOptions } from "../offline";
import { dropDb, fakeLocalStorage, FakeServer, holdDb, kept, written } from "./offline-server";

// What a user has seen is answered from the device while no answer comes from
// the server. Two stores with one name are two tabs of a browser.

let server: FakeServer;
let name: string;
let counter = 0;

const ORDERS = [{ id: 1, status: "new" }];

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeLocalStorage());
  server = new FakeServer()
    .rows("/orders/query", ORDERS)
    .rows("/orders/one/1", ORDERS[0])
    .on("/orders/meta", { body: { marker: "meta" } })
    .on("/salaries/query", { body: [{ id: 1, amount: 9 }] })
    .on("/salaries/meta", { body: { marker: "salaries" } });
  name = `offline-${counter++}`;
});
afterEach(() => {
  clearMetaStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tab = (options?: OfflineStoreOptions) => createOfflineStore({ name, ...options });
const client = (offline: ReturnType<typeof tab>, path = "/orders", locale?: string) =>
  new Client(path, { fetch: server.fetch, offline, locale });

/** Holds the answer to `url` back until the returned function is called. */
function heldBack(url: string, status = 200): () => void {
  let answer!: () => void;
  const waiting = new Promise<void>((done) => (answer = done));
  server.on(url, async () => {
    await waiting;
    return { body: ORDERS, rows: "seen", status };
  });
  return answer;
}

/** What the next start of the app shows without a network, before it knows the user. */
async function nextStart() {
  await written(name);
  server.online = false;
  return client(tab())
    .query()
    .catch(() => "nothing");
}

/** Every write of the database fails, as with a full disk. */
function failingWrites() {
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
  ) {
    const { transaction } = this;
    queueMicrotask(() => {
      try {
        transaction.abort();
      } catch {
        // aborted already
      }
    });
    return {} as IDBRequest<IDBValidKey>;
  });
}

/** The database cannot be used any more, as in Safari until a reload. */
function lostDatabase() {
  vi.spyOn(indexedDB, "open").mockImplementation(() => {
    throw new DOMException("lost", "UnknownError");
  });
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(() => {
    throw new DOMException("lost", "UnknownError");
  });
}

/** A tab whose user has seen the orders and the metadata, before the network went. */
async function seenOnline(user = "ada") {
  const store = tab();
  await store.setUser(user);
  await client(store).query();
  await client(store).one(1);
  await client(store).meta();
  await written(name);
  server.online = false;
  return store;
}

describe("answers from the device", () => {
  it("the same rows, marked with the time they were fetched", async () => {
    const before = Date.now();
    const store = tab();
    await store.setUser("ada");
    const online = await client(store).query();
    expect(offlineInfo(online)).toBeUndefined();
    await written(name);
    server.online = false;
    const offline = await client(store).query();
    expect(offline).toEqual(ORDERS);
    expect(offlineInfo(offline)!.fetchedAt).toBeGreaterThanOrEqual(before);
    expect(offlineInfo(offline)!.fetchedAt).toBeLessThanOrEqual(Date.now());
  });

  it("the network comes first: with it the server is always asked", async () => {
    const store = await seenOnline();
    server.online = true;
    server.rows("/orders/query", []);
    const rows = await client(store).query();
    expect(rows).toEqual([]);
    expect(offlineInfo(rows)).toBeUndefined();
  });

  it("only exactly the request that was made, else the error of the network", async () => {
    const store = await seenOnline();
    await expect(client(store).query({ filter: { id: 1 } })).rejects.toThrow(TransportError);
    await expect(client(store).one(2)).rejects.toThrow(TransportError);
    expect(await client(store).one(1)).toEqual(ORDERS[0]);
  });

  it.each([502, 503, 504])("a %i counts as no answer", async (status) => {
    const store = await seenOnline();
    server.online = true;
    server.on("/orders/query", { status });
    expect(offlineInfo(await client(store).query())).toBeDefined();
  });

  it.each([400, 409, 429, 500])("a %i is the answer", async (status) => {
    const store = await seenOnline();
    server.online = true;
    server.on("/orders/query", { status });
    await expect(client(store).query()).rejects.toMatchObject({ status });
  });

  it("a cancelled read stays cancelled", async () => {
    const store = await seenOnline();
    const signal = AbortSignal.abort();
    await expect(client(store).query({}, { signal })).rejects.toMatchObject({ aborted: true });
  });

  // Why: a slow network is the most common way to have none
  it("a read that took too long is answered from the device", async () => {
    const store = await seenOnline();
    const slow = new Client("/orders", {
      offline: store,
      fetch: ((_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_, fail) => {
          if (signal.aborted) fail(signal.reason);
          signal.addEventListener("abort", () => fail(signal.reason));
        })) as never,
    });
    expect(await slow.query({}, { signal: AbortSignal.timeout(10) })).toEqual(ORDERS);
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]);
    const read = slow.query({}, { signal });
    stop.abort();
    await expect(read).rejects.toMatchObject({ aborted: true });
    // (with a reason of its own the error does not look like a cancelled read)
    const leave = new AbortController();
    const left = slow.query({}, { signal: leave.signal });
    leave.abort("left the page");
    await expect(left).rejects.toThrow(TransportError);
  });

  // Why: before `setUser` nobody knows whose answer it is. While the database is slow, the tab
  // would take the session that another tab begins meanwhile for its own.
  it("a read from before `setUser` is not kept, whoever signs in", async () => {
    const first = tab();
    await first.setUser("ada");
    await written(name);
    const busy = await holdDb(name, 150);
    const answer = heldBack("/orders/query");
    const second = tab();
    const early = client(second).query();
    const signIns = [first.setUser("bob"), second.setUser("bob")];
    answer();
    await early;
    await Promise.all([...signIns, busy.over]);
    expect(await kept(name)).toEqual([]);
  });

  it("`offline: false` takes no answer from the device", async () => {
    const store = await seenOnline();
    await expect(client(store).one(1, {}, { offline: false })).rejects.toThrow(TransportError);
    await expect(client(store).query({}, { offline: false })).rejects.toThrow(TransportError);
  });

  it("`offline: 'only'` asks the device alone, also when the server would answer", async () => {
    const store = await seenOnline();
    server.online = true;
    const asked = server.requests.length;
    const orders = client(store);
    const rows = await orders.query({}, { offline: "only" });
    expect(rows).toEqual(ORDERS);
    expect(offlineInfo(rows)).toBeDefined();
    expect(await orders.one(1, {}, { offline: "only" })).toEqual(ORDERS[0]);
    await expect(orders.one(2, {}, { offline: "only" })).rejects.toThrow(
      new TransportError("GET", "/orders/one/2", "not on the device"),
    );
    expect(server.requests.slice(asked)).toEqual([]);
    const stopped = orders.query({}, { offline: "only", signal: AbortSignal.abort() });
    await expect(stopped).rejects.toMatchObject({ aborted: true });
  });

  it("`offline: 'only'` without a store finds nothing", async () => {
    const orders = new Client("/orders", { fetch: server.fetch });
    await expect(orders.query({}, { offline: "only" })).rejects.toThrow(TransportError);
    expect(server.requests).toEqual([]);
  });

  it("each language has its own answers, and else the newest of another one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = tab();
    await store.setUser("ada");
    const at = (locale?: string) => client(store, "/orders", locale);
    const start = Date.now();
    for (const [locale, seconds] of [
      ["de", 0],
      ["fr", 2],
      ["it", 1],
    ] as const) {
      vi.setSystemTime(start + seconds * 1000);
      server.rows("/orders/query", [{ id: 1, status: locale }]);
      await at(locale).query();
      await written(name);
    }
    await at("de").meta();
    await written(name);
    vi.setSystemTime(start + 3000);
    server.online = false;
    const status = async (locale?: string) => ((await at(locale).query()) as any[])[0].status;
    expect(await status("de")).toBe("de");
    expect(await status("it")).toBe("it");
    expect(await status("en")).toBe("fr");
    expect(await status()).toBe("fr");
    expect(await at("en").meta()).toEqual({ marker: "meta" });
    // Another filter is another question, whatever the language
    await expect(at("en").query({ filter: { id: 1 } })).rejects.toThrow(TransportError);
  });

  it("a query that went out as POST is found again", async () => {
    const filter = { status: { $in: Array.from({ length: 900 }, (_, i) => `status-${i}`) } };
    server.on("/orders/meta", { body: { readsByPost: true } });
    const store = tab();
    await store.setUser("ada");
    server.rows("/orders/query", ORDERS);
    await client(store).query({ filter });
    expect(server.requests).toContain("POST /orders/query");
    await written(name);
    server.online = false;
    expect(await client(store).query({ filter })).toEqual(ORDERS);
  });

  it("what the app does with an answer does not change the kept one", async () => {
    const store = tab();
    await store.setUser("ada");
    const rows = (await client(store).query()) as { status: string }[];
    rows[0]!.status = "changed";
    await written(name);
    server.online = false;
    expect(await client(store).query()).toEqual(ORDERS);
  });
});

describe("what is kept", () => {
  it("rows only when the server says so, /meta of every table", async () => {
    const store = tab();
    await store.setUser("ada");
    await client(store, "/salaries").query();
    await client(store, "/salaries").meta();
    const entries = await kept(name);
    expect(entries.map((entry) => entry.text)).toEqual(['{"marker":"salaries"}']);
    server.online = false;
    await expect(client(store, "/salaries").query()).rejects.toThrow(TransportError);
    expect(await client(store, "/salaries").meta()).toEqual({ marker: "salaries" });
  });

  it("writes, actions, counts and the actions of a row never touch it", async () => {
    const store = tab();
    await store.setUser("ada");
    const ask = vi.spyOn(store, "read");
    server
      .on("/orders/1", { body: { deletedCount: 1 }, rows: "seen" })
      .on("/orders/meta/actions/1", { body: { actions: [] }, rows: "seen" })
      .rows("/orders/query?$count", 7);
    const orders = client(store);
    await orders.remove(1);
    await orders.availableActions(1);
    expect(ask).not.toHaveBeenCalled();
    expect(await orders.count()).toBe(7);
    expect(await kept(name)).toEqual([]);
    server.online = false;
    await expect(orders.count()).rejects.toThrow(TransportError);
    await expect(orders.remove(1)).rejects.toThrow(TransportError);
  });

  it("not older than maxAge", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = await seenOnline();
    vi.setSystemTime(Date.now() + 6 * 86_400_000);
    expect(await client(store).query()).toEqual(ORDERS);
    vi.setSystemTime(Date.now() + 86_400_000);
    await expect(client(store).query()).rejects.toThrow(TransportError);
    // and it is deleted when the app starts the next time
    expect(await kept(name)).not.toEqual([]);
    tab();
    expect(await kept(name)).toEqual([]);
  });

  it("not more than maxSize: the oldest goes first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = tab({ maxSize: 2000 });
    await store.setUser("ada");
    for (let id = 1; id <= 6; id++) {
      server.rows(`/orders/one/${id}`, { id, note: "x".repeat(400) });
      await client(store).one(id);
      await written(name);
      vi.setSystemTime(Date.now() + 1000);
    }
    const ids = (await kept(name)).map((entry): number => JSON.parse(entry.text).id);
    expect(ids.toSorted((a, b) => a - b)).toEqual([3, 4, 5, 6]);
  });

  it("the address of a request counts too", async () => {
    const store = tab({ maxSize: 10_000 });
    await store.setUser("ada");
    server.on("/orders/meta", { body: {} });
    for (let i = 0; i < 20; i++) {
      const filter = { status: `${"k".repeat(1000)}${i}` };
      server.rows(`/orders/query?status=${filter.status}`, []);
      await client(store).query({ filter });
    }
    const entries = await kept(name);
    const bytes = entries.reduce((sum, { key, text }) => sum + key.length + text.length, 0);
    expect(entries.length).toBeGreaterThan(5);
    expect(bytes).toBeLessThanOrEqual(10_000);
  });

  // Why: it would push out everything else, and then itself
  it("an answer over a quarter of maxSize is not kept, and deletes no other", async () => {
    const store = tab({ maxSize: 4000 });
    await store.setUser("ada");
    await client(store).query();
    await client(store).one(1);
    server.rows("/orders/query", ["y".repeat(3900)]);
    await client(store).query();
    server.rows("/big/query", ["y".repeat(3900)]);
    await client(store, "/big").query();
    // (the older answer to the same request would be wrong now)
    expect((await kept(name)).map((entry) => entry.key)).toEqual(["rows\n/orders\n\none/1"]);
  });

  // Why: with a clock that was ahead once, they would be shown for years
  it("no rows from the future", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    vi.setSystemTime(now + 365 * 86_400_000);
    const store = await seenOnline();
    vi.setSystemTime(now);
    await expect(client(store).query()).rejects.toThrow(TransportError);
    tab();
    expect(await kept(name)).toEqual([]);
  });

  // Why: the server ended the session, so nobody is signed in on this device
  it.each([
    ["a read", (orders: Client) => orders.one(1)],
    ["/meta", (orders: Client) => orders.meta()],
    ["a write", (orders: Client) => orders.remove(1)],
    ["the actions of a row", (orders: Client) => orders.availableActions(1)],
  ])("a 401 of %s closes the store in all tabs, until setUser", async (_, ask) => {
    const store = await seenOnline();
    const other = tab();
    await other.setUser("ada");
    server.online = true;
    for (const url of ["one/1", "meta", "1", "meta/actions/1"])
      server.on(`/orders/${url}`, { status: 401 });
    clearMetaStore();
    await expect(ask(client(store) as Client)).rejects.toMatchObject({ status: 401 });
    expect(await kept(name)).toEqual([]);
    for (const each of [store, other]) {
      await client(each).query();
      expect(await kept(name)).toEqual([]);
    }
    await store.setUser("ada");
    await client(store).query();
    expect(await kept(name)).toHaveLength(1);
  });

  it("an answer that arrives after the 401 is not kept", async () => {
    const store = tab();
    await store.setUser("ada");
    const answer = heldBack("/orders/query");
    const late = client(store).query();
    server.on("/salaries/query", { status: 401 });
    await client(store, "/salaries")
      .query()
      .catch(() => {});
    await written(name);
    answer();
    await late;
    expect(await nextStart()).toBe("nothing");
  });

  // Why: the 401 belongs to the session before
  it.each([
    ["the same tab", false],
    ["another tab", true],
  ])("a late 401 does not touch who has signed in since, in %s", async (_, elsewhere) => {
    const store = tab();
    await store.setUser("ada");
    const answer = heldBack("/orders/query", 401);
    const late = client(store).query();
    await written(name);
    const next = elsewhere ? tab() : store;
    await next.setUser(null);
    await next.setUser("bob");
    await client(next).one(1);
    answer();
    await expect(late).rejects.toMatchObject({ status: 401 });
    expect(await kept(name)).toHaveLength(1);
    server.online = false;
    expect(await client(next).one(1)).toEqual(ORDERS[0]);
  });

  it("a write that is not allowed deletes nothing that may be read", async () => {
    const store = await seenOnline();
    const before = await kept(name);
    server.online = true;
    server.on("/orders/1", { status: 403 }).on("/orders/meta/actions/1", { status: 403 });
    await expect(client(store).remove(1)).rejects.toMatchObject({ status: 403 });
    await expect(client(store).availableActions(1)).rejects.toMatchObject({ status: 403 });
    expect(await kept(name)).toEqual(before);
  });

  // Why: a page asks for /meta first and stops there
  it("a 403 of /meta deletes the rows too", async () => {
    const store = await seenOnline();
    server.online = true;
    server.on("/orders/meta", { status: 403 });
    clearMetaStore();
    await expect(client(store).meta()).rejects.toMatchObject({ status: 403 });
    expect(await kept(name)).toEqual([]);
  });

  it.each([403, 404])("a %i deletes the kept answer", async (status) => {
    const store = await seenOnline();
    server.online = true;
    server.on("/orders/one/1", { status });
    await client(store)
      .one(1)
      .catch(() => {});
    await written(name);
    server.online = false;
    await expect(client(store).one(1)).rejects.toThrow(TransportError);
  });

  // Why: an app adds the texts to those of the language on the page, and they would stay there
  it("`/meta` of another language comes without its texts for errors", async () => {
    const type = { type: { kind: "object" }, $i18n: { MIN: "Mindestens {min}" } };
    server.on("/orders/meta", { body: { type } });
    const store = tab();
    await store.setUser("ada");
    await client(store, "/orders", "de").meta();
    await written(name);
    server.online = false;
    expect(await client(store, "/orders", "de").meta()).toEqual({ type });
    expect(await client(store, "/orders", "en").meta()).toEqual({
      type: { type: { kind: "object" } },
    });
  });

  it("a 404 deletes the answer in every language", async () => {
    const store = tab();
    await store.setUser("ada");
    await client(store, "/orders", "de").one(1);
    await written(name);
    server.on("/orders/one/1", { status: 404 });
    await client(store, "/orders", "en").one(1);
    await written(name);
    server.online = false;
    for (const locale of ["de", "en"]) {
      await expect(client(store, "/orders", locale).one(1)).rejects.toThrow(TransportError);
    }
  });

  // Why: "not allowed" is about the table, whichever filter was asked for
  it("a 403 deletes all rows of the table, and of no other", async () => {
    const store = await seenOnline();
    server.online = true;
    server.rows("/orders2/query", ORDERS).on("/orders/one/1", { status: 403 });
    await client(store, "/orders2").query();
    await client(store)
      .one(1)
      .catch(() => {});
    await written(name);
    server.online = false;
    await expect(client(store).query()).rejects.toThrow(TransportError);
    expect(await client(store, "/orders2").query()).toEqual(ORDERS);
    expect(await client(store).meta()).toEqual({ marker: "meta" });
  });
});

// Why without: a worker has no localStorage, and some browsers refuse it
describe.each([
  ["with localStorage", true],
  ["without localStorage", false],
])("the data belongs to one user, %s", (_label, stored) => {
  beforeEach(() => {
    if (stored) return;
    const refused = () => {
      throw new DOMException("denied", "SecurityError");
    };
    vi.stubGlobal("localStorage", { getItem: refused, setItem: refused, removeItem: refused });
  });

  it("without a user nothing is kept and nothing is answered", async () => {
    const store = tab();
    await client(store).query();
    expect(await kept(name)).toEqual([]);
    server.online = false;
    await expect(client(store).query()).rejects.toThrow(TransportError);
  });

  it("sign-out deletes everything in all tabs, also without a network", async () => {
    const first = await seenOnline();
    const second = tab();
    await second.setUser("ada");
    expect(await client(second).query()).toEqual(ORDERS);
    await first.setUser(null);
    expect(await kept(name)).toEqual([]);
    for (const store of [first, second]) {
      await expect(client(store).query()).rejects.toThrow(TransportError);
      await expect(client(store).meta()).rejects.toThrow(TransportError);
    }
  });

  it("after a sign-out in one tab the other one keeps nothing either", async () => {
    const first = await seenOnline();
    const second = tab();
    await second.setUser("ada");
    await first.setUser(null);
    server.online = true;
    await client(second).query();
    expect(await kept(name)).toEqual([]);
  });

  it("another user starts with an empty store", async () => {
    const store = await seenOnline("ada");
    await store.setUser("bob");
    expect(await kept(name)).toEqual([]);
    await expect(client(store).query()).rejects.toThrow(TransportError);
  });

  it.each([
    ["the same tab", false],
    ["another tab", true],
  ])("a late answer of the first user is dropped: sign-out in %s", async (_, elsewhere) => {
    const store = tab();
    await store.setUser("ada");
    let answer!: () => void;
    const waiting = new Promise<void>((done) => (answer = done));
    server.on("/orders/query", async () => {
      await waiting;
      return { body: ORDERS, rows: "seen" };
    });
    const late = client(store).query();
    await written(name);
    const other = elsewhere ? tab() : store;
    await other.setUser(null);
    await other.setUser("bob");
    answer();
    expect(await late).toEqual(ORDERS);
    expect(await kept(name)).toEqual([]);
  });

  it("the same user again keeps the data", async () => {
    const store = await seenOnline();
    await store.setUser("ada");
    expect(await client(store).query()).toEqual(ORDERS);
  });

  it("an app that starts without a network shows the data of the last user", async () => {
    await seenOnline();
    const next = tab(); // the user cannot be asked for: no setUser
    expect(await client(next).query()).toEqual(ORDERS);
    expect(await client(next).meta()).toEqual({ marker: "meta" });
  });

  // Why: the server may answer to somebody else by now; the app has not said who it is
  it("an app that starts keeps nothing before setUser", async () => {
    await seenOnline();
    server.online = true;
    server.rows("/orders/query", [{ id: 2 }]);
    const next = tab();
    await client(next).query();
    await written(name);
    server.online = false;
    expect(await client(next).query()).toEqual(ORDERS);
  });
});

// Why: `Clear-Site-Data` of a sign-out, or the user in the settings of the browser
describe("a database that is deleted under the app", () => {
  it.each([true, false])("a late answer of the first user is not the next one's", async (all) => {
    const store = tab();
    await store.setUser("ada");
    const answer = heldBack("/orders/query");
    const late = client(store).query();
    await written(name);
    await dropDb(name);
    if (all) localStorage.clear();
    await store.setUser("bob");
    answer();
    await late;
    expect(await kept(name)).toEqual([]);
  });

  it("the tab of the first user does not show rows of the next one", async () => {
    const [ada, bob] = [tab(), tab()];
    await ada.setUser("ada");
    await dropDb(name);
    localStorage.clear();
    await bob.setUser("bob");
    await client(bob).query();
    expect(await kept(name)).toHaveLength(1);
    server.online = false;
    await expect(client(ada).query()).rejects.toThrow(TransportError);
    expect(await client(bob).query()).toEqual(ORDERS);
  });
});

describe("a change of the user that cannot be written", () => {
  const ways: [string, () => unknown][] = [
    ["the database is lost", lostDatabase],
    ["writes fail", failingWrites],
  ];

  it.each(ways)("sign-out: %s", async (_, breaks) => {
    const store = await seenOnline();
    const other = tab();
    breaks();
    await store.setUser(null);
    for (const each of [store, other])
      await expect(client(each).query()).rejects.toThrow(TransportError);
    vi.restoreAllMocks();
    expect(await nextStart()).toBe("nothing");
    expect(await kept(name)).toEqual([]);
  });

  it.each(ways)("another user: %s", async (_, breaks) => {
    const store = await seenOnline();
    breaks();
    await store.setUser("bob");
    vi.restoreAllMocks();
    expect(await nextStart()).toBe("nothing");
  });

  it.each(ways)("a 401: %s", async (_, breaks) => {
    const store = await seenOnline();
    server.online = true;
    server.on("/orders/1", { status: 401 });
    breaks();
    await client(store)
      .remove(1)
      .catch(() => {});
    await new Promise((next) => setTimeout(next, 20));
    vi.restoreAllMocks();
    expect(await nextStart()).toBe("nothing");
  });

  it.each([true, false])("the server names somebody else (localStorage: %s)", async (stored) => {
    if (!stored) vi.stubGlobal("localStorage", undefined);
    server.owner = "hash-ada";
    const store = await seenOnline();
    server.online = true;
    server.owner = "hash-bob";
    failingWrites();
    await client(store).one(1);
    await new Promise((next) => setTimeout(next, 20));
    server.online = false;
    await expect(client(store).query()).rejects.toThrow(TransportError);
    vi.restoreAllMocks();
    if (stored) expect(await nextStart()).toBe("nothing");
  });

  // Why: who is signed in cannot be written down, so nobody is
  it("localStorage is full: nothing of the last user is shown, and nothing is kept", async () => {
    const store = await seenOnline();
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await store.setUser("bob");
    server.online = true;
    await client(store).query();
    expect(await kept(name)).toEqual([]);
    expect(await nextStart()).toBe("nothing");
  });

  it("signing in afterwards works, in the same tab and in another", async () => {
    for (const again of [() => tab(), (store: OfflineStore) => store]) {
      const store = await seenOnline();
      failingWrites();
      await store.setUser(null);
      vi.restoreAllMocks();
      server.online = true;
      const next = again(store);
      await next.setUser("ada");
      expect(await kept(name)).toEqual([]);
      await client(next).query();
      expect(await nextStart()).toEqual(ORDERS);
      server.online = true;
    }
  });

  it("the page may go away at once: nothing is shown before the database is empty", async () => {
    const store = await seenOnline();
    void store.setUser(null);
    // (the page is gone here: its transaction never ran)
    lostDatabase();
    await new Promise((next) => setTimeout(next, 20));
    vi.restoreAllMocks();
    expect(await nextStart()).toBe("nothing");
  });
});

describe("two tabs change the user at the same time", () => {
  it.each([
    ["first", 0],
    ["last", 1],
  ])("the later call counts, whichever is written %s", async (_, slow) => {
    const tabs = [tab(), tab()];
    await tabs[0]!.setUser("ada");
    // The connection of one of them is lost and takes a while
    const open = indexedDB.open.bind(indexedDB);
    (tabs[slow] as any)._db._open = new Promise((done) =>
      setTimeout(() => {
        const request = open(name, 1);
        request.onsuccess = () => done(request.result);
      }, 20),
    );
    await Promise.all([tabs[0]!.setUser(null), tabs[1]!.setUser("bob")]);
    await client(tabs[1]!).query();
    expect(await kept(name)).toHaveLength(1);
    expect(await nextStart()).toEqual(ORDERS);
  });

  it("a sign-out that is called right after the sign-in counts", async () => {
    const store = tab();
    void store.setUser("ada");
    await store.setUser(null);
    await client(store).query();
    expect(await kept(name)).toEqual([]);
  });
});

describe("the server names the user", () => {
  it("somebody else empties the store, which stays off until setUser", async () => {
    server.owner = "hash-ada";
    const store = await seenOnline();
    server.online = true;
    server.owner = "hash-bob";
    await client(store).one(1);
    await written(name);
    expect(await kept(name)).toEqual([]);
    await client(store).query();
    expect(await kept(name)).toEqual([]);
    server.online = false;
    await expect(client(store).query()).rejects.toThrow(TransportError);
    server.online = true;
    await store.setUser("bob");
    await client(store).query();
    expect(await kept(name)).toHaveLength(1);
  });

  // Why: the lock must hold for an app that never calls setUser
  it("also with /meta, and before the app has called setUser", async () => {
    server.owner = "hash-ada";
    await seenOnline();
    server.online = true;
    server.owner = "hash-bob";
    clearMetaStore();
    const next = tab();
    await client(next, "/salaries").meta();
    expect(await kept(name)).toEqual([]);
  });

  // Why: the lock may come with a new version of the server, after the first data
  it("the first answer with a name deletes what came without one", async () => {
    const store = await seenOnline();
    server.online = true;
    server.owner = "hash-bob";
    await client(store).one(1);
    await written(name);
    expect(await kept(name)).toHaveLength(1);
  });

  it("an answer to nobody is not kept any more", async () => {
    server.owner = "hash-ada";
    const store = await seenOnline();
    server.online = true;
    server.owner = undefined;
    server.rows("/orders/query", [{ id: 3 }]);
    await client(store).query();
    await written(name);
    server.online = false;
    expect(await client(store).query()).toEqual(ORDERS);
  });
});

describe("/meta", () => {
  it("from the device is asked for again with the next call", async () => {
    const store = await seenOnline();
    const orders = client(store);
    expect(offlineInfo(await orders.meta())).toBeDefined();
    server.online = true;
    server.on("/orders/meta", { body: { marker: "new" } });
    const meta = await orders.meta();
    expect(meta).toEqual({ marker: "new" });
    expect(offlineInfo(meta)).toBeUndefined();
    expect(await orders.meta()).toBe(meta);
  });
});

describe("where there is no IndexedDB", () => {
  it("everything goes on as without a store", async () => {
    vi.stubGlobal("indexedDB", undefined);
    try {
      const store = tab();
      await store.setUser("ada");
      expect(await client(store).query()).toEqual(ORDERS);
      server.online = false;
      await expect(client(store).query()).rejects.toThrow(TransportError);
      await store.setUser(null);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("nor does a database that cannot be opened disturb the app", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const store = tab();
    await store.setUser("ada");
    expect(await client(store).query()).toEqual(ORDERS);
  });
});

describe("a database that makes trouble", () => {
  it("one that never answers stops nothing: after a while the store is off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(indexedDB, "open").mockImplementation(() => ({}) as IDBOpenDBRequest);
    const store = tab();
    const signedIn = store.setUser("ada");
    await vi.advanceTimersByTimeAsync(5000);
    await signedIn;
    expect(await client(store).query()).toEqual(ORDERS);
    server.online = false;
    const read = expect(client(store).query()).rejects.toThrow(TransportError);
    await vi.advanceTimersByTimeAsync(5000);
    await read;
  });

  it("no connection stays open after a write that failed", async () => {
    const store = await seenOnline();
    server.online = true;
    const open = vi.spyOn(indexedDB, "open");
    const close = vi.spyOn(IDBDatabase.prototype, "close");
    failingWrites();
    await Promise.all(Array.from({ length: 5 }, () => client(store).query()));
    await new Promise((next) => setTimeout(next, 50));
    expect(open.mock.calls.length).toBeGreaterThan(0);
    // (that of before was open too, and one may be new)
    expect(close.mock.calls.length).toBeGreaterThanOrEqual(open.mock.calls.length);
  });
});

describe("offlineInfo", () => {
  const vue = createRequire(new URL("../../../../docs/package.json", import.meta.url))("vue") as {
    ref<T>(value: T): { value: T };
    reactive<T extends object>(value: T): T;
  };

  it("is found through ref() and reactive() of Vue, and on the rows of a page", async () => {
    server.rows("/orders/pages?$page=1&$size=10", { data: ORDERS, count: 1 });
    const store = tab();
    await store.setUser("ada");
    await client(store).pages();
    await seenOnline();
    const rows = vue.ref(await client(store).query());
    const page = vue.ref(await client(store).pages());
    const state = vue.reactive({ page: await client(store).pages() });
    for (const result of [rows.value, page.value, page.value.data, state.page, state.page.data])
      expect(offlineInfo(result)).toEqual({ fetchedAt: expect.any(Number) });
    expect(page.value).toEqual({ data: ORDERS, count: 1 });
    expect(Object.keys(page.value)).toEqual(["data", "count"]);
    expect(JSON.stringify(rows.value)).toBe(JSON.stringify(ORDERS));
  });

  it("says nothing about what is no result", () => {
    for (const value of [undefined, null, 5, "x", [], {}])
      expect(offlineInfo(value)).toBeUndefined();
  });
});

describe("a client without a store", () => {
  it("sends the same requests and marks nothing", async () => {
    const plain = new Client("/orders", { fetch: server.fetch, offline: false });
    const rows = await plain.query();
    expect(offlineInfo(rows)).toBeUndefined();
    const without = [...server.requests];
    server.requests.length = 0;
    const store = tab();
    await store.setUser("ada");
    await client(store).query();
    expect(server.requests).toEqual(without);
    server.online = false;
    await expect(plain.query()).rejects.toThrow(TransportError);
  });
});

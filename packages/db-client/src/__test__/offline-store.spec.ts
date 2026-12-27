import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Client, clearMetaStore, offlineInfo, TransportError } from "../index";
import { createOfflineStore, type OfflineStoreOptions } from "../offline";
import { FakeServer, kept, written } from "./offline-server";

// What a user has seen is answered from the device while no answer comes from
// the server. Two stores with one name are two tabs of a browser.

let server: FakeServer;
let name: string;
let counter = 0;

const ORDERS = [{ id: 1, status: "new" }];

beforeEach(() => {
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
});

const tab = (options?: OfflineStoreOptions) => createOfflineStore({ name, ...options });
const client = (offline: ReturnType<typeof tab>, path = "/orders", locale?: string) =>
  new Client(path, { fetch: server.fetch, offline, locale });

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

  it("`offline: false` takes no answer from the device", async () => {
    const store = await seenOnline();
    await expect(client(store).one(1, {}, { offline: false })).rejects.toThrow(TransportError);
    await expect(client(store).query({}, { offline: false })).rejects.toThrow(TransportError);
  });

  it("each language has its own answers", async () => {
    const store = tab();
    await store.setUser("ada");
    await client(store, "/orders", "de").query();
    await written(name);
    server.online = false;
    expect(await client(store, "/orders", "de").query()).toEqual(ORDERS);
    await expect(client(store, "/orders", "en").query()).rejects.toThrow(TransportError);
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
    const store = tab({ maxSize: 1000 });
    await store.setUser("ada");
    for (let id = 1; id <= 5; id++) {
      server.rows(`/orders/one/${id}`, { id, note: "x".repeat(270) });
      await client(store).one(id);
      await written(name);
      vi.setSystemTime(Date.now() + 1000);
    }
    const ids = (await kept(name)).map((entry): number => JSON.parse(entry.text).id);
    expect(ids.toSorted((a, b) => a - b)).toEqual([3, 4, 5]);
  });

  // Why: the server ended the session, so nobody is signed in on this device
  it("a 401 deletes everything, in all tabs; the next answer is kept again", async () => {
    const store = await seenOnline();
    const other = tab();
    server.online = true;
    server.on("/salaries/query", { status: 401 });
    await client(store, "/salaries")
      .query()
      .catch(() => {});
    await written(name);
    expect(await kept(name)).toEqual([]);
    server.online = false;
    await expect(client(other).query()).rejects.toThrow(TransportError);
    server.online = true;
    await client(store).query();
    await written(name);
    expect(await kept(name)).toHaveLength(1);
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

describe("the data belongs to one user", () => {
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

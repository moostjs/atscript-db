/**
 * `ClientLike<T, W>` (since 0.1.196): the public surface of `Client`, derived
 * from the class. A class-free object literal stands in for a `Client`; a
 * member missing from it is a type error. The helper aliases `Client`'s
 * signatures name are exported for such implementations. Since 0.1.199 the
 * third type parameter `O` types an implementation's own per-call options.
 */
import { describe, it, expect, expectTypeOf } from "vite-plus/test";

import {
  Client,
  ClientError,
  type AggregateRows,
  type ClientLike,
  type InsertedRow,
  type MetaResponse,
  type ReadRow,
  type SingleInsertOf,
  type TClientCallOptions,
} from "../index";

// Synthetic Atscript-shaped type (generic model).
declare class Item {
  id: number;
  name: string;
  static __is_atscript_annotated_type: true;
  static type: { __dataType?: Item };
  static __ownProps: { id: number; name: string };
  static __navProps: Record<never, never>;
  static __pk: number;
}

const META = { fields: {} } as unknown as MetaResponse;

/** What a read-only implementation answers for an operation it cannot perform. */
function notSupported(operation: string): Promise<never> {
  return Promise.reject(
    new ClientError(400, {
      message: `${operation} is not supported`,
      statusCode: 400,
      code: "NOT_SUPPORTED",
    }),
  );
}

/**
 * A read-only stand-in: no class, every member present. The generic read
 * methods return rows typed by the call's query, so plain rows are cast.
 */
function readOnlyItems(rows: Array<{ id: number; name: string }>): ClientLike<typeof Item> {
  return {
    meta: async () => META,
    query: async () => rows as never,
    pages: async () =>
      ({ data: rows, page: 1, itemsPerPage: rows.length, pages: 1, count: rows.length }) as never,
    one: async (id) => rows.find((row) => row.id === id) ?? null,
    count: async () => rows.length,
    getValidator: () => notSupported("getValidator"),
    preflight: () => notSupported("preflight"),
    invalidateMeta: () => {},
    metaEtag: () => undefined,
    metaStore: undefined,
    availableActions: async () => ({ actions: [] }),
    getActionForm: async () => null,
    getActionFormTexts: async () => undefined,
    aggregate: () => notSupported("aggregate"),
    geoSearch: () => notSupported("geoSearch"),
    geoPages: () => notSupported("geoPages"),
    insert: () => notSupported("insert"),
    update: () => notSupported("update"),
    replace: () => notSupported("replace"),
    remove: () => notSupported("remove"),
    action: () => notSupported("action"),
    actionOnQuery: () => notSupported("actionOnQuery"),
    countActionTarget: () => notSupported("countActionTarget"),
  };
}

describe("ClientLike", () => {
  it("a class-free object literal satisfies it and answers through it", async () => {
    const items = readOnlyItems([{ id: 1, name: "a" }]);
    expect(await items.query()).toEqual([{ id: 1, name: "a" }]);
    expect(await items.one(1)).toEqual({ id: 1, name: "a" });
    const error = await items.insert({ name: "b" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({ status: 400, body: { code: "NOT_SUPPORTED" } });
  });

  it("is the class's public surface: a Client is one, private members are not part of it", () => {
    const client = new Client<typeof Item>("/api/items");
    expectTypeOf(client).toMatchTypeOf<ClientLike<typeof Item>>();
    expectTypeOf<ClientLike<typeof Item>>().not.toHaveProperty("_path");
    expectTypeOf<keyof ClientLike<typeof Item>>().toEqualTypeOf<keyof Client<typeof Item>>();
  });

  it("requires every member", () => {
    const { query: _query, ...rest } = readOnlyItems([]);
    // @ts-expect-error — `query` is missing
    const incomplete: ClientLike<typeof Item> = rest;
    expect(incomplete).toBeDefined();
  });

  it("keeps the signatures: overloads and typed rows", () => {
    type Items = ClientLike<typeof Item>;
    expectTypeOf<Awaited<ReturnType<Items["count"]>>>().toEqualTypeOf<number>();
    expectTypeOf<ReadRow<typeof Item, {}>>().toHaveProperty("name");
    expectTypeOf<InsertedRow<typeof Item>>().toHaveProperty("id");
    expectTypeOf<SingleInsertOf<typeof Item>>().toHaveProperty("name");
    expectTypeOf<
      AggregateRows<{ name: string }, { controls: { $groupBy: ["name"]; $select: ["name"] } }>
    >().toBeArray();
  });
});

/** An implementation's own per-call options: `TClientCallOptions` plus `batch`. */
interface BatchOptions extends TClientCallOptions {
  batch?: string;
}

/** {@link readOnlyItems} whose reads and writes record the `batch` option they were called with. */
function batchedItems(
  seen: Array<string | undefined>,
): ClientLike<typeof Item, typeof Item, BatchOptions> {
  const record = (opts?: BatchOptions) => {
    seen.push(opts?.batch);
    return Promise.resolve(undefined as never);
  };
  return {
    ...readOnlyItems([]),
    query: async (_query, opts) => record(opts),
    count: async (_query, opts) => record(opts),
    one: async (_id, _query, opts) => record(opts),
    insert: async (_data: unknown, opts?: BatchOptions) => record(opts),
    update: async (_data, opts) => record(opts),
    replace: async (_data, opts) => record(opts),
    remove: async (_id, opts) => record(opts),
  };
}

describe("ClientLike with its own per-call options (O)", () => {
  it("an implementation declares them as the third type parameter and receives them", async () => {
    const seen: Array<string | undefined> = [];
    const items = batchedItems(seen);
    const { signal } = new AbortController();
    await items.query({ filter: { name: "a" } }, { batch: "query", signal });
    await items.count({}, { batch: "count" });
    await items.one(1, {}, { batch: "one" });
    await items.insert({ name: "a" }, { batch: "insert" });
    await items.insert([{ name: "a" }], { batch: "insert-ignore", onConflict: "ignore" });
    await items.insert({ name: "a" }, { batch: "insert-returning", returning: true });
    await items.update({ id: 1, name: "b" }, { batch: "update" });
    await items.replace({ id: 1, name: "b" }, { batch: "replace" });
    await items.remove(1, { batch: "remove" });
    expect(seen).toEqual([
      "query",
      "count",
      "one",
      "insert",
      "insert-ignore",
      "insert-returning",
      "update",
      "replace",
      "remove",
    ]);
  });

  it("types every per-call option parameter as O, the insert overloads included", () => {
    type Batched = ClientLike<typeof Item, typeof Item, BatchOptions>;
    expectTypeOf<Parameters<Batched["query"]>[1]>().toEqualTypeOf<BatchOptions | undefined>();
    expectTypeOf<Parameters<Batched["update"]>[1]>().toEqualTypeOf<BatchOptions | undefined>();
    expectTypeOf<Parameters<Batched["remove"]>[1]>().toEqualTypeOf<BatchOptions | undefined>();
    const items = batchedItems([]);
    const returning = () => items.insert({ name: "a" }, { batch: "b", returning: true });
    expectTypeOf<Awaited<ReturnType<typeof returning>>>().toHaveProperty("row");
    const ignored = () => items.insert([{ name: "a" }], { batch: "b", onConflict: "ignore" });
    expectTypeOf<Awaited<ReturnType<typeof ignored>>>().toHaveProperty("conflicts");
  });

  it("a plain Client does not accept them; the defaults keep ClientLike<T> as before", () => {
    const client = new Client<typeof Item>("/api/items");
    // Never called: the calls are only type-checked.
    const calls = () => [
      // @ts-expect-error — `batch` is no option of a plain `Client`
      client.query({}, { batch: "b" }),
      // @ts-expect-error — nor of its insert overloads
      client.insert({ name: "a" }, { batch: "b" }),
      // @ts-expect-error — nor of its writes
      client.update({ id: 1, name: "b" }, { batch: "b" }),
      client.query({}, { signal: new AbortController().signal }),
      client.insert({ name: "a" }, { onConflict: "ignore" }),
    ];
    expect(calls).toBeTypeOf("function");
    // An implementation with its own options still passes where `ClientLike<T>` is taken.
    expectTypeOf(batchedItems([])).toMatchTypeOf<ClientLike<typeof Item>>();
  });
});

import { describe, expect, it, vi } from "vite-plus/test";

import { Client } from "../client";
import { ClientError } from "../client-error";

/**
 * A query too long for an address goes by POST, when `/meta` says that the
 * server reads by POST. An older server gets the GET, as before.
 */

const IDS = Array.from({ length: 2000 }, (_, i) => i + 1);
const LONG = { filter: { id: { $in: IDS } }, controls: { $limit: 5 } };

function boot(meta: { status?: number; readsByPost?: boolean } = { readsByPost: true }) {
  const calls: { method: string; url: string; body?: { q: string } }[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method!,
      url,
      ...(init.body ? { body: JSON.parse(init.body as string) as { q: string } } : {}),
    });
    if (url.endsWith("/meta")) {
      const { status = 200, ...body } = meta;
      return Response.json(body, { status });
    }
    return Response.json([]);
  });
  const client = new Client("/api/orders", { fetch: fetch as never, metaStore: false });
  return { client, calls, reads: () => calls.filter((c) => !c.url.endsWith("/meta")) };
}

describe("a query too long for an address", () => {
  it("goes by POST, with the text of the address in the body", async () => {
    const { client, calls, reads } = boot();
    await client.query(LONG);
    await client.query(LONG);
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "POST"]);
    expect(reads()[0]!.url).toBe("/api/orders/query");
    const old = boot({});
    await old.client.query(LONG);
    expect(old.reads()[0]).toEqual({
      method: "GET",
      url: `/api/orders/query?${reads()[0]!.body!.q}`,
    });
  });

  it("a short one goes by GET and asks for no /meta", async () => {
    const { client, calls } = boot();
    await client.query({ filter: { id: 1 } });
    expect(calls).toEqual([{ method: "GET", url: "/api/orders/query?id=1" }]);
  });

  it("switches for the length of the whole address", async () => {
    const { client, reads } = boot();
    const name = (length: number) => ({ filter: { name: "x".repeat(length) } });
    const rest = "/api/orders/query?name=".length;
    await client.query(name(7000 - rest));
    await client.query(name(7001 - rest));
    expect(reads().map((c) => c.method)).toEqual(["GET", "POST"]);
  });

  it("counts, pages, totals and distances too", async () => {
    const { client, reads } = boot();
    const { filter } = LONG;
    await client.count({ filter });
    await client.pages({ filter, controls: {} }, 2, 10);
    await client.aggregate({ filter, controls: { $groupBy: ["id"], $select: ["id"] } } as never);
    await client.geoSearch([1, 2], { filter });
    expect(reads().map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/orders/query",
      "POST /api/orders/pages",
      "POST /api/orders/query",
      "POST /api/orders/geo",
    ]);
  });

  it("without a readable /meta it is sent as before", async () => {
    const { client, reads } = boot({ status: 403 });
    await client.query(LONG);
    expect(reads()[0]!.method).toBe("GET");
  });

  it("an error of the POST is the error of the call", async () => {
    const fetch = vi.fn(async (url: string) =>
      url.endsWith("/meta")
        ? Response.json({ readsByPost: true })
        : Response.json({ statusCode: 403, message: "read only" }, { status: 403 }),
    );
    const client = new Client("/api/orders", { fetch: fetch as never, metaStore: false });
    await expect(client.query(LONG)).rejects.toThrow(ClientError);
    await expect(client.query(LONG)).rejects.toThrow("read only");
  });
});

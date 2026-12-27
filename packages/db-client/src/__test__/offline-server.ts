import type { MetaResponse } from "../types";

type TAnswer = { body?: unknown; status?: number; rows?: string; owner?: string };

/** A server in the test: answers by address, may be unreachable, may name the user. */
export class FakeServer {
  online = true;
  /** Sent with every answer that has none of its own. */
  owner?: string;
  readonly requests: string[] = [];
  private readonly _answers = new Map<string, TAnswer | (() => TAnswer | Promise<TAnswer>)>();

  on(url: string, answer: TAnswer | (() => TAnswer | Promise<TAnswer>)): this {
    this._answers.set(url, answer);
    return this;
  }

  /** Rows that may be kept, at `url`. */
  rows(url: string, body: unknown, rows = "seen"): this {
    return this.on(url, { body, rows });
  }

  /** A table that may be kept whole. */
  table(path: string, meta: Partial<MetaResponse>, rows: unknown[]): this {
    this.on(`${path}/meta`, { body: meta });
    this.on(`${path}/query?$count`, { body: rows.length, rows: "all" });
    return this.rows(`${path}/query?$limit=5001`, rows, "all");
  }

  readonly fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    this.requests.push(`${method} ${url}`);
    if (init?.signal?.aborted) throw new DOMException("stopped", "AbortError");
    if (!this.online) throw new TypeError("Failed to fetch");
    const found = this._answers.get(url);
    const answer = typeof found === "function" ? await found() : found;
    const { body = { message: "no" }, status = found ? 200 : 404 } = answer ?? {};
    const headers = new Headers({ "content-type": "application/json" });
    if (answer?.rows) headers.set("atscript-offline", answer.rows);
    const owner = answer && "owner" in answer ? answer.owner : this.owner;
    if (owner) headers.set("atscript-offline-owner", owner);
    return new Response(JSON.stringify(body), { status, headers });
  }) as unknown as typeof globalThis.fetch;
}

/** Waits until everything that the store has begun is written to the database. */
export async function written(name: string): Promise<void> {
  for (let round = 0; round < 3; round++) {
    await new Promise((next) => setTimeout(next, 5));
    const db = await openDb(name);
    await new Promise<void>((done) => {
      const tx = db.transaction(["state", "entries"], "readwrite");
      tx.oncomplete = () => done();
      tx.objectStore("state").get("state");
    });
    db.close();
  }
}

/** The kept entries, as they lie in the database. */
export async function kept(name: string): Promise<{ key: string; text: string }[]> {
  await written(name);
  const db = await openDb(name);
  const entries = await new Promise<{ key: string; text: string }[]>((done) => {
    const request = db.transaction("entries").objectStore("entries").getAll();
    request.onsuccess = () => done(request.result);
  });
  db.close();
  return entries;
}

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const request = indexedDB.open(name, 1);
    request.onsuccess = () => done(request.result);
    request.onerror = () => fail(request.error!);
  });
}

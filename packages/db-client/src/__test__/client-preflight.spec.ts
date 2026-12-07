import { describe, it, expect, expectTypeOf, vi, beforeAll } from "vite-plus/test";
import { serializeAnnotatedType, type TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { Client } from "../client";
import { ClientValidationError } from "../validator";
import type { MetaResponse } from "../types";

/**
 * `client.preflight(data, mode)`: the browser-side checks of a write — `$cas`
 * lifted, `@normalize.*` applied, validated for the mode — run without
 * sending anything. The writes run the same method, so a record that passes
 * `preflight` is the record the write sends, and one that fails it fails the
 * write with the same error.
 */

// Synthetic Atscript-shaped type (generic model) for the compile-only assertions.
declare class Item {
  id: number;
  name: string;
  static __is_atscript_annotated_type: true;
  static type: { __dataType?: Item };
  static __ownProps: { id: number; name: string };
  static __navProps: Record<never, never>;
  static __pk: number;
}

let userMeta: MetaResponse;
let versionedMeta: MetaResponse;

const base = {
  searchable: false,
  vectorSearchable: false,
  searchIndexes: [],
  primaryKeys: ["id"],
  preferredId: ["id"],
  relations: [],
  fields: {},
  actions: [],
  crud: {},
};

beforeAll(async () => {
  const normalize = (await import("./fixtures/normalize-writes.as")) as Record<string, unknown>;
  userMeta = {
    ...base,
    type: serializeAnnotatedType(normalize.NwUser as unknown as TAtscriptAnnotatedType, {
      refDepth: 0.5,
    }),
  } as unknown as MetaResponse;
  const tables = (await import("./fixtures/test-table.as")) as Record<string, unknown>;
  versionedMeta = {
    ...base,
    versionColumn: "version",
    type: serializeAnnotatedType(tables.VersionedUser as unknown as TAtscriptAnnotatedType, {
      processAnnotation: ({ key, value }) =>
        key.startsWith("db.") && key !== "db.column.version" && !key.startsWith("db.default")
          ? undefined
          : { key, value },
    }),
  } as unknown as MetaResponse;
});

function mockFetch(meta: () => MetaResponse) {
  return vi.fn().mockImplementation((url: string) =>
    Promise.resolve({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Map() as unknown as Headers,
      json: () => Promise.resolve(url.endsWith("/meta") ? meta() : { insertedId: 1 }),
    }),
  );
}

const writes = (fetchFn: ReturnType<typeof vi.fn>) =>
  fetchFn.mock.calls.filter(([url]) => !String(url).endsWith("/meta"));

async function rejection(promise: Promise<unknown>): Promise<ClientValidationError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ClientValidationError);
  return error as ClientValidationError;
}

describe("Client.preflight", () => {
  it("returns the payload the write would send, and sends nothing", async () => {
    // protects: the prepared payload (normalized) without a request
    const fetchFn = mockFetch(() => userMeta);
    const client = new Client("/api/users", { fetch: fetchFn });
    const draft = { email: " Ann@Example.COM ", name: " Ann " };
    const prepared = await client.preflight(draft, "insert");
    expect(prepared).toEqual({ email: "ann@example.com", name: "Ann" });
    expect(draft).toEqual({ email: " Ann@Example.COM ", name: " Ann " });
    expect(writes(fetchFn)).toHaveLength(0);
    // an array, as the write takes
    expect(
      await client.preflight(
        [
          { id: 1, name: " B " },
          { id: 2, code: "x" },
        ],
        "patch",
      ),
    ).toEqual([
      { id: 1, name: "B" },
      { id: 2, code: "X" },
    ]);
  });

  it("throws the ClientValidationError the write throws", async () => {
    // protects: one source of truth — same error, same entries, for preflight and the write
    const fetchFn = mockFetch(() => userMeta);
    const client = new Client("/api/users", { fetch: fetchFn });
    const bad = { email: "a b@x.io", name: "a" };
    const fromPreflight = await rejection(client.preflight(bad, "insert"));
    const fromInsert = await rejection(client.insert(bad));
    expect(fromPreflight.errors).toEqual(fromInsert.errors);
    expect(fromPreflight.errors[0]!.path).toBe("email");
    expect(writes(fetchFn)).toHaveLength(0);
  });

  it("validates for the mode: a patch may leave out what an insert needs", async () => {
    // protects: the mode picks the validator, as the write's mode does
    const client = new Client("/api/users", { fetch: mockFetch(() => userMeta) });
    await rejection(client.preflight({ name: "a" } as never, "insert"));
    await expect(client.preflight({ id: 1, name: "a" }, "patch")).resolves.toEqual({
      id: 1,
      name: "a",
    });
  });

  it("lifts $cas to the version field, as update() sends it", async () => {
    // protects: the OCC wire shape comes out of preflight too
    const client = new Client("/api/users", { fetch: mockFetch(() => versionedMeta) });
    await expect(
      client.preflight({ id: 1, name: "a", $cas: { version: 3 } } as never, "patch"),
    ).resolves.toEqual({ id: 1, name: "a", version: 3 });
    const error = await rejection(
      client.preflight({ name: "a", $cas: { version: 3 } } as never, "insert"),
    );
    expect(error.errors[0]!.path).toBe("$cas");
  });

  it("returns the payload as sent: copy-on-change, the caller's object when nothing changed", async () => {
    // protects: the documented identity — a lifted / normalized payload is a new
    // object (the input untouched), an unchanged one is the input itself
    const users = new Client("/api/users", { fetch: mockFetch(() => userMeta) });
    const clean = { email: "ann@example.com", name: "Ann" };
    expect(await users.preflight(clean, "insert")).toBe(clean);
    const raw = { email: " Ann@Example.COM ", name: "Ann" };
    const normalized = await users.preflight(raw, "insert");
    expect(normalized).not.toBe(raw);
    expect(raw.email).toBe(" Ann@Example.COM ");
    const versioned = new Client("/api/users", { fetch: mockFetch(() => versionedMeta) });
    const withCas = { id: 1, name: "a", $cas: { version: 3 } };
    const lifted = (await versioned.preflight(withCas as never, "patch")) as Record<
      string,
      unknown
    >;
    expect(lifted).not.toBe(withCas);
    expect("$cas" in lifted).toBe(false);
    expect(withCas.$cas).toEqual({ version: 3 });
  });

  it("is typed by the write model per mode", () => {
    // protects: the data a mode takes is the data the write of that mode takes (compile-only)
    const typed = (client: Client<typeof Item>) => {
      expectTypeOf(client.preflight({ name: "a" }, "insert")).resolves.toEqualTypeOf<{
        name: string;
      }>();
      void client.preflight({ id: 1, name: "a" }, "patch");
      void client.preflight([{ id: 1, name: "a" }], "replace");
      // @ts-expect-error — `nme` is not a field
      void client.preflight({ nme: "a" }, "insert");
      // @ts-expect-error — not a write mode
      void client.preflight({ name: "a" }, "upsert");
    };
    expect(typeof typed).toBe("function");
  });
});

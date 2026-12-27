import { describe, it, expect, expectTypeOf } from "vite-plus/test";

import { ClientError } from "../client-error";
import { Client } from "../client";
import type { ServerError } from "../types";

// Since 0.1.165 the error body is extensible: `ClientError<B>` types a body
// that carries domain fields next to the envelope (`code`, `limit`, …), and
// `ServerError` itself admits extra fields, the `DbError` `code` and the
// per-entry `code` / `params` moost-db sends. Before, `body` was the closed
// `ServerError`, so reading or building such a body needed a cast.

interface CapBody extends ServerError {
  code: "cap_reached";
  limit: number;
}

describe("ClientError body typing", () => {
  it("types a domain body through the generic parameter", () => {
    const error = new ClientError<CapBody>(409, {
      message: "Cap reached",
      statusCode: 409,
      code: "cap_reached",
      limit: 3,
    });
    expectTypeOf(error.body.limit).toEqualTypeOf<number>();
    expect(error.body.limit).toBe(3);
    expect(error.status).toBe(409);
  });

  it("the default body admits extra fields and the db error codes", () => {
    const error: ClientError = new ClientError(409, {
      message: "Value must be unique",
      statusCode: 409,
      code: "CONFLICT",
      tier: "basic",
      errors: [
        {
          path: "name",
          message: "Value must be unique",
          code: "UNIQUE",
          params: { index: "by_name", fields: ["name"] },
        },
      ],
    });
    expectTypeOf(error.body.code).toEqualTypeOf<string | undefined>();
    expectTypeOf(error.errors[0]!.params).toEqualTypeOf<Record<string, unknown> | undefined>();
    expect(error.body.tier).toBe("basic");
    expect(error.errors[0]!.code).toBe("UNIQUE");
  });
});

describe("an error response whose body is no error envelope", () => {
  it.each([
    ["null", null],
    ["a string", "down"],
    ["an array", [1]],
  ])("%s: a ClientError with the status", async (_name, body) => {
    const client = new Client("/api/users", {
      metaStore: false,
      fetch: async () => Response.json(body, { status: 502, statusText: "Bad Gateway" }),
    });
    const error = await client.query().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({
      status: 502,
      body: { message: "Bad Gateway", statusCode: 502 },
    });
  });
});

describe("Retry-After", () => {
  const failWith = async (status: number, retryAfter: string, body?: unknown) => {
    const init = { status, statusText: "Slow down", headers: { "Retry-After": retryAfter } };
    const client = new Client("/api/users", {
      metaStore: false,
      fetch: async () => (body ? Response.json(body, init) : new Response("<html>", init)),
    });
    return (await client.query().catch((e: unknown) => e)) as ClientError;
  };

  it.each([429, 503])("%i: the seconds become params.retryAfter", async (status) => {
    const error = await failWith(status, "30");
    expect(error.errors).toEqual([{ path: "", message: "Slow down", params: { retryAfter: 30 } }]);
  });

  it("a date becomes the seconds until then, and a past one 0", async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toUTCString();
    const wait = (await failWith(503, at(60_000))).errors[0]!.params!.retryAfter;
    expect(wait).toBeGreaterThanOrEqual(58);
    expect(wait).toBeLessThanOrEqual(60);
    expect((await failWith(503, at(-60_000))).errors[0]!.params).toEqual({ retryAfter: 0 });
  });

  it("joins the params of the entry that the server sent", async () => {
    const entry = { path: "", message: "Busy", code: "STORE_THROTTLED", params: { limit: 5 } };
    const error = await failWith(429, "7", { message: "Busy", statusCode: 429, errors: [entry] });
    expect(error.errors).toEqual([{ ...entry, params: { limit: 5, retryAfter: 7 } }]);
  });

  it("the value of the body wins", async () => {
    const errors = [{ path: "", message: "Busy", params: { retryAfter: 29.2 } }];
    const error = await failWith(429, "30", { message: "Busy", statusCode: 429, errors });
    expect(error.errors).toEqual(errors);
  });

  it.each([
    [429, "soon"],
    [500, "30"],
  ])("%i with %j changes nothing", async (status, value) => {
    expect((await failWith(status, value)).errors).toEqual([]);
  });
});

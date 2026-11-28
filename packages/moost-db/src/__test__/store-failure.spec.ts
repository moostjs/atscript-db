/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test container */
import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import { DbError, type DbErrorCode } from "@atscript/db";
import { Get } from "@moostjs/event-http";
import { Controller, Param, getMoostInfact } from "moost";

import { MOOST_DB_MESSAGES } from "../http-errors";
import { UseValidationErrorTransform } from "../validation-interceptor";
import { bootHttp, httpReplyFor, type THttpSend } from "./test-utils";

// Since 0.1.197 an adapter over a remote store reports the store's failure
// with `STORE_FAILED` (502), `STORE_TIMEOUT` (504) or `STORE_THROTTLED` (429,
// `Retry-After` from the entry's `params.retryAfter`); every DbError answered
// 5xx is logged with the store's error (`cause`).

const cause = new Error("upstream answered: maintenance window");
const storeError = (code: DbErrorCode, params?: Record<string, unknown>) =>
  new DbError(code, [{ path: "", message: "The data store failed", params }], undefined, { cause });

/** What `GET /store/:case` throws. */
const CASES: Record<string, () => DbError> = {
  failed: () => storeError("STORE_FAILED"),
  timeout: () => storeError("STORE_TIMEOUT"),
  throttled: () => storeError("STORE_THROTTLED"),
  "throttled-wait": () => storeError("STORE_THROTTLED", { retryAfter: 29.2 }),
  // a wait too large to print as whole seconds
  "throttled-huge": () => storeError("STORE_THROTTLED", { retryAfter: 1e21 }),
  "not-found": () => new DbError("NOT_FOUND", [{ path: "id", message: "Not found" }]),
  busy: () => new DbError("DEADLOCK", [{ path: "", message: "Deadlock" }]),
  // a cause without a stack (a `DbError` the adapter wrapped)
  wrapped: () =>
    new DbError("STORE_FAILED", [{ path: "", message: "The data store failed" }], undefined, {
      cause: new DbError("CONFLICT", [{ path: "", message: "inner store text" }]),
    }),
};

let send: THttpSend;

beforeAll(async () => {
  getMoostInfact()._cleanup();

  @Controller("store")
  @UseValidationErrorTransform()
  class Store {
    @Get(":case")
    fail(@Param("case") name: string) {
      throw CASES[name]!();
    }
  }

  send = await bootHttp(Store);
});

describe("store failures over HTTP", () => {
  it.each([
    ["failed", 502, "STORE_FAILED"],
    ["timeout", 504, "STORE_TIMEOUT"],
    ["throttled", 429, "STORE_THROTTLED"],
  ] as const)(
    "%s answers %i under its code (envelope and entry), with a message template",
    async (name, status, code) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const res = await send("GET", `/store/${name}`);
        expect(res.status).toBe(status);
        expect(res.body).toMatchObject({
          statusCode: status,
          code,
          message: "The data store failed",
        });
        expect(res.body.errors).toEqual([{ path: "", message: "The data store failed", code }]);
        expect(MOOST_DB_MESSAGES[code]).toBeTypeOf("string");
      } finally {
        logged.mockRestore();
      }
    },
  );

  it("a throttled answer whose entry names retryAfter sends Retry-After in whole seconds", async () => {
    const res = await send("GET", "/store/throttled-wait");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.body.errors[0].params).toEqual({ retryAfter: 29.2 });
  });

  it("a throttled answer without retryAfter sends no Retry-After", async () => {
    const res = await send("GET", "/store/throttled");
    expect(res.status).toBe(429);
    expect(res.headers).not.toHaveProperty("retry-after");
  });

  it("a 5xx is logged with the store's error; a 4xx is not logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await send("GET", "/store/failed")).status).toBe(502);
      expect(logged).toHaveBeenCalledTimes(1);
      const line = String(logged.mock.calls[0][0]);
      expect(line).toContain("moost-db");
      expect(line).toContain("The data store failed");
      expect(line).toContain("upstream answered: maintenance window");

      logged.mockClear();
      expect((await send("GET", "/store/not-found")).status).toBe(400);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("a 503 is logged as a warning; a cause without a stack is logged by its name and message", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await send("GET", "/store/busy")).status).toBe(503);
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(String(warnings.mock.calls[0][0])).toContain("Deadlock");
      expect(errors).not.toHaveBeenCalled();

      expect((await send("GET", "/store/wrapped")).status).toBe(502);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0][0])).toContain("DbError: inner store text");
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
  });

  it("a retryAfter too large for whole seconds sends no Retry-After", async () => {
    const res = await send("GET", "/store/throttled-huge");
    expect(res.status).toBe(429);
    expect(res.headers).not.toHaveProperty("retry-after");
  });

  it("the hook called outside an event answers without logging or setting a header", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(httpReplyFor(CASES["throttled-wait"]!()).body.statusCode).toBe(429);
      expect(httpReplyFor(CASES.failed!()).body.statusCode).toBe(502);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

import { describe, it, expect } from "vite-plus/test";
import {
  DB_ERROR_MESSAGES,
  DB_VALIDATOR_MESSAGES,
  DbError,
  type DbErrorCode,
  type TDbErrorEntryCode,
} from "@atscript/db";
import { VALIDATOR_MESSAGES } from "@atscript/typescript/utils";

import type { TActionTargetErrorCode } from "../actions/action-target-error";
import { MOOST_DB_MESSAGES } from "../http-errors";
import { CATALOGUES, httpReplyFor } from "./test-utils";

// Since 0.1.165 the `DbError` envelope carries the error's `code` (so a
// client can tell CONFLICT from FK_VIOLATION without parsing text) and each
// entry's `code` / `params` (to translate it). The engine text an entry keeps
// in `details` never reaches the client.

describe("DbError HTTP envelope", () => {
  it("carries the top-level code and per-entry code/params, never details", () => {
    const error = new DbError("CONFLICT", [
      {
        path: "householdId",
        message: 'The combination of "householdId", "name" must be unique',
        code: "UNIQUE",
        params: { index: "by_name", fields: ["householdId", "name"] },
        details: "UNIQUE constraint failed: items.householdId, items.name",
      },
    ]);
    const reply = httpReplyFor(error);
    expect(reply.body).toMatchObject({
      statusCode: 409,
      code: "CONFLICT",
      message: 'The combination of "householdId", "name" must be unique',
      errors: [
        {
          path: "householdId",
          message: 'The combination of "householdId", "name" must be unique',
          code: "UNIQUE",
          params: { index: "by_name", fields: ["householdId", "name"] },
        },
      ],
    });
    expect((reply.body as any).errors[0]).not.toHaveProperty("details");
  });

  it("NOT_SUPPORTED answers 400, its entry coded like the envelope (since 0.1.196)", () => {
    const message = "Vector search not supported by this adapter";
    const reply = httpReplyFor(new DbError("NOT_SUPPORTED", [{ path: "", message }]));
    expect(reply.body).toMatchObject({ statusCode: 400, code: "NOT_SUPPORTED", message });
    expect((reply.body as any).errors).toEqual([{ path: "", message, code: "NOT_SUPPORTED" }]);
  });

  it("a fault of the encryption set-up is a 500 that names no table, field or key", () => {
    const secret = 'Failed to decrypt "users.ssn" with key "k1"';
    for (const code of [
      "ENC_CONFIG_MISSING",
      "ENC_KEY_INVALID",
      "ENC_NOT_ENCRYPTED",
      "ENC_DECRYPT_FAILED",
    ] as const) {
      const { body } = httpReplyFor(new DbError(code, [{ path: "ssn", message: secret }]));
      const message = DB_ERROR_MESSAGES[code];
      expect(body).toMatchObject({ statusCode: 500, code, message });
      expect((body as any).errors).toEqual([{ path: "", message, code }]);
    }
  });

  it("a write whose row kept changing answers 409", () => {
    const error = new DbError("CAS_EXHAUSTED", [{ path: "$cas", message: "gave up" }]);
    expect(httpReplyFor(error).body).toMatchObject({ statusCode: 409, code: "CAS_EXHAUSTED" });
  });

  it("entries without a code stay { path, message }", () => {
    const reply = httpReplyFor(new DbError("NOT_FOUND", [{ path: "id", message: "Not found" }]));
    expect((reply.body as any).errors).toEqual([{ path: "id", message: "Not found" }]);
    expect(reply.body).toMatchObject({
      statusCode: 400,
      code: "NOT_FOUND",
      message: "Not found",
      errors: [{ path: "id", message: "Not found" }],
    });
  });
});

// The codes of real answers are checked by `bootHttp`'s `send` in every spec.
describe("message catalogues", () => {
  it("hold every declared code, each in one catalogue only", () => {
    // Does not compile when a code has no template.
    const all: Record<DbErrorCode | TDbErrorEntryCode | TActionTargetErrorCode, string> = {
      ...DB_ERROR_MESSAGES,
      ...MOOST_DB_MESSAGES,
    };
    expect(CATALOGUES).toMatchObject(all);
    const codes = [
      VALIDATOR_MESSAGES,
      DB_VALIDATOR_MESSAGES,
      DB_ERROR_MESSAGES,
      MOOST_DB_MESSAGES,
    ].flatMap((catalogue) => Object.keys(catalogue));
    expect(codes.filter((code, i) => codes.indexOf(code) !== i)).toEqual([]);
  });
});

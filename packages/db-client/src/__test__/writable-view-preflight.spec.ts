import { describe, it, expect, beforeAll } from "vite-plus/test";
import { serializeMetaType } from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { MetaResponse } from "../types";
import { ClientValidationError, createClientValidator, type ClientValidator } from "../validator";

/**
 * Preflight against a table's read model (since 0.1.205): a `@db.view.writable`
 * view's `/meta.type` is the view, so a write body of table fields must pass
 * without the view's read-only fields — join columns and host fields are
 * optional by rule, and a `@db.compute` field is never written (the server
 * drops it), so it is server-managed like a derived column.
 */

let validator: ClientValidator;

beforeAll(async () => {
  const { CsPostRow } = (await import("./fixtures/client-shape.as")) as Record<string, unknown>;
  validator = createClientValidator({
    primaryKeys: ["id"],
    preferredId: ["id"],
    relations: [],
    fields: {},
    actions: [],
    crud: {},
    type: serializeMetaType(CsPostRow as TAtscriptAnnotatedType),
  } as unknown as MetaResponse);
});

const post = { id: 1, title: "t", tags: [], views: 3, authorId: 1 };

describe("preflight of writes through a writable view", () => {
  it("an insert / replace of table fields omits the required @db.compute field", () => {
    expect(() => validator.validate(post, "insert")).not.toThrow();
    expect(() => validator.validate(post, "replace")).not.toThrow();
  });

  it("a full view row read back passes too — the server drops its read-only fields", () => {
    const row = { ...post, authorName: "Ann", score: 6, unread: 2 };
    expect(() => validator.validate(row, "replace")).not.toThrow();
  });

  it("the table's own required fields stay required", () => {
    const { title: _title, ...noTitle } = post;
    let error: unknown;
    try {
      validator.validate(noTitle, "insert");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ClientValidationError);
    expect((error as ClientValidationError).errors.map((e) => e.path)).toEqual(["title"]);
  });
});

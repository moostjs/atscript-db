import { describe, it, expect, beforeAll } from "vite-plus/test";
import { metaSerializeOptions, serializeMetaType } from "@atscript/db/meta";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { MetaResponse } from "../types";
import { createClientValidator, ClientValidationError, type ClientValidator } from "../validator";

// A patch's `@db.rel.to` data patches the related row: the preflight reads
// its paths in the related table's own flat map (a table's flatten stops at
// its navigation properties since 0.1.198), as the server does.

let validator: ClientValidator;

beforeAll(async () => {
  const { NtPost } = await import("./fixtures/nested-to.as");
  const meta: MetaResponse = {
    searchable: false,
    vectorSearchable: false,
    searchIndexes: [],
    primaryKeys: ["id"],
    preferredId: ["id"],
    relations: [],
    fields: {},
    type: serializeMetaType(NtPost as unknown as TAtscriptAnnotatedType, metaSerializeOptions()),
    actions: [],
    crud: {},
  };
  validator = createClientValidator(meta);
});

describe("ClientValidator — nested TO patch data", () => {
  it("lists the nav field, nothing below it", () => {
    expect([...validator.navFields]).toEqual(["author"]);
    expect([...validator.flatMap.keys()].filter((p) => p.startsWith("author."))).toEqual([]);
  });

  it("accepts an array operator on the related row's top-level array", () => {
    expect(() =>
      validator.validate({ id: 1, author: { tags: { $insert: ["b"] } } }, "patch"),
    ).not.toThrow();
  });

  it("accepts partial $update items of the related row's merge-strategy array", () => {
    expect(() =>
      validator.validate({ id: 1, author: { links: { $update: [{ url: "u1" }] } } }, "patch"),
    ).not.toThrow();
  });

  it("refuses a field operator on a @db.json field of the related row", () => {
    let error: unknown;
    try {
      validator.validate({ id: 1, author: { settings: { $inc: 1 } } }, "patch");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ClientValidationError);
    expect((error as ClientValidationError).errors[0]).toMatchObject({
      path: "author.settings",
      code: "FIELD_OP_CONTEXT",
    });
  });
});

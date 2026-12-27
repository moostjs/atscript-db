import { describe, it, expect, beforeAll } from "vite-plus/test";
import { serializeAnnotatedType, type TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { MetaResponse } from "../types";
import { createClientValidator, ClientValidationError } from "../validator";

/**
 * `lenientWrites` (IMPROVE.md #2 stopgap): when the served `/meta` type is a
 * projection of the full server-side type (ARBAC read overlay stripping
 * write-only fields), strict preflight rejects legitimate writes carrying
 * those fields. The opt-in relaxes unknown-property checking on writes while
 * keeping every other rule (required fields, formats) enforced.
 */

let meta: MetaResponse;

beforeAll(async () => {
  const fixtures = await import("./fixtures/test-table.as");
  const UserType = fixtures.User as unknown as TAtscriptAnnotatedType;
  meta = {
    searchable: false,
    vectorSearchable: false,
    searchIndexes: [],
    primaryKeys: ["id"],
    preferredId: ["id"],
    relations: [],
    fields: {},
    type: serializeAnnotatedType(UserType),
    actions: [],
    crud: {},
  };
});

describe("ClientValidator lenientWrites", () => {
  it("strict mode (default) rejects unknown properties in write payloads", () => {
    const validator = createClientValidator(meta);
    expect(() =>
      validator.validate({ name: "Ada", credentials: { user: "x", pass: "y" } }, "patch"),
    ).toThrow(ClientValidationError);
  });

  it("lenientWrites tolerates unknown properties (projection-stripped fields)", () => {
    const validator = createClientValidator(meta, { lenientWrites: true });
    expect(() =>
      validator.validate({ name: "Ada", credentials: { user: "x", pass: "y" } }, "patch"),
    ).not.toThrow();
  });

  it("lenientWrites still enforces the served type's own rules", () => {
    const validator = createClientValidator(meta, { lenientWrites: true });
    // `name` is required on insert — leniency only covers UNKNOWN props.
    expect(() => validator.validate({ status: "active" }, "insert")).toThrow(ClientValidationError);
  });
});

// The row belongs to the caller, often a form that is still open. What the model says about
// unknown fields is the business of the server, which gets them.
describe("@expect.unknownProps in the served model", () => {
  const withRule = (rule: string) => {
    const type = JSON.parse(JSON.stringify(meta.type)) as { metadata: Record<string, unknown> };
    type.metadata["expect.unknownProps"] = rule;
    return { ...meta, type } as unknown as MetaResponse;
  };
  const row = () => Object.freeze({ name: "Ada", note: "from the form" });

  it("'strip' passes, and the row of the caller keeps the field", () => {
    const mine = row();
    createClientValidator(withRule("strip")).validate(mine, "patch");
    expect(mine).toEqual({ name: "Ada", note: "from the form" });
  });

  it("'error' is an error, but not with lenientWrites", () => {
    const strict = withRule("error");
    expect(() => createClientValidator(strict).validate(row(), "patch")).toThrow(
      ClientValidationError,
    );
    createClientValidator(strict, { lenientWrites: true }).validate(row(), "patch");
  });
});

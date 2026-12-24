import { serializeMetaType } from "@atscript/db";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import type { MetaResponse } from "../types";
import { ClientValidationError, createClientValidator } from "../validator";

// A replace keeps the stored value of a field the caller may not write (`/meta`
// marks it `readOnly`), so the preflight accepts it absent — like the server.

let RpDoc: TAtscriptAnnotatedType;

beforeAll(async () => {
  ({ RpDoc } = (await import("./fixtures/read-only-preflight.as")) as never);
});

const LEAVES = ["id", "title", "code", "req.a", "req.deep.b"];

/** The paths a write is refused for, with `readOnly` marked in `/meta`. */
function refused(readOnly: string[], row: object, mode: "insert" | "patch" | "replace") {
  const fields = Object.fromEntries(
    LEAVES.map((path) => [path, readOnly.includes(path) ? { readOnly: true } : {}]),
  );
  const validator = createClientValidator({
    primaryKeys: ["id"],
    preferredId: ["id"],
    relations: [],
    fields,
    actions: [],
    crud: {},
    type: serializeMetaType(RpDoc),
  } as unknown as MetaResponse);
  try {
    validator.validate(row, mode);
    return [];
  } catch (error) {
    expect(error).toBeInstanceOf(ClientValidationError);
    return (error as ClientValidationError).errors.map((e) => e.path);
  }
}

describe("preflight of a replace under read-only fields", () => {
  const row = { id: 1, title: "t" };

  it("a required field may be left out when it is read-only", () => {
    expect(refused([], row, "replace").toSorted()).toEqual(["code", "req"]);
    expect(refused(["code"], row, "replace")).toEqual(["req"]);
    expect(refused(["code", "req.a", "req.deep.b"], row, "replace")).toEqual([]);
  });

  it("an object may be left out when a leaf of it is read-only, at every level", () => {
    expect(refused(["code", "req.a"], row, "replace")).toEqual([]);
    expect(refused(["code", "req.deep.b"], row, "replace")).toEqual([]);
    // Sent, it needs its writable leaves.
    expect(refused(["code", "req.a"], { ...row, req: {} }, "replace")).toEqual(["req.deep"]);
    expect(refused(["code", "req.deep.b"], { ...row, req: { a: "a" } }, "replace")).toEqual([]);
    expect(refused(["code", "req.a"], { ...row, req: { deep: { b: "b" } } }, "replace")).toEqual(
      [],
    );
  });

  it("a value sent for one is still checked", () => {
    expect(refused(["code", "req.a", "req.deep.b"], { ...row, code: 5 }, "replace")).toEqual([
      "code",
    ]);
  });

  it("an insert keeps nothing, a patch needs none of it", () => {
    expect(refused(["code"], row, "patch")).toEqual([]);
    expect(refused(["code"], { ...row, req: { a: "a", deep: { b: "b" } } }, "insert")).toEqual([
      "code",
    ]);
  });
});

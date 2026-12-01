import { describe, it, expectTypeOf } from "vite-plus/test";

import type { FieldMeta, MetaResponse, TCrudOp, TCrudPermissions } from "../index";

describe("MetaResponse — crud shape", () => {
  it("re-exports TCrudOp and TCrudPermissions", () => {
    expectTypeOf<TCrudOp>().toEqualTypeOf<
      "query" | "pages" | "one" | "geo" | "insert" | "update" | "replace" | "remove"
    >();
    expectTypeOf<TCrudPermissions>().toEqualTypeOf<Partial<Record<TCrudOp, string[]>>>();
  });

  it("MetaResponse carries crud and no longer carries readOnly", () => {
    expectTypeOf<MetaResponse>().toHaveProperty("crud").toEqualTypeOf<TCrudPermissions>();
    expectTypeOf<MetaResponse>().not.toHaveProperty("readOnly");
  });

  // Why: the per-field write-model flag (since 0.1.209) reaches clients through the one
  // `FieldMeta` alias — a server flag a client type misses would be silently dropped.
  it("FieldMeta carries the per-field readOnly flag, beside writeOnly", () => {
    expectTypeOf<FieldMeta["readOnly"]>().toEqualTypeOf<true | undefined>();
    expectTypeOf<FieldMeta["writeOnly"]>().toEqualTypeOf<boolean | undefined>();
  });

  it("a fully-shaped /meta payload is assignable to MetaResponse", () => {
    const payload = {
      searchable: false,
      vectorSearchable: false,
      searchIndexes: [],
      primaryKeys: ["id"],
      preferredId: ["id"],
      relations: [],
      fields: {},
      type: { kind: "object" } as never,
      actions: [],
      crud: {
        query: ["filter", "select"],
        one: ["select", "with"],
        insert: [],
      },
    } satisfies MetaResponse;
    expectTypeOf(payload).toMatchTypeOf<MetaResponse>();
  });
});

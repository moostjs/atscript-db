import { describe, expect, it } from "vite-plus/test";

import { MssqlAdapter } from "../mssql-adapter";

/** What the adapter says about the texts of an owner field (`@db.table.ownedBy`). */
describe("which text columns tell every two texts apart", () => {
  const adapter = new MssqlAdapter({} as never);
  const declares = (annotations: Record<string, string>) =>
    adapter.declaresExactText({ metadata: new Map(Object.entries(annotations)) } as never);

  it("by default", () => {
    expect(adapter.comparesTextExactly).toBe(false);
    expect(declares({})).toBeUndefined();
  });

  it("by the portable collation", () => {
    expect(
      ["binary", "nocase", "unicode"].map((c) => declares({ "db.column.collate": c })),
    ).toEqual([true, false, false]);
  });

  it.each([
    ["Latin1_General_BIN", true],
    ["Latin1_General_100_BIN2", true],
    ["Latin1_General_100_CS_AS_SC", false],
    ["Turkish_CI_AS", false],
  ])("with %s: %s", (collation, exact) => {
    expect(declares({ "db.mssql.collate": collation, "db.column.collate": "binary" })).toBe(exact);
  });
});

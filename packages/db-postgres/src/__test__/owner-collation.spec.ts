import { describe, expect, it } from "vite-plus/test";

import { PostgresAdapter } from "../postgres-adapter";

/** What the adapter says about the texts of an owner field (`@db.table.ownedBy`). */
describe("which text columns tell every two texts apart", () => {
  const adapter = new PostgresAdapter({} as never);
  const declares = (annotations: Record<string, string>) =>
    adapter.declaresExactText({ metadata: new Map(Object.entries(annotations)) } as never);

  it("by default", () => {
    expect(adapter.comparesTextExactly).toBe(true);
    expect(declares({})).toBeUndefined();
  });

  it("by the portable collation", () => {
    expect(
      ["binary", "nocase", "unicode"].map((c) => declares({ "db.column.collate": c })),
    ).toEqual([true, false, false]);
  });

  it.each([
    ["C", true],
    ["POSIX", true],
    ["und-u-ks-level2", false],
    ["tr-x-icu", false],
  ])("with %s: %s", (collation, exact) => {
    expect(declares({ "db.pg.collate": collation, "db.column.collate": "binary" })).toBe(exact);
  });

  it("knows that citext ignores case", () => {
    expect(declares({ "db.pg.type": "CITEXT" })).toBe(false);
    expect(declares({ "db.pg.type": "UUID" })).toBeUndefined();
  });
});

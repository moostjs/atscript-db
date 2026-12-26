import { describe, expect, it } from "vite-plus/test";

import { MysqlAdapter } from "../mysql-adapter";

/** What the adapter says about the texts of an owner field (`@db.table.ownedBy`). */
describe("which text columns tell every two texts apart", () => {
  const adapter = new MysqlAdapter({} as never);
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
    ["utf8mb4_bin", true],
    ["latin1_bin", true],
    ["binary", true],
    ["utf8mb4_0900_as_cs", false],
    ["utf8mb4_turkish_ci", false],
  ])("with %s: %s", (collation, exact) => {
    expect(declares({ "db.mysql.collate": collation, "db.column.collate": "binary" })).toBe(exact);
  });
});

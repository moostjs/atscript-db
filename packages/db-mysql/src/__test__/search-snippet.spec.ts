import { describe, it, expect, beforeAll } from "vite-plus/test";
import { AtscriptDbTable, DbError } from "@atscript/db";

import { MysqlAdapter } from "../mysql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// MySQL FULLTEXT has no highlighter: `$snippet` is refused before any statement
// runs — no JavaScript fallback (it would mark words MySQL's parser never matched).

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fulltext-rank.as");
});

describe("MysqlAdapter — $snippet", () => {
  it("refuses $snippet with NOT_SUPPORTED, running nothing", async () => {
    // protects: the coded refusal on an engine without snippets
    const driver = createMockDriver({ allResult: [] } as any);
    const table = new AtscriptDbTable(fx.FtDoc as any, new MysqlAdapter(driver));
    table.getMetadata();
    for (const read of [
      () => table.search("cat", { filter: {}, controls: { $snippet: "body" } } as any),
      () => table.searchWithCount("cat", { filter: {}, controls: { $snippet: "body" } } as any),
    ]) {
      const error = await read().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DbError);
      expect((error as DbError).code).toBe("NOT_SUPPORTED");
      expect((error as DbError).errors[0]!.path).toBe("$snippet");
    }
    expect(driver.calls.filter((c) => c.sql.includes("AGAINST"))).toEqual([]);
  });
});

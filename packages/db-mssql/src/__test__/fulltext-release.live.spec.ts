import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace, TIndexChange } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { TSyncResult } from "@atscript/db/sync";

import { LIVE_FULLTEXT_SQL, liveFullText } from "../fulltext/plan";
import type { MssqlDriver } from "../driver/mssql-driver";
import type { MssqlAdapter } from "../mssql-adapter";
import { readColumnsByName } from "../sync/catalog";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

// The full-text index around structural steps: released (outside the column
// transaction) only where SQL Server refuses the step, under the column's
// live name, and back as it was when the step fails.

const noop = () => undefined;
const quietLogger = { error: noop, log: noop, info: noop, debug: noop, warn: noop };

const DB = "atscript_p5f_release";
const reachable = await mssqlReachable();

let fx: Record<string, any>;

/** The full-text index changes a sync or plan reported. */
const fullText = (r: { entries: ReadonlyArray<{ indexChanges: TIndexChange[] }> }) =>
  r.entries.flatMap((e) =>
    e.indexChanges.filter((c) => c.name === "atscript__fulltext").map((c) => c.action),
  );

/** A sync that went through. */
const ok = (r: TSyncResult) => {
  expect([r.status, r.entries.flatMap((e) => e.errors ?? [])]).toEqual(["synced", []]);
  return r;
};

describe.skipIf(!reachable)("[mssql live] full-text index around structural steps", () => {
  let space: DbSpace;
  let driver: MssqlDriver;
  const table = (type: string) => space.getTable(fx[type]) as any;
  const adapter = (type: string) => table(type).getAdapter() as MssqlAdapter;
  const sync = (type: string, opts: { force?: boolean; safe?: boolean } = {}) =>
    new SchemaSync(space).run([fx[type]], { ...opts, onError: "silent" });
  const plan = (type: string, opts: { safe?: boolean } = {}) =>
    new SchemaSync(space).plan([fx[type]], opts);
  const live = async (name: string) =>
    liveFullText(await driver.all(LIVE_FULLTEXT_SQL, [`"${name}"`]));
  const columns = (name: string) => readColumnsByName(driver, `"${name}"`);
  /** Matching keys, sorted, once the index has taken every change in. */
  const ids = async (type: string, text: string, key = "id") => {
    await adapter(type).waitForSearchIndex();
    return ((await table(type).search(text, { controls: { $select: [key] } })) as any[])
      .map((r) => r[key] as number)
      .toSorted((a, b) => a - b);
  };

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/fulltext-release.as");
    ({ space, driver } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("a column step that fails after the release leaves the index as it was; searches go on", async () => {
    ok(await sync("FtrNarrow"));
    await table("FtrNarrow").insertMany([
      { id: 1, title: "the quick brown fox jumps" },
      { id: 2, title: "red fox" },
    ]);
    expect(await ids("FtrNarrow", "fox")).toEqual([1, 2]);

    // NVARCHAR(MAX) → NVARCHAR(10) refuses the longer title: the column step fails
    const failed = await sync("FtrNarrowShort");
    expect(failed.status).toBe("failed");
    expect(failed.entries[0]!.errors?.join(" ")).toContain("truncated");
    expect((await live("ftr_narrow"))?.definition).toBe("title:1033|SYSTEM");
    expect((await columns("ftr_narrow")).get("title")?.type).toBe("NVARCHAR(MAX)");
    expect(adapter("FtrNarrowShort")["_released"]).toBeUndefined();
    expect(await ids("FtrNarrowShort", "fox")).toEqual([1, 2]);

    // the data fixed, the same adapter syncs again: plan and run agree
    await table("FtrNarrowShort").updateOne({ id: 1, title: "brown fox" });
    const planned = await plan("FtrNarrowShort");
    const result = ok(await sync("FtrNarrowShort"));
    expect(fullText(planned)).toEqual([]);
    expect(fullText(result)).toEqual([]);
    expect((await columns("ftr_narrow")).get("title")?.type).toBe("NVARCHAR(10)");
    expect(await ids("FtrNarrowShort", "fox")).toEqual([1, 2]);
  });

  it("a searched field renamed and retyped in one sync is released under its old name", async () => {
    ok(await sync("FtrDoc"));
    await table("FtrDoc").insertMany([
      { id: 1, title: "red fox", body: "trail" },
      { id: 2, title: "hen", body: "green fox" },
    ]);
    const planned = await plan("FtrDocHeading");
    const result = ok(await sync("FtrDocHeading"));
    // a rename carries the index along: no index change in either
    expect(fullText(planned)).toEqual([]);
    expect(fullText(result)).toEqual([]);
    expect((await live("ftr_docs"))?.definition).toBe("body:1033,heading:1033|SYSTEM");
    expect((await columns("ftr_docs")).get("heading")?.type).toBe("NVARCHAR(200)");
    expect(await ids("FtrDocHeading", "fox")).toEqual([1, 2]);
  });

  it("a searched field renamed alone: plan and run report no index change", async () => {
    const planned = await plan("FtrDocTitle");
    const result = ok(await sync("FtrDocTitle"));
    expect(fullText(planned)).toEqual([]);
    expect(fullText(result)).toEqual([]);
    expect((await live("ftr_docs"))?.definition).toBe("body:1033,title:1033|SYSTEM");
    expect(await ids("FtrDocTitle", "fox")).toEqual([1, 2]);
  });

  it("a default change of a searched field leaves the index alone", async () => {
    ok(await sync("FtrDefault"));
    await table("FtrDefault").insertMany([{ id: 1, title: "red fox" }]);
    expect(await ids("FtrDefault", "fox")).toEqual([1]);
    const planned = await plan("FtrDefaultFinal");
    const exec = vi.spyOn(driver, "exec");
    let statements: string[];
    try {
      ok(await sync("FtrDefaultFinal"));
      statements = exec.mock.calls.map((c) => c[0]);
    } finally {
      exec.mockRestore();
    }
    expect(fullText(planned)).toEqual([]);
    expect(statements.filter((sql) => sql.includes("FULLTEXT INDEX"))).toEqual([]);
    const title = (await columns("ftr_dflt")).get("title");
    expect([title?.type, title?.dfDef]).toEqual(["NVARCHAR(255)", "(N'final')"]);
    // not dropped and filled again: found right after the sync
    const rows = await table("FtrDefaultFinal").search("fox", { controls: { $select: ["id"] } });
    expect(rows).toEqual([{ id: 1 }]);
  });

  it("a plain index restored after a lift narrows a searched field: released before the transaction", async () => {
    ok(await sync("FtrPair"));
    await table("FtrPair").insertMany([{ id: 1, a: "x", title: "red fox" }]);
    expect((await columns("ftr_pair")).get("title")?.type).toBe("NVARCHAR(MAX)");
    const planned = await plan("FtrPairJoined");
    const result = ok(await sync("FtrPairJoined"));
    expect(fullText(planned)).toEqual([]);
    expect(fullText(result)).toEqual([]);
    const cols = await columns("ftr_pair");
    expect([cols.get("a")?.type, cols.get("title")?.type]).toEqual([
      "NVARCHAR(100)",
      "NVARCHAR(255)",
    ]);
    expect((await live("ftr_pair"))?.definition).toBe("title:1033|SYSTEM");
    expect(await ids("FtrPairJoined", "fox")).toEqual([1]);
  });

  it("safe mode keeps a key of two columns: the index waits for the key, with a warning", async () => {
    ok(await sync("FtrKeys"));
    expect(await live("ftr_keys")).toBeUndefined();
    await table("FtrKeys").insertMany([{ tenant: 1, code: 1, title: "red fox" }]);
    const warnings: string[] = [];
    const logger = { ...quietLogger, warn: (m: unknown) => void warnings.push(String(m)) };
    space.get(fx.FtrKeysSingle, logger as any);

    const planned = await plan("FtrKeysSingle", { safe: true });
    const result = ok(await sync("FtrKeysSingle", { safe: true }));
    expect(fullText(planned)).toEqual([]);
    expect(fullText(result)).toEqual([]);
    expect(await live("ftr_keys")).toBeUndefined();
    expect(warnings.filter((w) => w.includes('"ftr_keys": its full-text index waits'))).toEqual([
      '[atscript/db-mssql] table "ftr_keys": its full-text index waits for the primary-key change safe mode skipped — SQL Server keys it by a primary key of one column',
    ]);

    // without safe mode the key is rebuilt, then the index created
    expect(fullText(ok(await sync("FtrKeysSingle", { force: true })))).toEqual(["add"]);
    expect(await ids("FtrKeysSingle", "fox", "code")).toEqual([1]);
  });
});

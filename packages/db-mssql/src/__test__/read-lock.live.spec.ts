import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineReadLockCases, signal } from "../../../db/test-kit/read-lock-cases";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Locking reads against a live SQL Server, once with READ_COMMITTED_SNAPSHOT
// ON (the recommended setting, the Azure SQL default) and once OFF (locking
// READ COMMITTED): the shared read-lock cases, the SERIALIZABLE refusal of
// skipLocked, and concurrent array-operator writes of the same rows (each
// read under an update lock, so none is lost). Each `withTransaction` holds
// its own pooled connection, so two concurrent ones are two sessions.

const reachable = await mssqlReachable();

for (const rcsi of [true, false]) {
  const DB = rcsi ? "atscript_1b_read_lock" : "atscript_1b_read_lock_locking";

  describe.skipIf(!reachable)(`[mssql live] locking reads (RCSI ${rcsi ? "ON" : "OFF"})`, () => {
    let fx: Record<string, any>;
    let space: DbSpace;

    beforeAll(async () => {
      await prepareFixtures();
      fx = await import("./fixtures/read-lock.as");
      ({ space } = await openMssqlSpace(DB, undefined, rcsi));
      const result = await new SchemaSync(space).run(
        [fx.LkItem, fx.LkNote, fx.LkCode, fx.LkTagged],
        { force: true },
      );
      expect(result.status).toBe("synced");
    });

    afterAll(async () => {
      await space?.close();
      await dropMssqlDatabase(DB);
    });

    const items = (): any => space.getTable(fx.LkItem);
    const notes = (): any => space.getTable(fx.LkNote);
    const codes = (): any => space.getTable(fx.LkCode);
    const tagged = (): any => space.getTable(fx.LkTagged);
    const adapter = (): any => items().getAdapter();

    defineReadLockCases({
      items,
      notes,
      codes,
      // READPAST is refused under SERIALIZABLE (see below)
      skipLockedIsolations: ["read committed", "repeatable read"],
    });

    it("skipLocked in a SERIALIZABLE transaction is refused (LOCK_NOT_SUPPORTED); the transaction lives on", async () => {
      const result = await adapter().withTransaction(
        async () => {
          const error = await caught(
            items().findMany({ filter: {}, controls: {} }, { lock: "update", wait: "skipLocked" }),
          );
          const row = await items().findById(2, { lock: "update" });
          return { code: error.code, row };
        },
        { isolation: "serializable" },
      );
      expect(result).toMatchObject({ code: "LOCK_NOT_SUPPORTED", row: { id: 2 } });
    });

    it("a share skipLocked read leaves out a row another transaction holds for update", async () => {
      const locked = signal();
      const release = signal();
      const t1 = adapter().withTransaction(async () => {
        await items().findById(1, { lock: "update" });
        locked.fire();
        await release.wait;
      });
      await locked.wait;
      try {
        const ids = await adapter().withTransaction(async () =>
          (
            (await items().findMany(
              { filter: {}, controls: { $sort: { id: 1 } } },
              { lock: "share", wait: "skipLocked" },
            )) as any[]
          ).map((r) => r.id),
        );
        expect(ids).toEqual([2, 3]);
      } finally {
        release.fire();
        await t1;
      }
    });

    it("parallel operator patches of one row: none is lost", async () => {
      await tagged().deleteMany({});
      await tagged().insertOne({ id: 1, name: "one", tags: [] });
      const tags = Array.from({ length: 12 }, (_, i) => `p${i}`);
      const results = await Promise.all(
        tags.map((tag) => tagged().updateOne({ id: 1, tags: { $insert: [tag] } })),
      );
      for (const r of results) expect(r).toMatchObject({ matchedCount: 1 });
      const row = await tagged().findById(1);
      expect((row.tags as string[]).toSorted()).toEqual(tags.toSorted());
    });

    it("parallel updateMany calls over the same rows: none is lost", async () => {
      await tagged().deleteMany({});
      const before = [["t1", "old"], ["old"], []];
      await tagged().insertMany(before.map((tags, i) => ({ id: i + 1, name: "batch", tags })));
      const tags = Array.from({ length: 6 }, (_, i) => `m${i}`);
      const results = await Promise.all(
        tags.map((tag) => tagged().updateMany({ name: "batch" }, { tags: { $insert: [tag] } })),
      );
      for (const r of results) expect(r).toMatchObject({ matchedCount: 3 });
      const rows = (await tagged().findMany({
        filter: {},
        controls: { $sort: { id: 1 } },
      })) as any[];
      expect(rows.map((r) => (r.tags as string[]).toSorted())).toEqual(
        before.map((b) => [...b, ...tags].toSorted()),
      );
    });
  });
}

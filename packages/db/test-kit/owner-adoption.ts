import { readFileSync } from "node:fs";

import { rewriteRowsStep, syncSchema } from "@atscript/db/sync";
import type { DbSpace } from "@atscript/db";
import { describe, expect, it } from "vite-plus/test";

/**
 * "Add an owner to a table that has rows" (docs/api/row-owner.md#adopt): the
 * code block of that page itself is run, over the models of
 * `fixtures/owned-later.as` in an empty database.
 */

type Row = Record<string, any>;

const PAGE = new URL("../../../docs/api/row-owner.md", import.meta.url);

/** The first TypeScript block after the heading `{#adopt}`, without its imports. */
function documentedSync(): string {
  const section = readFileSync(PAGE, "utf8").split("{#adopt}")[1]!;
  return /```ts\n([\s\S]*?)```/.exec(section)![1]!.replaceAll(/^import .*\n/gm, "");
}

const AsyncFunction = (async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<void>;

export function ownerAdoption(open: () => DbSpace, fixtures: () => Record<string, any>): void {
  describe("an owner for a table that has rows", () => {
    it("is given by the documented step, before the constraints", async () => {
      const { Tenant, Invoice, InvoiceBefore } = fixtures();
      const synced = await syncSchema(open(), [InvoiceBefore]);
      expect(synced.status).toBe("synced");
      await open()
        .getTable(InvoiceBefore)
        .insertMany([
          { id: "i1", number: 1, state: "open" },
          { id: "i2", number: 2, state: "open" },
        ] as never);

      const args = { syncSchema, rewriteRowsStep, db: open(), Tenant, Invoice };
      const run = () => new AsyncFunction(...Object.keys(args), documentedSync());
      await run()(...Object.values(args));

      const invoices = open().getTable(Invoice) as any;
      const rows = await invoices.of("acme").findMany({
        filter: {},
        controls: { $sort: { id: 1 } },
      });
      expect(rows.map((row: Row) => [row.id, row.tenantId])).toEqual([
        ["i1", "acme"],
        ["i2", "acme"],
      ]);
      expect(await invoices.ofAll().count({ filter: {} })).toBe(2);
      // a second start changes nothing
      await run()(...Object.values({ ...args, db: open() }));
      expect(await invoices.of("acme").count({ filter: {} })).toBe(2);
    });

    it("must be an owner, and is never changed by a write of the app", async () => {
      const { Tenant, Invoice } = fixtures();
      const step = (id: string, value: string) =>
        syncSchema(open(), [Tenant, Invoice], {
          dataSteps: [rewriteRowsStep(Invoice, { id, field: "tenantId", map: () => value })],
        });
      await expect(step("blank", "acme ")).rejects.toMatchObject({ code: "OWNER_MISMATCH" });
      await open().getTable(Tenant).insertOne({ id: "other", name: "Other" });
      const every = open().getTable(Invoice).ofAll() as any;
      expect(await every.updateOne({ id: "i1", tenantId: "other" })).toMatchObject({
        matchedCount: 0,
      });
      await expect(every.updateMany({}, { tenantId: "other" })).rejects.toMatchObject({
        code: "OWNER_MISMATCH",
      });
      expect((await every.findById("i1")).tenantId).toBe("acme");
    });

    it("is refused while another model of the table has none", async () => {
      const { Tenant, Invoice, InvoiceBefore } = fixtures();
      const result = await syncSchema(open(), [Tenant, Invoice, InvoiceBefore], { force: true });
      expect(result.status).toBe("refused");
      expect(result.entries.flatMap((entry) => entry.errors ?? []).join()).toContain(
        'Two models of "invoices" differ in @db.table.ownedBy',
      );
    });
  });
}

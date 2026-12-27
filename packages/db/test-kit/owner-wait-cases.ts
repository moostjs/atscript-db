import type { DbSpace } from "@atscript/db";
import { describe, expect, it } from "vite-plus/test";

import { allRows, seedOwners } from "./owner-cases";
import type { TOwnerWorld } from "./owner-cases";

/**
 * A write for the owner `a` waits for the lock of a row that another transaction moves to `b`.
 * When the lock is free, the row is no longer a row of `a`: the write must leave it alone. A
 * condition in a subquery that found the row before the wait does not see to that.
 *
 * `other`: a space of its own over the same database, so that it has transactions of its own.
 * For a database whose writes wait for each other.
 */
export function ownerWaitCases(getWorld: () => TOwnerWorld & { other: DbSpace }): void {
  const ordinary = { customer: { $some: { name: "Ann" } } };
  // reads the invoices again: the table that the write changes
  const ownTable = { customer: { $some: { invoices: { $some: { state: "open" } } } } };
  const patch = { state: "taken" };
  const writes: Record<string, (invoices: any) => Promise<unknown>> = {
    "updateOne by id": (t) => t.updateOne({ id: "ia1", ...patch }),
    "deleteOne by id": (t) => t.deleteOne("ia1"),
    "updateOne by another field": (t) => t.getAdapter().updateOne({ amount: 10 }, patch),
    "deleteOne by another field": (t) => t.getAdapter().deleteOne({ amount: 10 }),
    updateMany: (t) => t.updateMany({ amount: 10 }, patch),
    deleteMany: (t) => t.deleteMany({ amount: 10 }),
    "updateMany by a related row": (t) => t.updateMany({ id: "ia1", ...ordinary }, patch),
    "updateMany by the same table": (t) => t.updateMany({ id: "ia1", ...ownTable }, patch),
    "deleteMany by the same table": (t) => t.deleteMany({ id: "ia1", ...ownTable }),
  };

  describe("a row that gets another owner while the write waits for it", () => {
    describe.each([undefined, "read committed"] as const)("isolation: %s", (isolation) => {
      it.each(Object.keys(writes))("%s", async (name) => {
        const world = getWorld();
        await seedOwners(world);
        // (nothing may point at the row: else a delete is refused for that)
        for (const table of ["OwLine", "OwInvoiceTag", "OwNote"]) {
          await allRows(world, table).deleteMany({});
        }
        const { space, other, fx } = world;
        const invoices = space.get(fx.OwInvoice) as any;
        const moved = { tenantId: "b", number: 99 };
        // Two transactions that know nothing of each other: neither starts inside of the other one
        let rowIsMoved = (): void => {};
        const whenMoved = new Promise<void>((resolve) => (rowIsMoved = resolve));
        const write = whenMoved.then(() =>
          space
            .getAdapter(fx.OwInvoice)
            .withTransaction(() => writes[name](invoices.of("a")), isolation && { isolation }),
        );
        const failed = write.then(
          () => undefined,
          (error: Error) => error,
        );
        const adapter = (other.get(fx.OwInvoice) as any).ofAll().getAdapter();
        await adapter.withTransaction(async () => {
          // (by the adapter: a table lets nobody change the owner of a row)
          const { matchedCount } = await adapter.updateOne({ id: "ia1" }, moved);
          expect(matchedCount).toBe(1);
          rowIsMoved();
          await new Promise((resolve) => setTimeout(resolve, 400));
        });
        expect(await failed).toBeUndefined();
        const row = await allRows(world, "OwInvoice").findById("ia1");
        expect(row).toMatchObject({ ...moved, state: "open" });
      });
    });
  });
}

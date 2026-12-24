import { expect, it } from "vite-plus/test";

import type { DbSpace } from "@atscript/db";
import { NoopLogger } from "@atscript/db";
import { SchemaSync, type TSyncOptions } from "@atscript/db/sync";

/**
 * A field leaves the model in safe mode: its column is reported as skipped
 * and stays, with its values, until a run without `safe` drops it. Every other
 * change of the same sync is made once, a later safe start has nothing to do,
 * and going back to the model of before syncs again. Every case starts on an
 * empty database.
 */
export interface TSafePendingBackend {
  /** The models of the adapter's fixture `safe-pending.as`. */
  fx: () => Record<string, any>;
  /** A space of a new process over the case's database. */
  space: () => DbSpace;
  /** The columns (document keys) stored in a table. */
  columns: (table: string) => Promise<string[]>;
  /** Whether a foreign-key change rebuilds the table (SQLite). */
  fkRebuilds: boolean;
}

export function defineSafePendingCases(b: TSafePendingBackend): void {
  const own = (entries: any[]) => entries.find((e) => /^sp_(items|goods)$/.test(e.name));
  /** Plan and run of one start; the entries of both must name the same work. */
  async function start(model: string, opts: TSyncOptions = {}) {
    const types = [b.fx().SpRef, b.fx()[model]];
    const plan = await new SchemaSync(b.space(), NoopLogger).plan(types, opts);
    const run = await new SchemaSync(b.space(), NoopLogger).run(types, opts);
    const [planned, entry] = [own(plan.entries), own(run.entries)];
    if (entry) {
      expect(entry.errors).toEqual([]);
      expect(entry.skipped).toEqual(planned.skipped);
    }
    return { plan, status: run.status, planned, entry };
  }
  const table = (model: string) => b.space().getTable(b.fx()[model]) as any;
  async function seeded() {
    await start("SpItem");
    await table("SpRef").insertOne({ id: 1 });
    await table("SpItem").insertOne({ id: 1, code: "a", qty: 5, legacy: "kept", refId: 1 });
  }
  const has = async (name = "sp_items") => (await b.columns(name)).includes("legacy");
  /** The next run without `safe` drops the column, needs no `force`, and is the last with work. */
  async function dropped(model: string, name = "sp_items") {
    const { planned, entry } = await start(model);
    expect(planned.columnsToDrop).toEqual(["legacy"]);
    expect(planned.destructive).toBe(true);
    expect(entry.columnsDropped).toEqual(["legacy"]);
    expect(await has(name)).toBe(false);
    expect((await start(model)).status).toBe("up-to-date");
    expect((await start(model, { safe: true })).status).toBe("up-to-date");
  }

  it("later safe starts are up to date, one without safe drops the column", async () => {
    await seeded();
    const { status, entry } = await start("SpLess", { safe: true });
    expect([status, entry.skipped]).toEqual(["synced", ["drop-columns"]]);
    const again = await start("SpLess", { safe: true });
    expect([again.plan.status, again.status]).toEqual(["up-to-date", "up-to-date"]);
    expect(await has()).toBe(true);
    await dropped("SpLess");
  });

  it("going back to the model of before makes its index again", async () => {
    await seeded();
    await start("SpNoCode", { safe: true });
    for (const safe of [true, false]) {
      expect((await start("SpItem", { safe })).status).toBe(safe ? "synced" : "up-to-date");
      const copy = { id: 2, code: "a", qty: 1, legacy: "x" };
      await expect(table("SpItem").insertOne(copy)).rejects.toMatchObject({ code: "CONFLICT" });
    }
  });

  it("a foreign key changes once, or waits when that rebuilds the table", async () => {
    await seeded();
    const { entry } = await start("SpLessFk", { safe: true });
    expect(entry.skipped).toEqual(
      b.fkRebuilds ? ["foreign-keys", "drop-columns"] : ["drop-columns"],
    );
    expect(entry.fkChanged).toHaveLength(1);
    const again = await start("SpLessFk", { safe: true, force: true });
    expect(again.entry.fkChanged).toHaveLength(b.fkRebuilds ? 1 : 0);
    expect(await has()).toBe(true);
    await dropped("SpLessFk");
    const space = b.space();
    const items = space.getTable(b.fx().SpLessFk) as any;
    await (space.getTable(b.fx().SpRef) as any).deleteOne(1);
    expect(await items.count({ filter: {}, controls: {} })).toBe(0);
  });

  it("a type change that rebuilds the table waits", async () => {
    await seeded();
    for (let i = 0; i < 2; i++) {
      const { entry } = await start("SpLessRetyped", { safe: true, force: true });
      expect([entry.skipped, entry.recreated]).toEqual([["recreate", "drop-columns"], false]);
      expect(entry.print("result").join("\n")).toContain("! type qty");
    }
    expect(await table("SpItem").findOne({ filter: { id: 1 } })).toMatchObject({
      qty: 5,
      legacy: "kept",
    });
    await dropped("SpLessRetyped");
  });

  it.each([
    ["SpLessMoved", ["drop-columns"]],
    ["SpLessMovedRetyped", ["recreate", "drop-columns"]],
  ])("a renamed table keeps what is pending (%s)", async (model, skipped) => {
    await seeded();
    const { entry } = await start(model, { safe: true });
    expect([entry.renamedFrom, entry.skipped]).toEqual(["sp_items", skipped]);
    expect(await has("sp_goods")).toBe(true);
    const { planned } = await start(model, { safe: true, force: true });
    expect(planned.skipped).toEqual(skipped);
    await dropped(model, "sp_goods");
  });
}

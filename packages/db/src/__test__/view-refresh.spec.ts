import { describe, it, expect, beforeAll } from "vite-plus/test";

import { DbSpace } from "../index";
import { MockAdapter, prepareFixtures } from "./test-utils";

// `AtscriptDbView.refresh()` re-runs a materialized view through the adapter's
// `refreshView` — and is a no-op where the view is live (since 0.1.205).

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-refresh.as");
});

/** An adapter with native materialized views: records each refresh. */
class RefreshingAdapter extends MockAdapter {
  async refreshView(): Promise<void> {
    this.record("refreshView", this._table.tableName);
  }
}

describe("AtscriptDbView.refresh()", () => {
  it("refreshes a materialized view through the adapter", async () => {
    const space = new DbSpace(() => new RefreshingAdapter());
    const view = space.getView(fx.VrOrderSnapshot);
    await view.refresh();
    expect((view.dbAdapter as RefreshingAdapter).calls).toEqual([
      { method: "refreshView", args: ["vr_order_snapshot"] },
    ]);
  });

  it("is a no-op on a plain view", async () => {
    const space = new DbSpace(() => new RefreshingAdapter());
    const view = space.getView(fx.VrOrderLive);
    await view.refresh();
    expect((view.dbAdapter as RefreshingAdapter).calls).toEqual([]);
  });

  it("is a no-op on an adapter without native materialized views (always live)", async () => {
    const space = new DbSpace(() => new MockAdapter());
    const view = space.getView(fx.VrOrderSnapshot);
    await expect(view.refresh()).resolves.toBeUndefined();
    expect((view.dbAdapter as MockAdapter).calls).toEqual([]);
  });
});

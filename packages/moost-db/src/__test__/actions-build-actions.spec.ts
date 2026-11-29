/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TDbActionInfo, TMetaResponse } from "@atscript/db";
import { createAdapter } from "@atscript/db-memory";
import { Post } from "@moostjs/event-http";
import { Inherit, getMoostInfact } from "moost";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { DbAction } from "../actions/db-action.decorator";
import { DbActionID } from "../actions/db-action-id.decorator";
import { DbActionIDs } from "../actions/db-action-ids.decorator";
import { bootHttp, prepareFixtures } from "./test-utils";

/**
 * `buildActions()` is THE list of discoverable actions (since 0.1.200):
 * `/meta.actions`, `$actions`, `GET /meta/actions/:id` and `/meta/actions?…`
 * list only actions whose name it returns, then narrow them per request
 * (`applyMetaOverlay` / `allowedActions`). Running the action is unchanged.
 */

let ScopeHookItem: any;

const ITEMS = [
  { id: 1, owner: "u1", status: "open", secret: "s1" },
  { id: 2, owner: "u2", status: "locked", secret: "s2" },
];

let SEQ = 0;

interface TBootOpts {
  /** An `allowedActions` override that allows every name it is given. */
  allowAll?: boolean;
  /** An `applyMetaOverlay` override that keeps the envelope as it is. */
  overlay?: boolean;
  /** The action `buildActions()` hides (default `"hidden"`), also the `metaCacheKey()`. */
  hide?: { name: string };
}

async function boot(opts: TBootOpts = {}) {
  getMoostInfact()._cleanup();
  const table = createAdapter().getTable(ScopeHookItem);
  await table.insertMany(structuredClone(ITEMS) as never);
  const prefix = `built${++SEQ}`;
  const asked: Array<readonly string[]> = [];

  @Inherit()
  class Base extends AsDbController {
    protected override buildActions(): TDbActionInfo[] {
      const hidden = opts.hide?.name ?? "hidden";
      return super.buildActions().filter((a) => a.name !== hidden);
    }

    protected override metaCacheKey(): unknown {
      return opts.hide ? opts.hide.name : super.metaCacheKey();
    }

    @Post("actions/shown")
    @DbAction("shown", { label: "Shown" })
    shown(@DbActionID() id: unknown) {
      return { id };
    }

    @Post("actions/hidden")
    @DbAction("hidden", { label: "Hidden" })
    hidden(@DbActionID() id: unknown) {
      return { ran: id };
    }

    @Post("actions/bulk")
    @DbAction("bulk", { label: "Bulk" })
    bulk(@DbActionIDs() ids: unknown) {
      return { ids };
    }
  }

  let Bound: Function;
  if (opts.allowAll) {
    @TableController(table, prefix)
    class Allowing extends Base {
      protected override allowedActions(names: readonly string[]) {
        asked.push(names);
        return names;
      }
    }
    Bound = Allowing;
  } else if (opts.overlay) {
    @TableController(table, prefix)
    class Overlaid extends Base {
      protected override applyMetaOverlay(meta: TMetaResponse): TMetaResponse {
        return meta;
      }
    }
    Bound = Overlaid;
  } else {
    @TableController(table, prefix)
    class Plain extends Base {}
    Bound = Plain;
  }

  const http = await bootHttp(Bound);
  const get = async (path: string) => {
    const res = await http("GET", `/${prefix}/${path}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const post = (path: string, body: unknown) => http("POST", `/${prefix}/${path}`, body);
  return { get, post, asked };
}

beforeAll(async () => {
  await prepareFixtures();
  ({ ScopeHookItem } = await import("./fixtures/action-row-scope-hook.as"));
});

describe("an action buildActions() hides is in no action list", () => {
  it.each([
    ["no hook overridden", {}],
    ["an allowedActions override allowing every name", { allowAll: true }],
    ["an applyMetaOverlay override", { overlay: true }],
  ] as const)("%s", async (_label, opts) => {
    const { get } = await boot(opts);
    const listed = ["shown", "bulk"];
    expect((await get("meta")).actions.map((a: TDbActionInfo) => a.name)).toEqual(listed);
    const rows = await get("query?$actions=true");
    expect(rows.map((r: { $actions: string[] }) => r.$actions)).toEqual([listed, listed]);
    expect((await get("one/1?$actions=true")).$actions).toEqual(listed);
    expect(await get("meta/actions/1")).toEqual({ actions: listed });
    expect(await get("meta/actions?id=2")).toEqual({ actions: listed });
  });

  it("allowedActions is asked about the listed names only", async () => {
    const { get, asked } = await boot({ allowAll: true });
    await get("query?$actions=true");
    await get("meta/actions/1");
    expect(asked.length).toBeGreaterThan(0);
    for (const names of asked) expect(names).toEqual(["shown", "bulk"]);
  });

  it("every list follows the /meta build: a new metaCacheKey rebuilds them together", async () => {
    const hide = { name: "hidden" };
    const { get } = await boot({ hide });
    const lists = async () => ({
      meta: (await get("meta")).actions.map((a: TDbActionInfo) => a.name),
      rows: (await get("query?$actions=true"))[0].$actions,
      available: (await get("meta/actions/1")).actions,
    });
    const before = ["shown", "bulk"];
    expect(await lists()).toEqual({ meta: before, rows: before, available: before });
    hide.name = "bulk";
    const after = ["shown", "hidden"];
    expect(await lists()).toEqual({ meta: after, rows: after, available: after });
  });

  it("running it is unchanged: listing only", async () => {
    const { post } = await boot();
    const res = await post("actions/hidden", { ids: { id: 1 } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ ran: { id: 1 } });
  });
});

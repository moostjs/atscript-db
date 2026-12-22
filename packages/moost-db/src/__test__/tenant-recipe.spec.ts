/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import type { FilterExpr } from "@atscript/db";
import { createAdapter } from "@atscript/db-memory";
import { getMoostInfact, Inherit } from "moost";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  AsDbController,
  notFoundError,
  TableController,
  type TDbWriteGuardContext,
} from "../index";
import { bootHttp, prepareFixtures } from "./test-utils";

/**
 * The multi-tenant recipe of docs/http/customization.md, "Which hook scopes
 * which request": `transformFilter` + a stamping `onWrite` alone let a PATCH
 * move a foreign row into the caller's tenant — `guardWrite` closes it.
 */

let Item: any;
const tenant = "u1";

@Inherit()
class Tenant extends AsDbController {
  protected override transformFilter(filter: FilterExpr): FilterExpr {
    return { $and: [filter, { owner: tenant }] } as FilterExpr;
  }

  protected override onWrite(_action: string, data: unknown) {
    const stamp = (row: object) => ({ ...row, owner: tenant });
    return Array.isArray(data) ? data.map(stamp) : stamp(data as object);
  }

  protected override async guardWrite(ctx: TDbWriteGuardContext<any>) {
    if (ctx.action === "insert" || ctx.action === "insertMany") return;
    const stored = await ctx.currentAll();
    if (stored.some((row) => row?.owner !== tenant)) throw notFoundError();
  }
}

let send: (method: string, body?: unknown, path?: string) => Promise<{ status: number; body: any }>;
let stored: () => Promise<unknown>;
const OWN = { id: 1, owner: "u1", status: "open", secret: "a" };
const FOREIGN = { id: 2, owner: "u2", status: "open", secret: "b" };

beforeAll(async () => {
  await prepareFixtures();
  ({ ScopeHookItem: Item } = await import("./fixtures/action-row-scope-hook.as"));
});

let seq = 0;
beforeEach(async () => {
  getMoostInfact()._cleanup();
  const table = createAdapter().getTable(Item);
  await table.insertMany([OWN, FOREIGN] as never);
  const prefix = `tenant${++seq}`;
  @TableController(table, prefix)
  class Bound extends Tenant {}
  const http = await bootHttp(Bound);
  send = (method, body, path = "") =>
    http(method, path ? `/${prefix}/${path}` : `/${prefix}`, body);
  stored = () => table.findMany({ filter: {}, controls: { $sort: { id: 1 } } } as never);
});

describe("the documented tenant recipe", () => {
  it("a PATCH or PUT of a foreign row answers like a missing one and changes nothing", async () => {
    const missing = await send("PATCH", { id: 99, status: "x" });
    expect(missing.status).toBe(404);
    for (const res of [
      await send("PATCH", { id: 2, status: "x" }),
      await send("PUT", { ...FOREIGN, status: "x" }),
      // one foreign row refuses the whole array
      await send("PATCH", [
        { id: 1, status: "x" },
        { id: 2, status: "x" },
      ]),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
    expect((await send("DELETE", undefined, "2")).status).toBe(404);
    expect(await stored()).toEqual([OWN, FOREIGN]);
  });

  it("own rows are written, one or many, and stay in the tenant", async () => {
    expect((await send("PATCH", { id: 1, status: "x", owner: "u2" })).status).toBe(200);
    expect((await send("POST", [{ id: 3, owner: "u2", status: "n", secret: "c" }])).status).toBe(
      201,
    );
    expect(await stored()).toEqual([
      { ...OWN, status: "x" },
      FOREIGN,
      { id: 3, owner: "u1", status: "n", secret: "c" },
    ]);
  });
});

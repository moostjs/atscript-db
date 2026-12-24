import { createAdapter } from "@atscript/db-memory";
import { Post } from "@moostjs/event-http";
import { Inherit, getMoostInfact } from "moost";
import { beforeAll, expect, it } from "vite-plus/test";

import { DbActionID } from "../actions/db-action-id.decorator";
import { DbActionIDs } from "../actions/db-action-ids.decorator";
import { DbAction } from "../actions/db-action.decorator";
import { perRow } from "../actions/per-row";
import { DbActionTarget } from "../actions/target";
import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

// WHY: a rule's row type names a nested required field by its path (`r["address.city"]`). Read as
// `undefined`, it refuses no row: the action runs on every one it should not.

let WoAuthor: any;
beforeAll(async () => {
  await prepareFixtures();
  ({ WoAuthor } = await import("./fixtures/with-operands.as"));
});

async function boot() {
  getMoostInfact()._cleanup();
  const authors = createAdapter().getTable(WoAuthor);
  await authors.insertMany([
    { id: 1, name: "a", address: { city: "X" } },
    { id: 2, name: "b", address: { city: "Y" } },
    { id: 3, name: "c" },
  ] as never);
  const ran: unknown[] = [];
  const rule = {
    label: "x",
    requiredFields: ["address.city"],
    disabled: perRow((r: any) => r["address.city"] === "X" && r.address.city === "X"),
  };

  @TableController(authors, "nested-rule")
  @Inherit()
  class Ctrl extends AsDbController {
    @Post("actions/one")
    @DbAction("one", rule)
    one(@DbActionID() id: unknown) {
      ran.push(id);
      return { ok: true };
    }

    @Post("actions/many")
    @DbAction("many", rule)
    many(@DbActionIDs() ids: unknown[]) {
      ran.push(...ids);
      return { ok: true };
    }

    @Post("actions/each")
    @DbAction("each", { ...rule, onDisabledRows: "skip" })
    async each(@DbActionTarget() target: any) {
      for await (const batch of target.batches()) ran.push(...batch.ids);
      return { ok: true };
    }
  }
  return { send: await bootHttp(Ctrl), ran };
}

it("a rule on a nested field refuses the row in every form of an action", async () => {
  const { send, ran } = await boot();
  const run = (name: string, ids: unknown) =>
    send("POST", `/nested-rule/actions/${name}`, { ids }).then((r) => r.status);
  expect(await run("one", { id: 1 })).toBe(409);
  expect(await run("many", [{ id: 1 }, { id: 2 }])).toBe(409);
  expect(ran).toEqual([]);
  expect(await run("one", { id: 2 })).toBe(201);
  expect(await run("each", [{ id: 1 }, { id: 2 }, { id: 3 }])).toBe(201);
  expect(ran).toEqual([{ id: 2 }, { id: 2 }, { id: 3 }]);
});

it("the row list offers the action only where the rule lets it run", async () => {
  const { send } = await boot();
  const { body } = await send("GET", "/nested-rule/query?$actions&$sort=id");
  expect(body.map((r: any) => r.$actions.length)).toEqual([0, 3, 3]);
  expect(body[0]).toMatchObject({ id: 1, address: { city: "X" } });
  expect(Object.keys(body[0]).some((k) => k.includes("."))).toBe(false);
});

it("/meta publishes the rule as it can be evaluated", async () => {
  const { send } = await boot();
  const { body } = await send("GET", "/nested-rule/meta");
  const { disabled } = body.actions.find((a: any) => a.name === "one");
  // oxlint-disable-next-line typescript/no-implied-eval, no-new-func -- what the docs say a client may do with it
  const rule = new Function(`return ${disabled}`)() as (rows: unknown[]) => unknown[];
  const row = (city: string) => ({ "address.city": city, address: { city } });
  expect(rule([row("X"), row("Y")])).toEqual([true, false]);
});

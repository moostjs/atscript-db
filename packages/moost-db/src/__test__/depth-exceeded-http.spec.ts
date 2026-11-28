/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll } from "vite-plus/test";
import { createAdapter } from "@atscript/db-memory";
import { getMoostInfact } from "moost";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// Nested writes refused with `DEPTH_EXCEEDED` answer 400 (since 0.1.199):
// past the call's `maxDepth` (a plain `Error` → 500 before), and an inline
// `@db.rel.via` row on a table without `@db.depth.limit`.

let fx: Record<string, any>;
let send: THttpSend;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/depth-http.as");
  getMoostInfact()._cleanup();
  const adapter = createAdapter();
  for (const type of [fx.DhNode, fx.DhTag, fx.DhTask, fx.DhTaskTag]) adapter.getTable(type);

  @TableController(adapter.getTable(fx.DhNode), "dh-nodes")
  class Nodes extends AsDbController {}

  @TableController(adapter.getTable(fx.DhTag), "dh-tags")
  class Tags extends AsDbController {}

  @TableController(adapter.getTable(fx.DhTask), "dh-tasks")
  class Tasks extends AsDbController {}

  send = await bootHttp(Nodes, Tags, Tasks);
});

/** A chain of `levels` nested children under a root node. */
function chain(levels: number): Record<string, unknown> {
  let node: Record<string, unknown> = { label: `n${levels}` };
  for (let i = levels - 1; i >= 0; i--) node = { label: `n${i}`, children: [node] };
  return node;
}

describe("DEPTH_EXCEEDED over HTTP", () => {
  it("nested data past the call's maxDepth → 400, nothing written", async () => {
    expect((await send("POST", "/dh-nodes", chain(3))).status).toBe(201);
    const res = await send("POST", "/dh-nodes", chain(4));
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.code).toBe("DEPTH_EXCEEDED");
    expect(res.body.message).toContain("exceeds maxDepth (3)");
    expect((await send("GET", "/dh-nodes/query?$count=true")).body).toBe(4);
  });

  it("an inline-created M:N row on a table without @db.depth.limit → 400; a link by key passes", async () => {
    const tag = await send("POST", "/dh-tags", { label: "t" });
    expect(tag.status).toBe(201);
    const refused = await send("POST", "/dh-tasks", { title: "a", tags: [{ label: "new" }] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(refused.body).toMatchObject({ code: "DEPTH_EXCEEDED", errors: [{ path: "tags" }] });
    const linked = await send("POST", "/dh-tasks", {
      title: "b",
      tags: [{ id: tag.body.insertedId }],
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
  });
});

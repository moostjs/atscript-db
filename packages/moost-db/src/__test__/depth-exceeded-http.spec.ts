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
let tasks: any;
let notes: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/depth-http.as");
  getMoostInfact()._cleanup();
  const adapter = createAdapter();
  for (const type of [fx.DhNode, fx.DhTag, fx.DhTask, fx.DhTaskTag]) adapter.getTable(type);
  tasks = adapter.getTable(fx.DhTask);
  notes = adapter.getTable(fx.DhNote);

  @TableController(adapter.getTable(fx.DhNode), "dh-nodes")
  class Nodes extends AsDbController {}

  @TableController(adapter.getTable(fx.DhTag), "dh-tags")
  class Tags extends AsDbController {}

  @TableController(adapter.getTable(fx.DhTask), "dh-tasks")
  class Tasks extends AsDbController {}

  @TableController(notes, "dh-notes")
  class Notes extends AsDbController {}

  @TableController(adapter.getTable(fx.DhOpenNote), "dh-open-notes")
  class OpenNotes extends AsDbController {}

  send = await bootHttp(Nodes, Tags, Tasks, Notes, OpenNotes);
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

  // WHY: the related table's controller — its guards, scopes and field rules — never runs for
  // the row a `@db.rel.to` object writes: `PATCH comment { author: { roles: ["admin"] } }`.
  it("a @db.rel.to object on a table without @db.depth.limit → 400 on every write, the row unchanged", async () => {
    const taskId = (await tasks.insertOne({ title: "stored" })).insertedId;
    const id = (await send("POST", "/dh-notes", { text: "n", taskId })).body.insertedId;
    const count = await tasks.count();
    for (const [method, body] of [
      ["PATCH", { id, task: { title: "hacked" } }],
      ["PATCH", [{ id, task: { title: "hacked" } }]],
      ["PUT", { id, text: "n", taskId, task: { id: taskId, title: "hacked" } }],
      ["POST", { text: "m", task: { title: "created" } }],
      ["POST", [{ text: "m", task: { title: "created" } }]],
    ] as const) {
      const res = await send(method, "/dh-notes", body);
      expect(res.status, `${method} ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.body.code).toBe("DEPTH_EXCEEDED");
    }
    expect(await tasks.count()).toBe(count);
    expect(await tasks.findById(taskId)).toMatchObject({ title: "stored" });
    // The foreign key itself links as before
    expect((await send("PATCH", "/dh-notes", { id, taskId: null })).status).toBe(200);
  });

  it("with @db.depth.limit 1 the object is written; what lies below it counts on", async () => {
    const taskId = (await tasks.insertOne({ title: "stored" })).insertedId;
    const id = (await send("POST", "/dh-open-notes", { text: "n", taskId })).body.insertedId;
    expect((await send("PATCH", "/dh-open-notes", { id, task: { title: "new" } })).status).toBe(
      200,
    );
    expect(await tasks.findById(taskId)).toMatchObject({ title: "new" });
    const below = await send("POST", "/dh-open-notes", {
      text: "m",
      task: { title: "t", tags: [{ label: "x" }] },
    });
    expect(below.status, JSON.stringify(below.body)).toBe(400);
    expect(below.body).toMatchObject({ code: "DEPTH_EXCEEDED", errors: [{ path: "task.tags" }] });
  });

  it("a server-side table call writes a @db.rel.to object without the annotation", async () => {
    const { insertedId } = await notes.insertOne({ text: "s", task: { title: "by server" } });
    await notes.updateOne({ id: insertedId, task: { title: "changed" } });
    const { taskId } = await notes.findById(insertedId);
    expect(await tasks.findById(taskId)).toMatchObject({ title: "changed" });
    await expect(
      notes.updateOne({ id: insertedId, task: { title: "x" } }, { countToLevels: true }),
    ).rejects.toMatchObject({ code: "DEPTH_EXCEEDED" });
  });
});

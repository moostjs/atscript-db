import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { createAdapter as createMemory } from "@atscript/db-memory";
import type { DbSpace } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";

import { AsDbController } from "../as-db.controller";
import { createMockApp, prepareFixtures } from "./test-utils";

// `@normalize.*` over HTTP (since 0.1.170): POST / PUT / PATCH store the
// normalized values (the table normalizes every write), a CAS miss on a row
// addressed by a normalized unique key is told apart from a missing row, and
// `/meta.type` serves the annotations so db-client and forms normalize alike.
// Equality filters and ids in the URL normalize their operand (the table does).

let NwhAccount: any;
const spaces: DbSpace[] = [];

beforeAll(async () => {
  await prepareFixtures();
  ({ NwhAccount } = await import("./fixtures/normalize-writes.as"));
});

afterAll(async () => {
  for (const space of spaces) await space.close();
});

async function bind() {
  const space = createMemory();
  spaces.push(space);
  const table = space.getTable(NwhAccount);
  await table.ensureTable();
  await table.syncIndexes();
  return { controller: new AsDbController(createMockApp(), table as any), table };
}

describe("@normalize.* over HTTP", () => {
  it("POST / PUT / PATCH store normalized values", async () => {
    const { controller, table } = await bind();
    await controller.insert({ id: 1, email: " Ann@X.io ", name: " Ann " });
    expect(await table.findById(1)).toMatchObject({ email: "ann@x.io", name: "Ann" });
    await controller.replace({ id: 1, email: "ANN@x.io", name: " Ann R" });
    expect(await table.findById(1)).toMatchObject({ email: "ann@x.io", name: "Ann R" });
    await controller.update([{ id: 1, name: "  Ann P  " }]);
    expect(await table.findById(1)).toMatchObject({ name: "Ann P" });
  });

  // WHY: without an onWrite override, POST walked each row twice — moost-db normalized it for the (identity) hook, the table again at its write root; since 0.1.216 only the table does.
  it("POST without an onWrite override normalizes each row once, storing the same values", async () => {
    const { controller, table } = await bind();
    const internals = table as unknown as {
      _normalizeRow: (row: object, mode: string) => object;
      _normalizeRows: (rows: object[], mode: string) => void;
    };
    const one = vi.spyOn(internals, "_normalizeRow");
    const many = vi.spyOn(internals, "_normalizeRows");
    await controller.insert({ id: 1, email: " Ann@X.io ", name: " Ann " });
    await controller.insert([
      { id: 2, email: " Bob@X.io ", name: " Bob " },
      { id: 3, email: "CY@x.IO", name: "Cy  " },
    ]);
    const walks = one.mock.calls.length + many.mock.calls.reduce((n, [rows]) => n + rows.length, 0);
    expect(walks).toBe(3);
    expect(await table.findMany({ filter: {}, controls: { $sort: { id: 1 } } })).toEqual([
      { id: 1, email: "ann@x.io", name: "Ann", version: 0 },
      { id: 2, email: "bob@x.io", name: "Bob", version: 0 },
      { id: 3, email: "cy@x.io", name: "Cy", version: 0 },
    ]);
  });

  it("onWrite sees the body as the write stores it; the request body is untouched", async () => {
    // Like guardWrite / checkWrite, onWrite judges the values the table will
    // store: a policy comparing `email` must not see " Ann@X.io ".
    const { table } = await bind();
    const seen: unknown[] = [];
    class Hooked extends AsDbController {
      protected override onWrite(action: string, data: unknown) {
        seen.push(action, structuredClone(data));
        // what the hook sets is normalized by the table
        return Array.isArray(data) ? data : { ...(data as object), name: " Set By Hook " };
      }
    }
    const controller = new Hooked(createMockApp(), table as any);
    const body = { id: 1, email: " Ann@X.io ", name: " Ann " };
    await controller.insert(body);
    expect(body).toEqual({ id: 1, email: " Ann@X.io ", name: " Ann " });
    await controller.update([{ id: 1, email: " ANN@x.io " }]);
    await controller.replace({ id: 1, email: "ANN@X.IO", name: " R " });
    expect(seen).toEqual([
      "insert",
      { id: 1, email: "ann@x.io", name: "Ann" },
      "updateMany",
      [{ id: 1, email: "ann@x.io" }],
      "replace",
      { id: 1, email: "ann@x.io", name: "R" },
    ]);
    expect(await table.findById(1)).toMatchObject({ email: "ann@x.io", name: "Set By Hook" });
  });

  it("a stale version on a row addressed by its unique key is 409, not 404", async () => {
    const { controller, table } = await bind();
    await table.insertOne({ id: 1, email: "ann@x.io", name: "Ann" });
    const res = await controller
      .update({ email: " ANN@X.IO ", name: "x", version: 7 })
      .catch((e: unknown) => e);
    expect(res).toBeInstanceOf(HttpError);
    expect((res as HttpError).body.statusCode).toBe(409);
  });

  it("GET /query equality filters and GET /one/:id find the normalized value", async () => {
    const { controller, table } = await bind();
    await table.insertOne({ id: 1, email: "ann@x.io", name: "Ann" });
    const byEmail = (await controller.query("?email='ANN@X.IO'")) as Array<{ id: number }>;
    expect(byEmail.map((r) => r.id)).toEqual([1]);
    const byIn = (await controller.query("?email{'ANN@X.IO',b}")) as Array<{ id: number }>;
    expect(byIn.map((r) => r.id)).toEqual([1]);
    expect(await controller.getOne("ANN@X.IO", "")).toMatchObject({ id: 1 });
  });

  it("/meta.type keeps the normalize annotations", async () => {
    const { controller } = await bind();
    const { props } = ((await controller.meta()) as any).type.type;
    expect(props.email.metadata).toMatchObject({
      "normalize.trim": true,
      "normalize.lowercase": true,
    });
  });
});

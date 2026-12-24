import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe } from "vite-plus/test";

import { defineSafePendingCases } from "../../../../db/test-kit/safe-pending-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let server: { getUri(): string; stop(): Promise<unknown> };
let client: MongoClient;
let db: Db;
let n = 0;

describe("[mongo] a removed field in safe mode", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/safe-pending.as");
    const { MongoMemoryServer } = await import("mongodb-memory-server-core");
    const { MongoClient: MC } = await import("mongodb");
    server = await MongoMemoryServer.create();
    client = await new MC(server.getUri()).connect();
  }, 60_000);
  beforeEach(() => {
    db = client.db(`safe_pending_${++n}`);
  });
  afterAll(async () => {
    if (client) await client.close();
    if (server) await server.stop();
  });
  defineSafePendingCases({
    fx: () => fx,
    space: () => new DbSpace(() => new MongoAdapter(db, client)),
    columns: async (table) => Object.keys((await db.collection(table).findOne()) ?? {}),
    fkRebuilds: false,
  });
});

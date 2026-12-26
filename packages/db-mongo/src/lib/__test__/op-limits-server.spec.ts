import { DbSpace } from "@atscript/db";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe } from "vite-plus/test";

import { defineOpLimitsCases } from "../../../../db/test-kit/op-limits-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

describe.each([
  ["standalone", false],
  ["replica set", true],
] as const)("MongoAdapter — field operators on fields with limits (%s)", (_label, replicaSet) => {
  let server: any;
  let client: MongoClient;
  let table: any;

  beforeAll(async () => {
    await prepareFixtures();
    const fx: Record<string, any> = await import("./fixtures/op-limits.as");
    const core = await import("mongodb-memory-server-core");
    const { MongoClient: MC } = await import("mongodb");
    server = replicaSet
      ? await core.MongoMemoryReplSet.create({
          replSet: { count: 1, storageEngine: "wiredTiger" },
          instanceOpts: [{ launchTimeout: 60_000 }],
        })
      : await core.MongoMemoryServer.create();
    client = new MC(server.getUri());
    await client.connect();
    const db = client.db("op_limits");
    table = new DbSpace(() => new MongoAdapter(db, client)).getTable(fx.OlCounter);
    await table.ensureTable();
    await table.syncIndexes();
  }, 120_000);

  afterAll(async () => {
    if (client) await client.close();
    if (server) await server.stop();
  });

  defineOpLimitsCases({ table: () => table, rollsBack: replicaSet });
});

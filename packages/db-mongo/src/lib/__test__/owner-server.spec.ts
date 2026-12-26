import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect } from "vite-plus/test";

import { ownerSuite, ownerTables, ownerViews } from "../../../../db/test-kit/owner-cases";
import { ownerAdoption } from "../../../../db/test-kit/owner-adoption";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// On MongoDB itself (mongodb-memory-server, a replica set: writes run in transactions).

let server: any;
let client: MongoClient;
let space: DbSpace;
let reopen: () => DbSpace;
let fx: Record<string, any>;
let later: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/owned.as");
  later = await import("./fixtures/owned-later.as");
  const { MongoMemoryReplSet } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 60_000 }],
  });
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("row_owner");
  reopen = () => new DbSpace(() => new MongoAdapter(db, client));
  space = new DbSpace(() => new MongoAdapter(db, client));
  const types = [...ownerTables(fx), ...ownerViews(fx, true)];
  expect((await new SchemaSync(space).run(types)).status).not.toBe("error");
}, 120_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

describe("[mongodb] the owner of a row", () => {
  ownerSuite(() => ({ space, fx }), { views: true, rounds: 10, reopen: () => reopen() });

  ownerAdoption(
    () => new DbSpace(() => new MongoAdapter(client.db("row_owner_later"), client)),
    () => later,
  );
});

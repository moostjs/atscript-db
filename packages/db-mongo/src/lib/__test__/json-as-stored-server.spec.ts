import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe } from "vite-plus/test";

import { defineJsonAsStoredCases } from "../../../../db/test-kit/json-as-stored-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The shared json-as-stored cases against a real MongoDB (mongodb-memory-server).

let server: any;
let client: MongoClient;
let fx: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/json-as-stored.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

let dbSeq = 0;

describe("[mongo] a value stored whole", () => {
  let space: DbSpace;

  beforeEach(async () => {
    const db = client.db(`json_as_stored_${++dbSeq}`);
    space = new DbSpace(() => new MongoAdapter(db, client), {
      encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
    });
    await new SchemaSync(space).run([fx.JasItem, fx.JasView], { force: true });
  });

  defineJsonAsStoredCases(
    () => space.getTable(fx.JasItem),
    () => space.getView(fx.JasView),
    { selectsParts: true },
  );
});

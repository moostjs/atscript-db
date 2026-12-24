import { DbSpace } from "@atscript/db";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe } from "vite-plus/test";

import {
  defineExclusionCases,
  defineListInclusionCases,
  PX_ROWS,
} from "../../../../db/test-kit/exclusion-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

let server: any;
let client: MongoClient;
let table: any;

beforeAll(async () => {
  await prepareFixtures();
  const { PxOrder } = (await import("./fixtures/exclusions.as")) as any;
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  table = new DbSpace(() => new MongoAdapter(client.db("exclusions"), client)).getTable(PxOrder);
  await table.insertMany(PX_ROWS);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

describe("[mongo] an exclusion $select", () => defineExclusionCases(() => table));

describe("[mongo] an inclusion $select", () => defineListInclusionCases(() => table));

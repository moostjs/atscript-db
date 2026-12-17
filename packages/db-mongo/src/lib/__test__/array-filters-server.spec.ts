import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { ObjectId, type Db, type MongoClient } from "mongodb";

import {
  AF_ROWS,
  defineArrayFilterCases,
  filterIds,
} from "../../../../db/test-kit/array-filter-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// An array field compares by element (containment) and takes `$size` (its
// length): the shared case table memory runs too, plus the arrays MongoDB
// stores in their own form (long, ObjectId). Against a real MongoDB
// (mongodb-memory-server).

const REF_A = "65a000000000000000000001";
const REF_B = "65a000000000000000000002";

/** The MongoDB-only columns of the shared rows. */
const EXTRA: Record<number, Record<string, unknown>> = {
  1: { bigs: ["1", "2"], refs: [REF_A, REF_B] },
  2: { bigs: ["9007199254740993"], refs: [REF_A] },
  3: { bigs: [], refs: [] },
};

let fx: Record<string, any>;
let space: DbSpace;
let server: any;
let client: MongoClient;
let db: Db;

const rows = () => space.getTable(fx.AfRow) as any;
const ids = (filter: object) => filterIds(rows(), filter);

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/array-filters.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("array_filters");
  space = new DbSpace(() => new MongoAdapter(db, client));
  const result = await new SchemaSync(space).run([fx.AfRow], { force: true });
  expect(result.status).toBe("synced");
  await rows().insertMany(AF_ROWS.map((row) => ({ ...row, ...EXTRA[row.id] })));
}, 60_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

defineArrayFilterCases("mongo", rows);

describe("[mongo] arrays stored in their own form", () => {
  it("the length reaches the server as a number on long[] and ObjectId arrays", async () => {
    // a length is no stored value: never made an Int64 / ObjectId like the elements
    expect(await ids({ bigs: { $size: 2 } })).toEqual([1]);
    expect(await ids({ bigs: { $size: 0 } })).toEqual([3]);
    expect(await ids({ refs: { $size: 2 } })).toEqual([1]);
    expect(await ids({ refs: { $size: 1, $eq: REF_A } })).toEqual([2]);
    // (the ObjectId array is formatted: its elements are stored as ObjectIds)
    const stored = await db.collection("af_rows").findOne({ id: 1 });
    expect(stored?.refs?.[0]).toBeInstanceOf(ObjectId);
  });
});

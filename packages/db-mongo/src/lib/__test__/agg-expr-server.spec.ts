import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";

import {
  AE_ROWS,
  LEDGER_ROWS,
  defineAggregateExprCases,
  defineDecimalAggregateCases,
} from "../../../../db/test-kit/aggregate-expr-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Query-time arithmetic and first / last against a real MongoDB
// (mongodb-memory-server), since 0.1.148: the shared case table every adapter
// runs.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/agg-expr.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("agg_expr");
  space = new DbSpace(() => new MongoAdapter(db, client));
  const result = await new SchemaSync(space).run(
    [fx.AeIssue, fx.AeLedger, fx.AeLedgerTotals, fx.AeLedgerHigh],
    { force: true },
  );
  expect(result.status).toBe("synced");
  await space.getTable(fx.AeIssue).insertMany(AE_ROWS as never);
  await space.getTable(fx.AeLedger).insertMany(LEDGER_ROWS as never);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

defineAggregateExprCases("MongoDB", () => space.getTable(fx.AeIssue) as never);
defineDecimalAggregateCases(
  "MongoDB",
  () => space.getTable(fx.AeLedger) as never,
  () => space.getView(fx.AeLedgerTotals) as never,
);

describe("MongoDB @db.view.having on a decimal aggregate", () => {
  it("compares the literal with the Decimal128 by value (since 0.1.207)", async () => {
    const rows = await space
      .getView(fx.AeLedgerHigh)
      .findMany({ filter: {}, controls: { $sort: { grp: 1 } } } as never);
    // the double 0.2 is just above the decimal 0.2: group `a` was left out
    expect(rows.map((row: any) => [row.grp, row.high])).toEqual([
      ["a", "0.2"],
      ["b", "10"],
      ["c", "1234567890123.45"],
    ]);
  });
});

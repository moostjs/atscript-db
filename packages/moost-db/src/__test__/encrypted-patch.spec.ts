/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import { MemoryAdapter } from "@atscript/db-memory";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { getMoostInfact, Inherit } from "moost";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

/**
 * A patch of an `@db.encrypted` object: the value is encrypted and written
 * whole, so an operator inside it has nothing to apply to — it is refused,
 * never encrypted as if it were data.
 */

let fx: Record<string, any>;
const encryption = { defaultKeyId: "k1", keys: { k1: randomBytes(32) } };
const spaces = {
  sqlite: () => {
    const driver = new BetterSqlite3Driver(":memory:");
    return new DbSpace(() => new SqliteAdapter(driver), { encryption });
  },
  memory: () => new DbSpace(() => new MemoryAdapter(), { encryption }),
};
let seq = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/encrypted-patch.as");
});

const CARD = { number: "n", uses: 1, limits: [1, 2] };

async function boot(kind: keyof typeof spaces) {
  getMoostInfact()._cleanup();
  const space = spaces[kind]();
  const table = space.getTable(fx.EpWallet) as any;
  const owned = space.getTable(fx.EpOwned) as any;
  await table.ensureTable();
  await owned.ensureTable();
  await table.insertOne({ id: 1, marks: [1], card: CARD, pins: [1], profile: { card: CARD } });
  await owned.insertOne({ id: 1, walletId: 1 });
  const prefix = `ep${++seq}`;
  @TableController(table, prefix)
  @Inherit()
  class Wallets extends AsDbController<any> {}
  const http = await bootHttp(Wallets);
  const row = () => table.findOne({ filter: { id: 1 }, controls: {} });
  /** The error entries each way to patch wallet 1 answers with. */
  const refusals = async (patch: object) => {
    const errorsOf = (write: Promise<unknown>) =>
      write.then(
        () => "stored",
        (e: any) => e.errors,
      );
    const res = await http("PATCH", `/${prefix}`, { id: 1, ...patch });
    return [
      await errorsOf(table.updateOne({ id: 1, ...patch })),
      await errorsOf(table.bulkUpdate([{ id: 1, ...patch }])),
      await errorsOf(table.updateMany({ id: 1 }, patch)),
      res.status === 400 ? (res.body as any).errors : "stored",
    ];
  };
  return { table, owned, row, refusals };
}

const opInside = (path: string) => [
  {
    path,
    code: "ARRAY_OP_ON_JSON",
    message:
      "Array patch operators are not supported on a @db.json or @db.encrypted field — send the whole array",
  },
];

for (const kind of ["sqlite", "memory"] as const) {
  describe(`patching an encrypted object — ${kind}`, () => {
    it("refuses an array operator inside it, by the array's path, and stores nothing", async () => {
      const { row, refusals } = await boot(kind);
      const before = await row();
      for (const op of ["$insert", "$remove", "$upsert", "$update", "$replace"]) {
        const card = { number: "x", limits: { [op]: [5] } };
        for (const errors of await refusals({ card })) {
          expect(errors, op).toMatchObject(opInside("card.limits"));
        }
        for (const errors of await refusals({ profile: { card } })) {
          expect(errors, op).toMatchObject(opInside("profile.card.limits"));
        }
      }
      expect(await row()).toEqual(before);
    });

    it("refuses it in a related row a nested patch writes", async () => {
      const { owned, row } = await boot(kind);
      const before = await row();
      const wallet = { id: 1, card: { number: "x", limits: { $insert: [5] } } };
      await expect(owned.updateOne({ id: 1, wallet })).rejects.toMatchObject({
        errors: opInside("wallet.card.limits"),
      });
      expect(await row()).toEqual(before);
    });

    it("refuses arithmetic inside it", async () => {
      const { row, refusals } = await boot(kind);
      const before = await row();
      for (const uses of [{ $inc: 1 }, { $dec: 1 }, { $mul: 2 }]) {
        for (const errors of await refusals({ card: { ...CARD, uses } })) {
          expect(errors).toMatchObject([{ path: "card.uses", code: "FIELD_OP_CONTEXT" }]);
        }
      }
      expect(await row()).toEqual(before);
    });

    it("keeps ENC_FIELD_PATCH_OP for an operator on the encrypted field itself", async () => {
      const { table } = await boot(kind);
      await expect(table.updateOne({ id: 1, pins: { $insert: [5] } })).rejects.toMatchObject({
        code: "ENC_FIELD_PATCH_OP",
        errors: [{ path: "pins" }],
      });
    });

    it("writes a whole object, and a key named like an operator as the data it is", async () => {
      const { table, row } = await boot(kind);
      const card = { number: "x", limits: [5], extra: { $insert: "data" } };
      await table.bulkUpdate([{ id: 1, card, profile: { card } }]);
      expect(await row()).toMatchObject({ card, profile: { card } });
      expect((await row()).card).toEqual(card);
    });

    it("still applies an operator to a plain array beside it", async () => {
      const { table, row } = await boot(kind);
      await table.updateOne({ id: 1, marks: { $insert: [2] } });
      expect(await row()).toMatchObject({ marks: [1, 2], card: CARD });
    });
  });
}

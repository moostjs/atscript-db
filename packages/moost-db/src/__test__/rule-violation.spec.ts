/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { DbError, DbSpace } from "@atscript/db";
import { BetterSqlite3Driver, SqliteAdapter } from "@atscript/db-sqlite";
import { SchemaSync } from "@atscript/db/sync";
import { HttpError, Post } from "@moostjs/event-http";
import { defineErrorInterceptor, Inherit, Intercept, getMoostInfact } from "moost";

import { DbAction } from "../actions/db-action.decorator";
import { DbActionTarget, type TDbActionTarget } from "../actions/target";
import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// A trigger that refuses a write answers 409 `RULE_VIOLATION` with a neutral
// text; its own text goes to the log. An app turns it into its own answer in
// an interceptor on the controller.

const NEUTRAL = "A rule of the database refused the write";

let send: THttpSend;

/** Answers the fixed texts of the app's triggers; any other error is left alone. */
const ownRules = defineErrorInterceptor((error, reply) => {
  if (error instanceof DbError && error.code === "RULE_VIOLATION" && error.message === "CLOSED") {
    reply(new HttpError(422, "The books are closed"));
  }
});

beforeAll(async () => {
  await prepareFixtures();
  const { AoAccount, AoEntry } = (await import("./fixtures/append-only.as")) as any;
  getMoostInfact()._cleanup();
  const driver = new BetterSqlite3Driver(":memory:");
  const db = new DbSpace(() => new SqliteAdapter(driver));
  await new SchemaSync(db).run([AoAccount, AoEntry], { force: true });
  for (const id of [1, 2]) await db.getTable(AoAccount).insertOne({ id, name: "a" } as never);
  driver.exec(`
    CREATE TRIGGER keep BEFORE DELETE ON ao_accounts BEGIN SELECT RAISE(ABORT, 'secret_rule'); END;
    CREATE TRIGGER closed BEFORE UPDATE ON ao_accounts BEGIN SELECT RAISE(ABORT, 'CLOSED'); END;
  `);

  @TableController(db.getTable(AoAccount) as any, "accounts")
  @Inherit()
  class Accounts extends AsDbController {
    @Post("actions/drop")
    @DbAction("drop", { label: "Drop" })
    async drop(@DbActionTarget() target: TDbActionTarget) {
      for await (const { ids } of target.batches()) {
        for (const id of ids)
          await this.table.deleteOne(id as never).catch((e) => target.fail(id, e));
      }
      return target.summary();
    }
  }
  @Intercept(ownRules)
  @TableController(db.getTable(AoAccount) as any, "own-accounts")
  class OwnAccounts extends AsDbController {}

  send = await bootHttp(Accounts, OwnAccounts);
});

const logs = () => ["warn", "error"].map((level) => vi.spyOn(console, level as "warn"));
afterEach(() => vi.restoreAllMocks());

describe("a rule of the database that refuses a write, over HTTP", () => {
  it("answers 409 with a neutral text, and logs the database's", async () => {
    const [warn, error] = logs().map((spy) => spy.mockImplementation(() => {}));
    const res = await send("DELETE", "/accounts/1");
    expect(res.body).toEqual({
      statusCode: 409,
      error: "Conflict",
      code: "RULE_VIOLATION",
      message: NEUTRAL,
      errors: [{ path: "", code: "RULE_VIOLATION", message: NEUTRAL }],
    });
    expect(warn!.mock.calls.flat().join("\n")).toContain("secret_rule");
    expect(error!).not.toHaveBeenCalled();
  });

  it("a row an action fails with it: the neutral reason, one log line", async () => {
    const [warn] = logs().map((spy) => spy.mockImplementation(() => {}));
    const res = await send("POST", "/accounts/actions/drop", { ids: [{ id: 1 }, { id: 2 }] });
    expect(res.body.failed).toEqual(
      [1, 2].map((id) => ({ id: { id }, reason: NEUTRAL, status: 409, code: "RULE_VIOLATION" })),
    );
    expect(warn!).toHaveBeenCalledTimes(1);
  });

  it("an interceptor of the controller gives its own answer", async () => {
    logs().forEach((spy) => spy.mockImplementation(() => {}));
    const own = await send("PATCH", "/own-accounts", { id: 1, name: "b" });
    expect(own.body).toMatchObject({ statusCode: 422, message: "The books are closed" });
    expect((await send("DELETE", "/own-accounts/1")).body.message).toBe(NEUTRAL);
  });
});

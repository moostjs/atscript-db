import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createAdapter } from "@atscript/db-memory";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { Get, HttpError, MoostHttp } from "@moostjs/event-http";
import { clearGlobalWooks, getMoostInfact, Inherit, Injectable, Moost } from "moost";

import { AsDbController } from "../as-db.controller";
import type { TDbRequestContext } from "../as-readable.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

let ScopeAct: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ ScopeAct } = await import("./fixtures/action-scope.as"));
});

const table = () => createAdapter().getTable(ScopeAct) as any;

/** A policy for all tables, as docs/http/request-policy.md writes it. */
function policyFor(ctx: TDbRequestContext) {
  if (ctx.endpoint === "remove") throw new HttpError(403, "Staff only");
}

@Inherit()
class PolicyBase<T extends TAtscriptAnnotatedType> extends AsDbController<T> {
  protected prepareRequest(ctx: TDbRequestContext) {
    policyFor(ctx);
  }
}

class BareBase<T extends TAtscriptAnnotatedType> extends AsDbController<T> {
  protected prepareRequest(ctx: TDbRequestContext) {
    policyFor(ctx);
  }
}

@Injectable()
class InjectableBase extends AsDbController {}

// A class between AsDbController and a table controller needs `@Inherit()`:
// `@TableController` takes constructor arguments and routes from one level up.
describe("a base class of your own for table controllers", () => {
  beforeEach(() => {
    getMoostInfact()._cleanup();
    clearGlobalWooks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("with @Inherit() serves the routes and runs the policy", async () => {
    @TableController(table(), "rows")
    class Rows extends PolicyBase<any> {}
    const send = await bootHttp(Rows);
    expect((await send("GET", "/rows/query")).status).toBe(200);
    expect((await send("DELETE", "/rows/1")).status).toBe(403);
  });

  it("without a decorator the app does not start", async () => {
    @TableController(table(), "rows")
    class Rows extends BareBase<any> {}
    await expect(bootHttp(Rows)).rejects.toThrow(
      "Cannot read properties of undefined (reading 'getLogger')",
    );
  });

  it("nor with a decorator on a method only", async () => {
    class MethodBase extends AsDbController {
      @Get("stats")
      stats() {
        return this.table.count();
      }
    }
    @TableController(table(), "rows")
    class Rows extends MethodBase {}
    await expect(bootHttp(Rows)).rejects.toThrow(
      "Cannot read properties of undefined (reading 'getLogger')",
    );
  });

  it("a constructor in the subclass, or another decorator on the base, starts without routes", async () => {
    @TableController(table(), "rows")
    class Rows extends BareBase<any> {
      // oxlint-disable-next-line no-useless-constructor -- Moost goes by the constructor of the subclass
      constructor(app: Moost) {
        super(app);
      }
    }
    @TableController(table(), "others")
    class Others extends InjectableBase {}
    const http = new MoostHttp();
    const app = new Moost();
    app.adapter(http);
    app.registerControllers(Rows, Others);
    await app.init();
    // null = no such route, a 404 on a server
    expect(await http.request("/rows/query")).toBeNull();
    expect(await http.request("/others/query")).toBeNull();
  });
});

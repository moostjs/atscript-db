import { createAdapter } from "@atscript/db-memory";
import { Post, Query } from "@moostjs/event-http";
import {
  defineBeforeInterceptor,
  getMoostInfact,
  Inherit,
  Intercept,
  Label,
  TInterceptorPriority,
} from "moost";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  DbAction,
  DbActionDefault,
  DbActionID,
  DbActionIDs,
  DbActionRow,
  DbActionRows,
  DbActionsFrom,
  DbActionTarget,
  DbRowActions,
  InputForm,
  perRow,
  type TDbActionTarget,
} from "../actions";
import { AsDbReadableController } from "../as-db-readable.controller";
import { AsDbController } from "../as-db.controller";
import type { TDbRequestContext } from "../as-readable.controller";
import { ReadableController, TableController } from "../decorators";
import { getAtscriptDbMate } from "../mate";
import { bootHttp, prepareFixtures } from "./test-utils";

// WHY: an override that writes its own `@DbAction` and passes the arguments on had a button that
// looked guarded and a route that was not: its rule never ran, and the rule of the base judged
// rows without its field.

let FwTicket: any;
let FwIssue: any;
let FwBoardRow: any;
let CommentForm: any;
beforeAll(async () => {
  await prepareFixtures();
  ({ FwTicket, FwIssue, FwBoardRow } = await import("./fixtures/fw3-actions.as"));
  ({ CommentForm } = (await import("./fixtures/input-form.as")) as any);
});

/** The rows a handler got, in the order they ran. */
const ran: Record<string, unknown>[] = [];

/** The base refuses issue 1 by its title; an override's `byStatus` refuses issue 2. */
const byTitle = {
  requiredFields: ["title"],
  disabled: perRow((r: any) => r.title === "one" && "title"),
};
const byStatus = {
  requiredFields: ["status"],
  disabled: perRow((r: any) => r.status === "done" && "status"),
};

/** Each app gets its own paths: `issues1`, `board1`, … */
let app = 0;

async function tables() {
  app++;
  getMoostInfact()._cleanup();
  ran.length = 0;
  const space = createAdapter();
  await space.getTable(FwTicket).insertMany([{ key: "T", teamId: "a", status: "open" }] as never);
  const issues = space.getTable(FwIssue);
  await issues.insertMany([
    { id: 1, ticketKey: "T", status: "open", title: "one" },
    { id: 2, ticketKey: "T", status: "done", title: "two" },
    { id: 3, ticketKey: "T", status: "open", title: "three" },
  ] as never);
  return { space, issues };
}

/** One action per form of the parameters, each with the rule `byTitle`. */
@Inherit()
class Base extends AsDbController {
  @Post("actions/row")
  @DbAction("row", { label: "Base", ...byTitle })
  row(@DbActionRow() row: any): unknown {
    ran.push(row);
    return { ok: true };
  }

  @Post("actions/id")
  @DbAction("id", { label: "Base", ...byTitle })
  id(@DbActionID() id: any): unknown {
    ran.push(id);
    return { ok: true };
  }

  @Post("actions/rows")
  @DbAction("rows", { label: "Base", ...byTitle })
  rows(@DbActionRows() rows: any[]): unknown {
    ran.push(...rows);
    return { ok: true };
  }

  @Post("actions/ids")
  @DbAction("ids", { label: "Base", ...byTitle })
  ids(@DbActionIDs() ids: any[]): unknown {
    ran.push(...ids);
    return { ok: true };
  }

  @Post("actions/target")
  @DbAction("target", { label: "Base", ...byTitle })
  async target(@DbActionTarget() target: TDbActionTarget): Promise<unknown> {
    for await (const { rows } of target.batches()) ran.push(...rows);
    return target.summary();
  }
}

const FORMS = ["row", "id", "rows", "ids", "target"] as const;
type TForm = (typeof FORMS)[number];

/** A leaf overriding every action of `base` with `opts`, the arguments passed on. */
function relabel(base: typeof Base, opts: Record<string, unknown>): typeof Base {
  @Inherit()
  class Override extends base {
    @DbAction("row", opts)
    override row(...args: Parameters<Base["row"]>) {
      return super.row(...args);
    }
    @DbAction("id", opts)
    override id(...args: Parameters<Base["id"]>) {
      return super.id(...args);
    }
    @DbAction("rows", opts)
    override rows(...args: Parameters<Base["rows"]>) {
      return super.rows(...args);
    }
    @DbAction("ids", opts)
    override ids(...args: Parameters<Base["ids"]>) {
      return super.ids(...args);
    }
    @DbAction("target", opts)
    override target(...args: Parameters<Base["target"]>) {
      return super.target(...args);
    }
  }
  return Override as typeof Base;
}

async function serve(leaf: typeof Base) {
  const { issues } = await tables();
  @TableController(issues, `issues${app}`)
  class Issues extends leaf {}
  return bootHttp(Issues);
}

type TSend = Awaited<ReturnType<typeof bootHttp>>;

/** The ids among 1, 2, 3 that `form` runs for, each asked alone. */
async function runsFor(send: TSend, form: TForm): Promise<number[]> {
  const out: number[] = [];
  for (const id of [1, 2, 3]) {
    ran.length = 0;
    const single = form === "row" || form === "id";
    const { status } = await send("POST", `/issues${app}/actions/${form}`, {
      ids: single ? { id } : [{ id }],
    });
    expect([201, 409]).toContain(status);
    if (ran.length > 0) out.push(id);
  }
  return out;
}

const actionOf = async (send: TSend, name: string, prefix = `/issues${app}`) =>
  (await send("GET", `${prefix}/meta`)).body.actions.find((a: any) => a.name === name);

/** The ids `$actions` offers `name` for. */
const offeredFor = async (send: TSend, name: string, prefix = `/issues${app}`) =>
  (await send("GET", `${prefix}/query?$actions&$sort=id`)).body
    .filter((r: any) => r.$actions.includes(name))
    .map((r: any) => r.id);

describe.each(FORMS)("an override of an action, @DbAction on %s", (form) => {
  const both = { ...byStatus, requiredFields: ["status", "title"] };
  it.each([
    ["its own rule", { label: "Own", ...byStatus }, [1, 3]],
    ["its own rule with the fields of both", { label: "Own", ...both }, [1, 3]],
    [
      "its own rule on the fields of the base",
      { disabled: perRow((r: any) => r.title === "two") },
      [1, 3],
    ],
    ["a label only", { label: "Own" }, [2, 3]],
    ["more fields, no rule", { label: "Own", requiredFields: ["status"] }, [2, 3]],
    ["a rule that is undefined", { label: "Own", disabled: undefined }, [2, 3]],
    ["the options of the base", { label: "Own", ...byTitle }, [2, 3]],
  ] as [string, Record<string, unknown>, number[]][])(
    "%s: the route, $actions and /meta agree",
    async (_, opts, expected) => {
      const send = await serve(relabel(Base, opts));
      expect(await runsFor(send, form)).toEqual(expected);
      expect(await offeredFor(send, form)).toEqual(expected);
      expect(await actionOf(send, form)).toMatchObject({ label: opts.label ?? "Base" });
    },
  );

  it("two levels: the last rule given counts, and only that one", async () => {
    const middle = relabel(Base, byStatus);
    expect(await runsFor(await serve(relabel(middle, { label: "Leaf" })), form)).toEqual([1, 3]);
    const last = { requiredFields: ["ticketKey"], disabled: perRow((r: any) => !r.ticketKey) };
    expect(await runsFor(await serve(relabel(middle, last)), form)).toEqual([1, 2, 3]);
    expect(
      await runsFor(await serve(relabel(relabel(Base, { label: "M" }), byStatus)), form),
    ).toEqual([1, 3]);
  });
});

describe("an override of an action", () => {
  it("gives the method of the base the fields the base asked for, and its own", async () => {
    const send = await serve(relabel(Base, byStatus));
    await send("POST", `/issues${app}/actions/rows`, { ids: [{ id: 3 }] });
    expect(ran).toEqual([{ id: 3, title: "three", status: "open" }]);
  });

  it("runs its rule once per request", async () => {
    const own = vi.fn(byStatus.disabled);
    const base = vi.fn(byTitle.disabled);
    @Inherit()
    class Counted extends Base {
      @Post("actions/counted")
      @DbAction("counted", { label: "Base", ...byTitle, disabled: base })
      counted(@DbActionRows() rows: any[]): unknown {
        return { n: rows.length };
      }
    }
    @Inherit()
    class Leaf extends Counted {
      @DbAction("counted", { ...byStatus, disabled: own })
      override counted(@DbActionRows() rows: any[]) {
        return super.counted(rows);
      }
    }
    const send = await serve(Leaf);
    const answer = await send("POST", `/issues${app}/actions/counted`, {
      ids: [{ id: 1 }, { id: 3 }],
    });
    expect(answer.body).toEqual({ n: 2 });
    expect(own).toHaveBeenCalledTimes(1);
    expect(base).not.toHaveBeenCalled();
  });

  it("keeps onDisabledRows, maxIds and queryTarget of the base unless it gives its own", async () => {
    @Inherit()
    class Bulk extends Base {
      @Post("actions/bulk")
      @DbAction("bulk", {
        label: "Base",
        icon: "i",
        maxIds: 2,
        queryTarget: { maxRows: 5 },
        onDisabledRows: "skip",
        ...byTitle,
      })
      bulk(@DbActionRows() rows: any[]): unknown {
        ran.push(...rows);
        return { ok: true };
      }
    }
    const leaf = (opts: Record<string, unknown>) => {
      @Inherit()
      class Leaf extends Bulk {
        @DbAction("bulk", opts)
        override bulk(...args: [any[]]) {
          return super.bulk(...args);
        }
      }
      return Leaf;
    };
    const ids = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const post = async (send: TSend, body: unknown) => {
      ran.length = 0;
      const { status } = await send("POST", `/issues${app}/actions/bulk`, body);
      return { status, ran: ran.map((r) => r.id) };
    };

    let send = await serve(leaf({ label: "Own" }));
    expect(await actionOf(send, "bulk")).toMatchObject({
      label: "Own",
      icon: "i",
      queryTarget: { maxRows: 2 },
    });
    expect(await post(send, { ids })).toEqual({ status: 400, ran: [] });
    expect(await post(send, { ids: ids.slice(0, 2) })).toEqual({ status: 201, ran: [2] });
    expect(await post(send, { query: { q: "id>1" } })).toEqual({ status: 201, ran: [2, 3] });

    send = await serve(leaf({ maxIds: 3, onDisabledRows: "reject", queryTarget: false }));
    expect(await actionOf(send, "bulk")).not.toHaveProperty("queryTarget");
    expect(await post(send, { ids })).toEqual({ status: 409, ran: [] });
    expect(await post(send, { ids: ids.slice(1) })).toEqual({ status: 201, ran: [2, 3] });
    expect(await post(send, { query: { q: "id>1" } })).toEqual({ status: 400, ran: [] });
  });

  it("may repeat the parameter decorators, and may change the level with them", async () => {
    @Inherit()
    class Leaf extends Base {
      @DbAction("rows", byStatus)
      override rows(@DbActionRows() rows: any[]) {
        return super.rows(rows);
      }
      @DbAction("id", { label: "Own" })
      override id(@DbActionIDs() ids: any): unknown {
        ran.push(...ids);
        return { ok: true };
      }
    }
    const send = await serve(Leaf);
    expect(await runsFor(send, "rows")).toEqual([1, 3]);
    expect(await actionOf(send, "id")).toMatchObject({ level: "rows" });
    expect((await send("POST", `/issues${app}/actions/id`, { ids: [{ id: 1 }] })).status).toBe(409);
    expect((await send("POST", `/issues${app}/actions/id`, { ids: [{ id: 2 }] })).status).toBe(201);
  });

  it("keeps the form of the base, checked and passed on", async () => {
    @Inherit()
    class WithForm extends Base {
      @Post("actions/form")
      @DbAction("form", { label: "Base", ...byTitle })
      form(@DbActionID() id: any, @InputForm(CommentForm) input: any): unknown {
        ran.push({ ...id, ...input });
        return { ok: true };
      }
    }
    @Inherit()
    class Leaf extends WithForm {
      @DbAction("form", { label: "Own" })
      override form(...args: Parameters<WithForm["form"]>) {
        return super.form(...args);
      }
    }
    @Inherit()
    class SecondLeaf extends Leaf {
      @DbAction("form", byStatus)
      override form(...args: Parameters<WithForm["form"]>) {
        return super.form(...args);
      }
    }
    for (const [leaf, refused] of [
      [Leaf, 1],
      [SecondLeaf, 2],
    ] as const) {
      const send = await serve(leaf);
      const post = async (id: number, input: unknown) =>
        (await send("POST", `/issues${app}/actions/form`, { ids: { id }, input })).status;
      expect(await actionOf(send, "form")).toMatchObject({
        level: "row",
        inputForm: "CommentForm",
      });
      expect(await post(3, {})).toBe(400);
      expect(await post(refused, { note: "x" })).toBe(409);
      expect(ran).toEqual([]);
      expect(await post(3, { note: "x" })).toBe(201);
      expect(ran).toEqual([{ id: 3, note: "x" }]);
    }
  });

  it("keeps the types of the parameters behind the first, by which moost's pipes validate", () => {
    @Inherit()
    class Typed extends Base {
      @Post("actions/typed")
      @DbAction("typed", { label: "Base" })
      typed(@DbActionID() id: any, @Query("at") at: Date): unknown {
        return { id, at };
      }
    }
    @Inherit()
    class Leaf extends Typed {
      @DbAction("typed", { label: "Own" })
      override typed(...args: Parameters<Typed["typed"]>) {
        return super.typed(...args);
      }
    }
    expect(getAtscriptDbMate().read(Leaf, "typed")?.params?.[1]).toEqual(
      getAtscriptDbMate().read(Typed, "typed")?.params?.[1],
    );
    expect(getAtscriptDbMate().read(Leaf, "typed")?.params?.[1]?.type).toBe(Date);
  });

  it("may make an action of a base method that is none", async () => {
    @Inherit()
    class Plain extends Base {
      @Post("actions/plain")
      plain(@DbActionID() id: any): unknown {
        ran.push(id);
        return { ok: true };
      }
    }
    @Inherit()
    class Leaf extends Plain {
      @DbAction("plain", { label: "Own", ...byStatus })
      override plain(...args: [any]) {
        return super.plain(...args);
      }
    }
    const send = await serve(Leaf);
    expect(await actionOf(send, "plain")).toMatchObject({ level: "row" });
    expect((await send("POST", `/issues${app}/actions/plain`, { ids: { id: 2 } })).status).toBe(
      409,
    );
    expect((await send("POST", `/issues${app}/actions/plain`, { ids: { id: 3 } })).status).toBe(
      201,
    );
    expect(ran).toEqual([{ id: 3 }]);
  });

  it("with @Inherit(false) takes nothing from the base", async () => {
    @Inherit()
    class Leaf extends Base {
      @Inherit(false)
      @Post("actions/id")
      @DbAction("id", { label: "Own" })
      override id(@DbActionID() id: any) {
        return super.id(id);
      }
    }
    const send = await serve(Leaf);
    expect(await runsFor(send, "id")).toEqual([1, 2, 3]);
    expect(await actionOf(send, "id")).not.toHaveProperty("disabled");
    // A class below merges with this one, not with the base.
    @Inherit()
    class Below extends Leaf {
      @DbAction("id", { label: "Below" })
      override id(...args: [any]) {
        return super.id(...args);
      }
    }
    expect(await runsFor(await serve(Below), "id")).toEqual([1, 2, 3]);
  });

  it("with @DbActionDefault() alone, or a @Label(), keeps the rest of the base", async () => {
    @Inherit()
    class Leaf extends Base {
      @DbActionDefault()
      override id(...args: [any]) {
        return super.id(...args);
      }
      @Label("Own")
      @DbAction("rows", byStatus)
      override rows(...args: [any[]]) {
        return super.rows(...args);
      }
    }
    const send = await serve(Leaf);
    expect(await actionOf(send, "id")).toMatchObject({ label: "Base", default: true });
    expect(await runsFor(send, "id")).toEqual([2, 3]);
    expect(await actionOf(send, "rows")).toMatchObject({ label: "Own" });
  });

  it("leaves guards, prepareRequest and the gate in their order, each once", async () => {
    const order: string[] = [];
    const step = (name: string, priority: TInterceptorPriority) =>
      Intercept(
        defineBeforeInterceptor(() => {
          order.push(name);
        }, priority),
      );
    const rule = (name: string) => ({
      requiredFields: ["title"],
      disabled: (rows: any[]) => {
        order.push(name);
        return rows.map(() => false);
      },
    });
    @Inherit()
    class Ordered extends Base {
      protected override prepareRequest(ctx: TDbRequestContext) {
        order.push(`prepare ${ctx.endpoint === "action" ? ctx.action : ""}`);
      }
      @Post("actions/ordered")
      @step("base guard", TInterceptorPriority.GUARD)
      @step("base interceptor", TInterceptorPriority.INTERCEPTOR)
      @DbAction("ordered", { label: "Base", ...rule("base rule") })
      ordered(@DbActionID() _id: any): unknown {
        order.push("method");
        return { ok: true };
      }
    }
    @Inherit()
    class Leaf extends Ordered {
      @step("own guard", TInterceptorPriority.GUARD)
      @step("own interceptor", TInterceptorPriority.INTERCEPTOR)
      @DbAction("ordered", rule("own rule"))
      override ordered(...args: [any]) {
        return super.ordered(...args);
      }
    }
    const send = await serve(Leaf);
    expect((await send("POST", `/issues${app}/actions/ordered`, { ids: { id: 1 } })).status).toBe(
      201,
    );
    expect(order).toEqual([
      "base guard",
      "own guard",
      "prepare ordered",
      "own rule",
      "base interceptor",
      "own interceptor",
      "method",
    ]);
  });
});

describe("views", () => {
  it("an override in the controller of a view, and one delegated to a view", async () => {
    const { space, issues } = await tables();
    const board = space.getTable(FwBoardRow);
    await board.insertMany([
      { rowId: 1, issueId: 1, ticketKey: "T", title: "one", teamId: "a" },
      { rowId: 2, issueId: 2, ticketKey: "T", title: "two", teamId: "a" },
    ] as never);

    @Inherit()
    class ViewBase extends AsDbReadableController {
      @Post("actions/note")
      @DbAction("note", { label: "Base", ...byTitle })
      note(@DbActionRow() row: any): unknown {
        ran.push(row);
        return { ok: true };
      }
    }
    @ReadableController(issues, `readable${app}`)
    class Readable extends ViewBase {
      @DbAction("note", { label: "Own", ...byStatus })
      override note(...args: [any]) {
        return super.note(...args);
      }
    }
    @TableController(issues, `issues${app}`)
    class Issues extends Base {
      @DbAction("rows", { label: "Own", ...byStatus })
      override rows(...args: [any[]]) {
        return super.rows(...args);
      }
    }
    @ReadableController(board, `board${app}`)
    @DbActionsFrom(() => Issues, { idMap: { id: "issueId" }, actions: ["rows"] })
    class Board extends AsDbReadableController {}

    const send = await bootHttp(Issues, Readable, Board);
    const note = async (id: number) =>
      (await send("POST", `/readable${app}/actions/note`, { ids: { id } })).status;
    expect(await note(2)).toBe(409);
    expect(await note(1)).toBe(201);
    expect(await offeredFor(send, "note", `/readable${app}`)).toEqual([1, 3]);

    expect(await actionOf(send, "rows", `/board${app}`)).toMatchObject({
      label: "Own",
      owner: `/issues${app}`,
    });
    const { body } = await send("GET", `/board${app}/query?$actions&$sort=rowId`);
    expect(body.map((r: any) => r.$actions)).toEqual([["rows"], []]);
  });
});

it("a button above a subclass replaces the ones above its base, rule and fields together", async () => {
  @DbRowActions({ open: { label: "Base", processor: "custom", ...byTitle } } as never)
  @Inherit()
  class Buttons extends Base {}
  @DbRowActions({ open: { label: "Own", processor: "custom", ...byStatus } } as never)
  @Inherit()
  class Leaf extends Buttons {}
  const send = await serve(Leaf);
  expect(await actionOf(send, "open")).toMatchObject({ label: "Own" });
  expect(await offeredFor(send, "open")).toEqual([1, 3]);
});

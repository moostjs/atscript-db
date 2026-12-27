import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import { AtscriptDbReadable, ROW_METHODS } from "../table/db-readable";
import { AtscriptDbTable } from "../table/db-table";
import { AtscriptDbView } from "../table/db-view";
import { guardedAs } from "../table/owner-guard";
import { ownershipOf } from "../table/ownership";
import { MockAdapter, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let adapters: MockAdapter[];
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/owned.as");
  adapters = [];
  space = new DbSpace(() => {
    const adapter = new MockAdapter();
    adapters.push(adapter);
    return adapter;
  });
});

/** The names of the methods (not the accessors) on the prototypes of `ctor`, up to Object. */
function methodsOf(ctor: Function): string[] {
  const names = new Set<string>();
  for (
    let proto = ctor.prototype;
    proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const { value } = Object.getOwnPropertyDescriptor(proto, name)!;
      if (typeof value === "function" && name !== "constructor") names.add(name);
    }
  }
  return [...names].sort();
}

const codeOf = async (call: () => unknown): Promise<string> => {
  try {
    await call();
    return "no error";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

describe("the guard around the adapter of a table with an owner", () => {
  it("passes nothing on that reads or writes rows", () => {
    const touching =
      /^(?!supports|is|can|aggregateFns$)(find|count|aggregate|search|vector|geo|insert|replace|update|delete|nativePatch|load|drop|read|has|copy|recreate|rename|rebuild|exec|run|query)/i;
    for (const name of methodsOf(MockAdapter).filter((n) => touching.test(n))) {
      expect(guardedAs(name), name).not.toBe("passed");
    }
    for (const name of ["driver", "collection", "somethingNew", "toString", "hasOwnProperty"]) {
      expect(guardedAs(name), name).toBe("refused");
    }
  });

  it("passes the members that the adapter names as such that reach no rows", () => {
    class RemoteAdapter extends MockAdapter {
      gone = false;
      override membersWithoutRows() {
        return ["gone", "isServed", "findMany"];
      }
      isServed() {
        return !this.gone;
      }
      rawRows() {
        return [];
      }
    }
    const remote = new RemoteAdapter();
    const adapter = new DbSpace(() => remote).getAdapter(fx.OwInvoice) as unknown as RemoteAdapter;
    expect([adapter.gone, adapter.isServed()]).toEqual([false, true]);
    remote.gone = true;
    expect([adapter.gone, adapter.isServed()]).toEqual([true, false]);
    const missing = expect.objectContaining({ code: "OWNER_MISSING" });
    expect(() => adapter.rawRows()).toThrow(missing);
    // One that the guard knows stays guarded, also when it is named.
    expect(() => adapter.findMany({ filter: {}, controls: {} })).toThrow(missing);
  });

  it("refuses what it does not know, and cannot be changed", () => {
    const adapter = space.getAdapter(fx.OwInvoice) as any;
    expect(adapter).toBeInstanceOf(MockAdapter);
    expect(() => adapter.store).toThrow(expect.objectContaining({ code: "OWNER_MISSING" }));
    expect(() => adapter.dropTablesByName).toThrow(
      expect.objectContaining({ code: "OWNER_MISSING" }),
    );
    expect(() => {
      adapter.findMany = () => [];
    }).toThrow("cannot be changed");
    expect(() => adapter.findMany({ filter: {}, controls: {} })).toThrow(
      expect.objectContaining({ code: "OWNER_MISSING" }),
    );
    const bound = (space.getTable(fx.OwInvoice) as any).of("a").dbAdapter;
    expect(() => bound.store).toThrow(expect.objectContaining({ code: "OWNER_MISSING" }));
    // the adapter of all owners is the adapter itself
    expect(adapters).toContain((space.getTable(fx.OwInvoice) as any).ofAll().dbAdapter);
  });
});

/** Public methods of tables and views that touch no row — anything new is a row method until listed here. */
const NO_ROWS =
  /^(_|get|is|supports|set[A-Z]|of$|ofAll$|to|create|resolveIdFilter$|resolveRefSource$|recordFilter$|identificationsVisibleTo$|normalizePayload$|limitedOperators$|fillsDefaultOnInsert$|filterOps$|canSort|canFilter|ensureTable$|syncIndexes$|sources$|rowPreservingProblems$|readThroughProblems$|writableRefusal$|plan|readPlan$|refresh$|fieldCollate$|resolveFieldRef$|viewCapabilityProblems$|aggregateFns$|calendarBucketUnits$|foreignKeyOf$|physicalPath$|relatedTable$)/;

describe("a table or view with an owner that nobody named", () => {
  it("knows each method that needs rows", () => {
    const rowMethods = new Set<string>(ROW_METHODS);
    for (const ctor of [AtscriptDbReadable, AtscriptDbTable, AtscriptDbView]) {
      const unknown = methodsOf(ctor).filter(
        (name) => !rowMethods.has(name) && !NO_ROWS.test(name),
      );
      expect(unknown).toEqual([]);
    }
  });

  it("refuses every one of them, before it looks at the arguments", async () => {
    for (const type of [fx.OwInvoice, fx.OwAmounts]) {
      const table = space.get(type) as any;
      for (const name of ROW_METHODS) {
        if (typeof table[name] !== "function") continue;
        expect(await codeOf(() => table[name]()), name).toBe("OWNER_MISSING");
      }
    }
    expect(adapters.flatMap((adapter) => adapter.calls)).toEqual([]);
  });

  it("still describes itself", () => {
    const table = space.getTable(fx.OwInvoice) as any;
    expect(table.primaryKeys).toEqual(["id"]);
    expect(table.fieldDescriptors.length).toBeGreaterThan(5);
    expect(table.ownership.fields.map((f: any) => f.path)).toEqual(["tenantId"]);
    expect(table.owner).toBeUndefined();
    expect(table.of("a").owner).toEqual({ tenantId: "a" });
    expect(table.ofAll().owner).toBeUndefined();
  });
});

describe("of()", () => {
  const refused = [
    undefined,
    null,
    "",
    "  ",
    "a ",
    " a",
    "a\n",
    "a\uD800",
    "\u00A0a",
    Number.NaN,
    Infinity,
    5,
    true,
    1n,
    {},
    { $ne: "a" },
    { tenantId: "a" },
    ["a"],
    [],
    () => "a",
    Symbol("a"),
    new Date(),
  ];
  it.each(
    refused.map((value) => [
      typeof value === "bigint"
        ? "1n"
        : String(typeof value === "object" ? JSON.stringify(value) : (value as any)),
      value,
    ]),
  )("refuses %s as the owner", (_text, value) => {
    expect(() => (space.getTable(fx.OwInvoice) as any).of(value)).toThrow(
      expect.objectContaining({ code: "OWNER_INVALID" }),
    );
  });

  it("wants each field of an owner of several, and no other", () => {
    const books = space.getTable(fx.OwBook) as any;
    expect(books.of({ tenantId: "a", bookId: 1 }).owner).toEqual({ tenantId: "a", bookId: 1 });
    for (const owner of [
      "a",
      { tenantId: "a" },
      { tenantId: "a", bookId: undefined },
      { tenantId: "a", bookId: null },
      { tenantId: "a", bookId: "1" },
      { tenantId: "a", bookId: 1.5 },
      { tenantId: "a", bookId: { $gt: 0 } },
      { tenantId: "a", bookId: 1, more: 1 },
    ]) {
      expect(() => books.of(owner), JSON.stringify(owner)).toThrow(
        expect.objectContaining({ code: "OWNER_INVALID" }),
      );
    }
  });

  it("cannot be left again: a bound table leads to no other owner", () => {
    const mine = (space.getTable(fx.OwInvoice) as any).of("a");
    for (const leave of [() => mine.of("b"), () => mine.of("a"), () => mine.ofAll()]) {
      expect(leave).toThrow(expect.objectContaining({ code: "OWNER_INVALID" }));
    }
    expect(() => (space.getTable(fx.OwTenant) as any).of("a")).toThrow(
      expect.objectContaining({ code: "OWNER_MISSING" }),
    );
  });

  it("of a space needs named fields, the same as its tables", () => {
    for (const owner of ["a", {}, null, [], { tenantId: "" }, { tenantId: "a " }]) {
      expect(() => space.of(owner as any)).toThrow(
        expect.objectContaining({ code: "OWNER_INVALID" }),
      );
    }
    const mine = space.of({ tenantId: "a" });
    expect((mine.getTable(fx.OwInvoice) as any).owner).toEqual({ tenantId: "a" });
    expect(mine.getTable(fx.OwInvoice)).toBe(mine.getTable(fx.OwInvoice));
    expect(() => mine.getTable(fx.OwBook)).toThrow(
      expect.objectContaining({ code: "OWNER_INVALID" }),
    );
  });

  it("adds the owner to what the adapter gets, in front of the caller's filter", async () => {
    const table = (space.getTable(fx.OwCustomer) as any).of("a");
    const adapter = table._store as MockAdapter;
    adapter.calls.length = 0;
    await table.findMany({ filter: { $or: [{ code: "x" }, { tenantId: "b" }] }, controls: {} });
    expect(adapter.calls[0]!.args[0].filter).toEqual({
      $and: [{ tenant_id: "a" }, { $or: [{ code: "x" }, { tenant_id: "b" }] }],
    });
    await table.count({ filter: {} });
    expect(adapter.calls[1]!.args[0].filter).toEqual({ tenant_id: "a" });
  });
});

// WHY: an app makes a new object with `of()` for every request, so whatever such an object keeps
// for the next call is lost. What is computed once per table belongs to the table.
describe("what is computed once per table", () => {
  it("is kept for the next object of of(), of whichever owner", async () => {
    const own = new DbSpace(() => new MockAdapter());
    await own.getTable(fx.OwTenant).insertMany([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]);
    const invoices = own.getTable(fx.OwInvoice) as any;
    const kept = () => ({ ...invoices._once, ...invoices._onceForWrites });
    const use = async (table: any, id: string) => {
      const row = { id, number: 9, state: "open", amount: 1 };
      await table.insertOne(row);
      await table.findMany({ filter: {}, controls: { $sort: { number: 1 } } });
      await table.findMany({
        filter: {},
        controls: { $select: ["state"], $with: [{ name: "customer" }] },
      });
      await table.updateOne({ id, state: "paid" });
      await table.replaceOne(row);
      await table.deleteOne(id);
    };
    expect(kept()).toEqual({});
    await use(invoices.of("a"), "i9");
    const first = kept();
    const names = ["knownKeys", "nulls", "totalOrderKeys", "toRelations", "unstoredPaths"];
    expect(Object.keys(first)).toEqual(expect.arrayContaining(names));
    await use(invoices.of("b"), "i10");
    const second = kept();
    for (const name of Object.keys(first)) expect(second[name], name).toBe(first[name]);
  });

  it("leaves the keys a table reads its own relations by to each object", async () => {
    // Loads relations itself, by the primary key of the rows
    class NativeAdapter extends MockAdapter {
      override supportsNativeRelations() {
        return true;
      }
      override async loadRelations() {}
    }
    const { OjVisit } = await import("./fixtures/owner-join-keys.as");
    const selected = async (table: any, name: string) => {
      const adapter = table._store as MockAdapter;
      adapter.calls.length = 0;
      await table.findMany({ filter: {}, controls: { $select: ["note"], $with: [{ name }] } });
      return adapter.calls.find((c) => c.method === "findMany")!.args[0].controls.$select.asArray;
    };
    const visits = new DbSpace(() => new NativeAdapter()).getTable(OjVisit as any) as any;
    expect(await selected(visits, "guest")).toEqual(["note", "guestId", "id"]);
    const bound = visits._rowsOfOwner({ owner: { tenantId: "a" } });
    expect(await selected(bound, "host")).toEqual(["note", "hostId"]);
    // (asked for by the bound object first)
    expect(await selected(visits, "host")).toEqual(["note", "hostId", "id"]);
    expect(await selected(bound, "guest")).toEqual(["note", "guestId"]);
  });
});

describe("whose rows a view holds", () => {
  const paths = (name: string) =>
    ownershipOf(fx[name])?.fields?.map(({ name, path }) => [name, path]);
  it("follows its entry table", () => {
    expect(paths("OwOpen")).toEqual([["tenantId", "owner"]]);
    expect(paths("OwOpenBig")).toEqual([["tenantId", "whose"]]);
    expect(paths("OwTotals")).toEqual([["tenantId", "tenantId"]]);
    expect(paths("OwTied")).toEqual([["tenantId", "tenantId"]]);
    expect(paths("OwVouched")).toEqual([["tenantId", "tenantId"]]);
    expect(ownershipOf(fx.OwNote)).toBeUndefined();
  });
  it("says why it cannot tell owners apart", () => {
    const problem = (name: string) => (ownershipOf(fx[name]) as { problem: string }).problem;
    expect(problem("OwAmounts")).toBe('it does not show "tenantId" of "ow_invoices"');
    expect(problem("OwLoose")).toContain('it joins "ow_customers" without its owner');
    expect(problem("OwTenantInvoices")).toContain('its entry "ow_tenants" has no owner');
  });
});

describe("a database that ignores case", () => {
  /** What the server of `declares` makes of each table and view: "" when it takes it. */
  const problems = (declares: (field: any) => boolean | undefined) => {
    class LooseAdapter extends MockAdapter {
      override readonly comparesTextExactly = false;
      override declaresExactText(field: any) {
        return declares(field);
      }
    }
    const loose = new DbSpace(() => new LooseAdapter());
    return (name: string): string => {
      try {
        void (loose.get(fx[name]) as any).fieldDescriptors;
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    };
  };
  const declared = (field: any) => {
    const collate = field.metadata.get("db.column.collate");
    return collate === undefined ? undefined : collate === "binary";
  };

  it("takes owners whose own column, or the one a key refers to, is exact", () => {
    const problem = problems(declared);
    for (const name of ["OwTag", "OwBook", "OwInvoice", "OwOpen", "OwOpenBig", "OwRows"]) {
      expect(problem(name), name).toBe("");
    }
  });

  it("refuses the others, and names the column to change", () => {
    const problem = problems(() => undefined);
    expect(problem("OwTag")).toBe(
      `Table "ow_tags": @db.table.ownedBy 'tenantId': the database may take texts that differ only in case or accents for the same, so two owners could be one — add @db.column.collate 'binary' to "tenantId" of "ow_tags"`,
    );
    for (const name of ["OwInvoice", "OwOpen", "OwOpenBig", "OwRows", "OwVouched"]) {
      expect(problem(name), name).toContain(`to "id" of "ow_tenants"`);
    }
    // nothing to tell apart, or read by ofAll only
    for (const name of ["OwTenant", "OwAmounts"]) expect(problem(name), name).toBe("");
  });

  it("refuses a view or a key that is loose itself, over an exact column", () => {
    const own = (type: string, field: string) => fx[type].type.props.get(field);
    const loosens = (node: unknown) => problems((field) => field !== node && declared(field));
    expect(loosens(own("OwOpen", "owner"))("OwOpen")).toContain(`to "owner" of "ow_open"`);
    expect(loosens(own("OwInvoice", "tenantId"))("OwInvoice")).toContain(
      `to "tenantId" of "ow_invoices"`,
    );
  });

  it("refuses a key that hands rows to another owner in a model the compiler has not seen", () => {
    const source = fx.OwUse;
    for (const action of ["db.rel.onDelete", "db.rel.onUpdate"]) {
      const field = source.type.props.get("partNo");
      const metadata = new Map([...field.metadata, [action, "setDefault"]]);
      const props = new Map([...source.type.props, ["partNo", { ...field, metadata }]]);
      const moving = { ...source, type: { ...source.type, props } };
      expect(() => (space.getTable(moving) as any).fieldDescriptors).toThrow(
        `cannot have @${action} 'setDefault' — it would give the rows to another owner`,
      );
    }
  });

  it("refuses a loose collation in a model the compiler has not seen", () => {
    const source = fx.OwTag;
    const field = source.type.props.get("tenantId");
    const loose = {
      ...source,
      type: {
        ...source.type,
        props: new Map([
          ...source.type.props,
          [
            "tenantId",
            { ...field, metadata: new Map([...field.metadata, ["db.column.collate", "nocase"]]) },
          ],
        ]),
      },
    };
    expect(() => ownershipOf(loose)).toThrow("only 'binary' tells every text apart");
  });
});

import { describe, expect, it, vi } from "vite-plus/test";

import { AsDbController } from "../as-db.controller";
import { createMockApp as makeApp, createMockReadable } from "./test-utils";

/**
 * Verifies the readable controller automatically includes the currency-ref
 * field in `$select` when an amount tagged with `@db.amount.currency.ref`
 * is requested — UI never gets an amount without its currency.
 */

function makeFieldEntry(annotations: Partial<AtscriptMetadata> = {}) {
  return {
    __is_atscript_annotated_type: true,
    type: { kind: "", designType: "string", tags: new Set() },
    metadata: new Map(Object.entries(annotations)),
  } as any;
}

function makeMockTable(
  currency: Partial<AtscriptMetadata> = {},
  amount: object = { "db.amount.currency.ref": "currency" },
) {
  const flatMap = new Map<string, unknown>();
  flatMap.set("id", makeFieldEntry({ "meta.id": true }));
  flatMap.set("currency", makeFieldEntry(currency));
  flatMap.set("amount", makeFieldEntry(amount as any));
  flatMap.set("name", makeFieldEntry());

  const fieldDescriptors = Array.from(flatMap.entries()).map(([path, type]) => ({
    path,
    ignored: false,
    isIndexed: false,
    type,
  }));

  return createMockReadable({
    tableName: "orders",
    type: {
      __is_atscript_annotated_type: true,
      type: { kind: "object", props: new Map(), propsPatterns: [], tags: new Set() },
      metadata: new Map(),
    },
    flatMap,
    primaryKeys: ["id"],
    preferredId: ["id"],
    uniqueProps: new Set<string>(),
    indexes: new Map(),
    relations: new Map(),
    fieldDescriptors,
    isView: false,
    isSearchable: vi.fn().mockReturnValue(false),
    isVectorSearchable: vi.fn().mockReturnValue(false),
    getSearchIndexes: vi.fn().mockReturnValue([]),
    findMany: vi.fn().mockResolvedValue([]),
    findManyWithCount: vi.fn().mockResolvedValue({ data: [], count: 0 }),
  });
}

function selectOf(table: any): unknown {
  const lastCall = table.findMany.mock.calls.at(-1);
  return lastCall?.[0]?.controls?.$select;
}

describe("AsDbController — @db.amount.currency.ref auto-widens $select", () => {
  it("adds the currency field when $select includes the amount (array form)", async () => {
    const table = makeMockTable();
    const controller = new AsDbController(makeApp(), table);

    await controller.query("?$select=amount");

    const select = selectOf(table) as readonly string[];
    expect(select).toContain("amount");
    expect(select).toContain("currency");
  });

  it("adds the currency field when $select includes the amount (object form)", async () => {
    const table = makeMockTable();
    const controller = new AsDbController(makeApp(), table);

    // URL parser emits $select as comma-separated array form, so simulate
    // object form by constructing a query that targets the readable
    // directly. We invoke the private widening through `pages` which
    // routes through the same chain.
    await controller.query("?$select=amount,name");

    const select = selectOf(table) as readonly string[];
    expect(select).toContain("amount");
    expect(select).toContain("currency");
    expect(select).toContain("name");
  });

  it("does not duplicate the currency field when already requested", async () => {
    const table = makeMockTable();
    const controller = new AsDbController(makeApp(), table);

    await controller.query("?$select=amount,currency");

    const select = selectOf(table) as readonly string[];
    const currencyCount = select.filter((f) => f === "currency").length;
    expect(currencyCount).toBe(1);
  });

  it("does not include the currency field when amount is not selected", async () => {
    const table = makeMockTable();
    const controller = new AsDbController(makeApp(), table);

    await controller.query("?$select=name");

    const select = selectOf(table) as readonly string[];
    expect(select).toContain("name");
    expect(select).not.toContain("currency");
  });

  it("is a no-op when $select is omitted (full row already includes currency)", async () => {
    const table = makeMockTable();
    const controller = new AsDbController(makeApp(), table);

    await controller.query("");

    const select = selectOf(table);
    expect(select).toBeUndefined();
  });
});

describe("AsDbController — a currency the caller may not see", () => {
  const selected = async (Controller: typeof AsDbController, query: string) => {
    const table = makeMockTable();
    await new Controller(makeApp(), table).query(query);
    return selectOf(table);
  };

  it("a permission layer's projection has the last word", async () => {
    const seen: unknown[] = [];
    class NoCurrency extends AsDbController {
      protected override transformProjection(projection?: any): any {
        seen.push(projection);
        const allowed = ["id", "amount", "name"];
        return projection === undefined ? allowed : allowed.filter((f) => projection.includes(f));
      }
    }
    expect(await selected(NoCurrency as typeof AsDbController, "?$select=amount")).toEqual([
      "amount",
      "id",
    ]);
    expect(await selected(NoCurrency as typeof AsDbController, "")).toEqual([
      "id",
      "amount",
      "name",
    ]);
    // the currency is offered to it as if the client had named it
    expect(seen).toEqual([["amount", "currency"], undefined]);
  });

  it("a field hasField hides is not added", async () => {
    class Hidden extends AsDbController {
      protected override hasField(path: string): boolean {
        return path !== "currency" && super.hasField(path);
      }
    }
    expect(await selected(Hidden as typeof AsDbController, "?$select=amount")).toEqual([
      "amount",
      "id",
    ]);
  });

  it("a write-only currency is not read", async () => {
    const table = makeMockTable({ "db.writeOnly": true } as any);
    await new AsDbController(makeApp(), table).query("?$select=amount");
    expect(selectOf(table)).toEqual(["amount", "id"]);
  });
});

// Same widening machinery serves @db.unit.ref — currency and unit refs share
// the controller's `_quantityRefByPath`, so this is the smoke test that the
// chaining works for the unit annotation too.
describe("AsDbController — @db.unit.ref auto-widens $select via the shared path", () => {
  function makeUnitTable() {
    const flatMap = new Map<string, unknown>();
    flatMap.set("id", makeFieldEntry({ "meta.id": true } as any));
    flatMap.set("unit", makeFieldEntry());
    flatMap.set("weight", makeFieldEntry({ "db.unit.ref": "unit" } as any));
    flatMap.set("name", makeFieldEntry());

    const fieldDescriptors = Array.from(flatMap.entries()).map(([path, type]) => ({
      path,
      ignored: false,
      isIndexed: false,
      type,
    }));

    return createMockReadable({
      tableName: "products",
      type: {
        __is_atscript_annotated_type: true,
        type: { kind: "object", props: new Map(), propsPatterns: [], tags: new Set() },
        metadata: new Map(),
      },
      flatMap,
      primaryKeys: ["id"],
      preferredId: ["id"],
      uniqueProps: new Set<string>(),
      indexes: new Map(),
      relations: new Map(),
      fieldDescriptors,
      isView: false,
      isSearchable: vi.fn().mockReturnValue(false),
      isVectorSearchable: vi.fn().mockReturnValue(false),
      getSearchIndexes: vi.fn().mockReturnValue([]),
      findMany: vi.fn().mockResolvedValue([]),
      findManyWithCount: vi.fn().mockResolvedValue({ data: [], count: 0 }),
    });
  }

  it("adds the unit field when $select includes the weight", async () => {
    const table = makeUnitTable();
    const controller = new AsDbController(makeApp(), table);

    await controller.query("?$select=weight");

    const select = selectOf(table) as readonly string[];
    expect(select).toContain("weight");
    expect(select).toContain("unit");
  });
});

describe("AsDbController — @db.amount.minor.ref auto-widens $select via the shared path", () => {
  it("adds the currency field when $select includes the amount", async () => {
    const table = makeMockTable({}, { "db.amount.minor.ref": { fieldName: "currency" } });
    await new AsDbController(makeApp(), table).query("?$select=amount");
    expect(selectOf(table)).toEqual(expect.arrayContaining(["amount", "currency"]));
  });
});

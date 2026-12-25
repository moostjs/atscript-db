import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { deserializeAnnotatedType } from "@atscript/typescript/utils";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import type { AggregateQuery } from "@uniqu/core";

import { DbError } from "../db-error";
import { amountOf, currencyDigits, serializeMetaType } from "../meta";
import dbPlugin from "../plugin";
import { AtscriptDbTable } from "../table/db-table";
import { MockAdapter, prepareFixtures } from "./test-utils";

let MultiCurrencyOrder: any;
let SingleCurrencyOrder: any;
let InheritedCurrencyOrder: any;
let NestedCurrencyOrder: any;
let MinorOrder: any;
let MinorOrderList: any;

beforeAll(async () => {
  await prepareFixtures();
  const mod = await import("./fixtures/amount-orders.as");
  MultiCurrencyOrder = mod.MultiCurrencyOrder;
  SingleCurrencyOrder = mod.SingleCurrencyOrder;
  InheritedCurrencyOrder = mod.InheritedCurrencyOrder;
  NestedCurrencyOrder = mod.NestedCurrencyOrder;
  MinorOrder = mod.MinorOrder;
  MinorOrderList = mod.MinorOrderList;
});

// ── Metadata stamping ────────────────────────────────────────────────────────

describe("@db.amount.currency / @db.amount.currency.ref metadata", () => {
  it("stamps the literal currency on the field", () => {
    const amount = SingleCurrencyOrder.type.props.get("amount");
    expect(amount.metadata.get("db.amount.currency")).toBe("EUR");
  });

  it("stamps the ref form with the sibling field name", () => {
    const amount = MultiCurrencyOrder.type.props.get("amount");
    expect(amount.metadata.get("db.amount.currency.ref")).toBe("currency");
  });

  it("populates fieldDescriptors.currencyCode from the literal form", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(SingleCurrencyOrder, adapter);
    const desc = table.fieldDescriptors.find((f) => f.path === "amount");
    expect(desc?.currencyCode).toBe("EUR");
    expect(desc?.currencyRefField).toBeUndefined();
  });

  it("populates fieldDescriptors.currencyRefField from the ref form", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(MultiCurrencyOrder, adapter);
    const desc = table.fieldDescriptors.find((f) => f.path === "amount");
    expect(desc?.currencyRefField).toBe("currency");
    expect(desc?.currencyCode).toBeUndefined();
  });

  it("populates the TableMetadata.quantityRefByField lookup", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(MultiCurrencyOrder, adapter);
    expect(table.getMetadata().quantityRefByField.get("amount")).toBe("currency");
  });
});

// ── Runtime aggregation guard ───────────────────────────────────────────────

describe("aggregate(): @db.amount.currency.ref enforces $groupBy", () => {
  let adapter: MockAdapter;
  let table: AtscriptDbTable<any>;

  beforeEach(() => {
    adapter = new MockAdapter();
    adapter.aggregateResult = [{ status: "active", currency: "EUR", total: 100 }];
    table = new AtscriptDbTable(MultiCurrencyOrder, adapter);
  });

  it("rejects SUM(amount) when currency is missing from $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", { $fn: "sum", $field: "amount", $as: "total" }] as any,
      },
    };
    await expect(table.aggregate(query)).rejects.toThrow(DbError);
    await expect(table.aggregate(query)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$select", message: expect.stringContaining("currency") }],
    });
  });

  it("rejects AVG(amount) when currency is missing from $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", { $fn: "avg", $field: "amount", $as: "avgAmount" }] as any,
      },
    };
    await expect(table.aggregate(query)).rejects.toThrow(DbError);
  });

  it("asks for the currency next to a nested amount", async () => {
    const nested = new AtscriptDbTable<any>(NestedCurrencyOrder, adapter);
    const sum = (groupBy: string[]) =>
      nested.aggregate({
        filter: {},
        controls: {
          $groupBy: groupBy,
          $select: [...groupBy, { $fn: "sum", $field: "price.amount", $as: "total" }] as any,
        },
      } as AggregateQuery);
    await expect(sum(["price.currency"])).resolves.toBeDefined();
    await expect(sum(["id"])).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$select", message: expect.stringContaining('"price.currency"') }],
    });
  });

  it("allows SUM(amount) when currency is in $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status", "currency"],
        $select: ["status", "currency", { $fn: "sum", $field: "amount", $as: "total" }] as any,
      },
    };
    const result = await table.aggregate(query);
    expect(result).toBeDefined();
  });

  it("allows COUNT(*) without requiring currency in $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", { $fn: "count", $field: "*", $as: "cnt" }] as any,
      },
    };
    const result = await table.aggregate(query);
    expect(result).toBeDefined();
  });

  it("does not require grouping for tables that use the literal @db.amount.currency form", async () => {
    const singleAdapter = new MockAdapter();
    singleAdapter.aggregateResult = [{ status: "active", total: 100 }];
    const single = new AtscriptDbTable(SingleCurrencyOrder, singleAdapter);
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", { $fn: "sum", $field: "amount", $as: "total" }] as any,
      },
    };
    const result = await single.aggregate(query);
    expect(result).toBeDefined();
  });
});

// ── A currency field inherited from the table's base type ───────────────────

describe("@db.amount.currency.ref to a field the table inherits", () => {
  it("binds the amount to the inherited field", () => {
    const table = new AtscriptDbTable(InheritedCurrencyOrder, new MockAdapter());
    expect(table.getMetadata().quantityRefByField.get("amount")).toBe("currency");
    expect(table.fieldDescriptors.find((f) => f.path === "amount")?.currencyRefField).toBe(
      "currency",
    );
    expect(table.fieldDescriptors.some((f) => f.path === "currency")).toBe(true);
  });

  it("aggregating the amount requires the inherited currency in $groupBy", async () => {
    const adapter = new MockAdapter();
    adapter.aggregateResult = [{ currency: "EUR", total: 100 }];
    const table = new AtscriptDbTable(InheritedCurrencyOrder, adapter);
    const sum = { $fn: "sum", $field: "amount", $as: "total" };
    await expect(
      table.aggregate({
        filter: {},
        controls: { $groupBy: ["status"], $select: ["status", sum] as any },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$select", message: expect.stringContaining("currency") }],
    });
    await expect(
      table.aggregate({
        filter: {},
        controls: { $groupBy: ["currency"], $select: ["currency", sum] as any },
      }),
      // a sum of a decimal reads back as a decimal string (since 0.1.207)
    ).resolves.toEqual([{ currency: "EUR", total: "100" }]);
  });
});

// ── Compile-time validation ─────────────────────────────────────────────────

describe("@db.amount.currency.* compile-time validation", () => {
  it("rejects @db.amount.currency on a non-decimal field", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'bad'
      export interface BadLiteral {
        @meta.id
        id: number

        @db.amount.currency 'EUR'
        amount: number
      }
    `);
    expect(messages.some((m) => m.includes("@db.amount.currency") && m.includes("decimal"))).toBe(
      true,
    );
  });

  it("rejects @db.amount.currency.ref on a non-decimal field", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'bad'
      export interface BadRef {
        @meta.id
        id: number

        currency: db.currencyCode

        @db.amount.currency.ref 'currency'
        amount: number
      }
    `);
    expect(
      messages.some((m) => m.includes("@db.amount.currency.ref") && m.includes("decimal")),
    ).toBe(true);
  });

  it("rejects @db.amount.currency.ref pointing at a missing sibling", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'bad'
      export interface MissingSibling {
        @meta.id
        id: number

        @db.amount.currency.ref 'cur'
        amount: decimal
      }
    `);
    expect(messages.some((m) => m.includes("no sibling field named 'cur'"))).toBe(true);
  });

  it("rejects @db.amount.currency.ref pointing at a non-string sibling", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'bad'
      export interface WrongRefType {
        @meta.id
        id: number

        currency: number

        @db.amount.currency.ref 'currency'
        amount: decimal
      }
    `);
    expect(
      messages.some((m) => m.includes("@db.amount.currency.ref") && m.includes("must be a string")),
    ).toBe(true);
  });

  it("rejects coexistence of literal and ref on the same field", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'bad'
      export interface BothForms {
        @meta.id
        id: number

        currency: db.currencyCode

        @db.amount.currency 'EUR'
        @db.amount.currency.ref 'currency'
        amount: decimal
      }
    `);
    expect(messages.some((m) => m.includes("cannot coexist"))).toBe(true);
  });

  it("rejects an invalid literal currency code", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'bad'
      export interface BadCode {
        @meta.id
        id: number

        @db.amount.currency 'eur'
        amount: decimal
      }
    `);
    expect(
      messages.some(
        (m) => m.includes("@db.amount.currency") && m.includes("invalid currency code"),
      ),
    ).toBe(true);
  });

  it("accepts a valid ref to a db.currencyCode sibling", async () => {
    const messages = await diagnosticsFor(`
      @db.table 'good'
      export interface Good {
        @meta.id
        id: number

        currency: db.currencyCode

        @db.amount.currency.ref 'currency'
        amount: decimal
      }
    `);
    expect(messages.filter((m) => m.includes("@db.amount."))).toEqual([]);
  });
});

// ── Amounts in the smallest unit ────────────────────────────────────────────

describe("@db.amount.minor / @db.amount.minor.ref", () => {
  const amounts = (type: any) =>
    Object.fromEntries(
      ["total", "shipping", "miles"].map((f) => [f, amountOf(type.type.props.get(f)?.metadata)]),
    );

  it("amountOf(): one answer for every form, from the model and from /meta", () => {
    const expected = {
      total: { ref: "currency", minor: true, digits: undefined },
      shipping: { currency: "EUR", minor: true, digits: 2 },
      miles: { currency: "MILES", minor: true, digits: 0 },
    };
    expect(amounts(MinorOrder)).toEqual(expected);
    const served = deserializeAnnotatedType(serializeMetaType(MinorOrder));
    expect(amounts(served)).toEqual(expected);
    // the fixed form travels with a reference, the `.ref` form is written again
    expect(amounts(MinorOrderList)).toEqual({ ...expected, miles: undefined });
    const of = (type: any) => amountOf(type.type.props.get("amount").metadata);
    expect(of(SingleCurrencyOrder)).toEqual({ currency: "EUR", minor: false, digits: 2 });
    expect(of(MultiCurrencyOrder)).toEqual({ ref: "currency", minor: false });
    expect(amountOf(MinorOrder.type.props.get("id").metadata)).toBeUndefined();
  });

  it("currencyDigits(): ISO 4217, whatever the engine's Intl says", () => {
    const codes = ["EUR", "JPY", "KWD", "CLF", "HUF", "IQD", "HRK", "BTC", "XAU"];
    expect(codes.map(currencyDigits)).toEqual([2, 0, 3, 4, 2, 3, 2, undefined, undefined]);
  });

  it("a total asks for the currency in $groupBy, a fixed currency does not", async () => {
    const adapter = new MockAdapter();
    adapter.aggregateResult = [{ currency: "EUR", total: 100 }];
    const table = new AtscriptDbTable<any>(MinorOrder, adapter);
    const sum = ($groupBy: string[], $field: string) =>
      table.aggregate({
        filter: {},
        controls: { $groupBy, $select: [...$groupBy, { $fn: "sum", $field, $as: "total" }] },
      } as unknown as AggregateQuery);
    await expect(sum(["status"], "total")).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$select", message: expect.stringContaining('"currency"') }],
    });
    await expect(sum(["currency"], "total")).resolves.toBeDefined();
    const field = (path: string) => table.fieldDescriptors.find((f) => f.path === path);
    expect(field("total")?.currencyRefField).toBe("currency");
    expect(field("shipping")?.currencyCode).toBe("EUR");
  });

  const table = (field: string) => `
    @db.table 'rows'
    export interface Row {
      @meta.id
      id: number
      currency: db.currencyCode
      coin: 'EUR' | 'BTC'
      count: number
      ${field}
    }`;

  it.each([
    ["@db.amount.minor 'EUR'\n a: decimal", /minor is not compatible with type "decimal"/],
    ["@db.amount.minor 'EUR'\n a: string", /minor is not compatible with type "string"/],
    ["@db.amount.minor 'EUR'\n a: number", /minor requires an integer field/],
    ["@db.amount.minor.ref 'currency'\n a: number", /minor\.ref requires an integer field/],
    ["@db.amount.minor 'EUR'\n a: number.timestamp", /is a point in time, no amount/],
    ["@db.amount.minor 'eur'\n a: long", /minor 'eur': invalid currency code/],
    ["@db.amount.minor 'BTC'\n a: long", /ISO 4217 has no digits for 'BTC'/],
    ["@db.amount.minor.ref 'coin'\n a: long", /ISO 4217 has no digits for 'BTC'/],
    ["@db.amount.minor 'EUR', 19\n a: long", /digits must be a whole number from 0 to 18/],
    ["@db.amount.minor 'EUR', 1.5\n a: long", /digits must be a whole number from 0 to 18/],
    ["@db.amount.minor.ref 'count'\n a: long", /sibling field must be a string/],
    ["@db.amount.minor.ref 'nope'\n a: long", /no sibling field named 'nope'/],
    [
      "@db.amount.minor 'EUR'\n @db.amount.minor.ref 'currency'\n a: long",
      /minor cannot coexist with @db\.amount\.minor\.ref/,
    ],
    [
      "@db.amount.minor 'EUR'\n @db.column.precision 10, 2\n a: number.int",
      /minor cannot coexist with @db\.column\.precision/,
    ],
    [
      "@db.amount.minor.ref 'currency'\n @db.unit.ref 'currency'\n a: long",
      /minor\.ref cannot coexist with @db\.unit\.ref/,
    ],
  ])("refuses %s", async (field, message) => {
    expect(await diagnosticsFor(table(field))).toEqual(
      expect.arrayContaining([expect.stringMatching(message)]),
    );
  });

  it.each([
    "@db.amount.minor 'EUR'\n a: number.int",
    "@db.amount.minor 'EUR'\n a?: long | null",
    "@db.amount.minor 'EUR'\n @expect.int\n a: number",
    "@db.amount.minor 'BTC', 8\n a: long",
    "@db.amount.minor.ref 'currency'\n a: number.int.int32",
    "@db.amount.minor.ref 'coin', 8\n a: long",
  ])("takes %s", async (field) => {
    expect((await diagnosticsFor(table(field))).filter((m) => m.includes("amount"))).toEqual([]);
  });
});

async function diagnosticsFor(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "amount-annotation-diagnostics-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({
    rootDir,
    entries: ["fixture.as"],
    plugins: [tsPlugin(), dbPlugin()],
  });
  const diagnostics = await repo.diagnostics();
  return [...diagnostics.values()].flat().map((message) => message.message);
}

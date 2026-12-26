import { describe, it, expect, vi } from "vite-plus/test";
import { HttpError } from "@moostjs/event-http";

import { AsDbController } from "../as-db.controller";

/**
 * A query string the `@uniqu/url` grammar cannot lex (a trailing `-` in a
 * value, `?name=json-`) is the client's fault: since 0.1.128 every read
 * endpoint answers 400 with the validation envelope instead of a 500, at the
 * single place the query string is parsed (`parseUrlOr400`).
 */

function makeEntry(kind: "" | "object") {
  return {
    __is_atscript_annotated_type: true,
    type: { kind, designType: kind === "object" ? undefined : "string", tags: new Set() },
    metadata: new Map(),
  } as any;
}

function makeMockTable() {
  const flatMap = new Map<string, unknown>([
    ["", makeEntry("object")],
    ["id", makeEntry("")],
    ["name", makeEntry("")],
  ]);
  return {
    tableName: "items",
    type: {
      __is_atscript_annotated_type: true,
      type: { kind: "object", props: new Map(), propsPatterns: [], tags: new Set() },
      metadata: new Map(),
    },
    flatMap,
    navFields: new Set<string>(),
    primaryKeys: ["id"],
    preferredId: ["id"],
    identifications: [{ fields: ["id"], source: "primaryKey" }],
    uniqueProps: new Set<string>(),
    indexes: new Map(),
    relations: new Map(),
    fieldDescriptors: [
      { path: "id", ignored: false, isIndexed: true, storage: "column", designType: "number" },
      { path: "name", ignored: false, isIndexed: false, storage: "column", designType: "string" },
    ],
    isView: false,
    isSearchable: vi.fn().mockReturnValue(false),
    isVectorSearchable: vi.fn().mockReturnValue(false),
    isGeoSearchable: vi.fn().mockReturnValue(false),
    calendarBucketUnits: vi.fn().mockReturnValue(new Set()),
    aggregateFns: vi.fn().mockReturnValue(new Set(["count"])),
    supportsAggregateExpressions: vi.fn().mockReturnValue(false),
    dimensions: [],
    measures: [],
    canFilterField: vi.fn().mockReturnValue(true),
    canSortField: vi.fn().mockReturnValue(true),
    getSearchIndexes: vi.fn().mockReturnValue([]),
    resolveIdFilter: vi.fn((id: unknown) => ({ id })),
    findMany: vi.fn().mockResolvedValue([]),
    findManyWithCount: vi.fn().mockResolvedValue({ data: [], count: 0 }),
    findOne: vi.fn().mockResolvedValue({ id: 1 }),
    count: vi.fn().mockResolvedValue(0),
    aggregate: vi.fn().mockResolvedValue([]),
  } as any;
}

function makeApp() {
  return {
    getLogger: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      log: vi.fn(),
      debug: vi.fn(),
    }),
  } as any;
}

async function expect400Envelope(p: Promise<unknown>): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  const body = (err as HttpError).body as unknown as {
    statusCode: number;
    message: string;
    errors: Array<{ path: string; message: string }>;
  };
  expect(body.statusCode).toBe(400);
  expect(body.message).toMatch(/^Malformed query string: /);
  expect(body.message).toContain("Unexpected char '-'");
  expect(body.errors).toEqual([{ path: "", message: body.message, code: "INVALID_QUERY" }]);
}

describe("malformed query string → 400 envelope on every read endpoint", () => {
  it("/query, /pages: a value that fails to lex (trailing hyphen) never reaches the readable", async () => {
    const table = makeMockTable();
    const ctrl = new AsDbController(makeApp(), table);
    await expect400Envelope(ctrl.query("/query?name=json-"));
    await expect400Envelope(ctrl.pages("/pages?$size=5&name=json-"));
    expect(table.findMany).not.toHaveBeenCalled();
    expect(table.findManyWithCount).not.toHaveBeenCalled();
  });

  it("/one/:id and /one (composite): a control that fails to lex is a 400 too", async () => {
    const table = makeMockTable();
    const ctrl = new AsDbController(makeApp(), table);
    await expect400Envelope(ctrl.getOne("1", "/one/1?$with=owner(name=a-)"));
    await expect400Envelope(ctrl.getOneComposite({ id: "1" }, "/one?id=1&$with=owner(name=a-)"));
    expect(table.findOne).not.toHaveBeenCalled();
  });

  it("a hyphenated word parses unquoted (since 0.1.147) and quoted alike", async () => {
    const table = makeMockTable();
    const ctrl = new AsDbController(makeApp(), table);
    for (const url of ["/query?name='json-w1'", "/query?name=json-w1"]) {
      expect(await ctrl.query(url)).toEqual([]);
    }
    expect(table.findMany).toHaveBeenCalledTimes(2);
    for (const [query] of table.findMany.mock.calls as Array<[{ filter: unknown }]>) {
      expect(query.filter).toEqual({ name: "json-w1" });
    }
  });
});

describe("locking reads are never reachable from a URL (since 0.1.162)", () => {
  it("lock / wait in a query string are a 400 (unknown field / control) — the readable is never called", async () => {
    const table = makeMockTable();
    const ctrl = new AsDbController(makeApp(), table);
    const results = [
      await ctrl.query("/query?lock=update&wait=nowait").catch((e: unknown) => e),
      await ctrl.query("/query?$lock=update").catch((e: unknown) => e),
      await ctrl.query("/query?$wait=skipLocked").catch((e: unknown) => e),
      await ctrl.getOne("1", "/one/1?$lock=update").catch((e: unknown) => e),
    ];
    for (const result of results) {
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(400);
    }
    expect(table.findMany).not.toHaveBeenCalled();
    expect(table.findOne).not.toHaveBeenCalled();
  });
});

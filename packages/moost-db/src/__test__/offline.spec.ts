/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { createAdapter } from "@atscript/db-memory";
import { clearGlobalWooks, Controller, getMoostInfact, Inherit, Moost } from "moost";
import { useHeaders } from "@wooksjs/event-http";

import { AsDbController } from "../as-db.controller";
import { AsJsonValueHelpController } from "../as-json-value-help.controller";
import { TableController } from "../decorators";
import { offlineOf } from "../offline";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// `@db.http.offline`: the server says with each answer whether its rows may be
// kept on the device, and whom it is for. Tables without the annotation answer
// as if the feature was not there.

let http: THttpSend;
let named: THttpSend;
let models: typeof import("./fixtures/offline.as");

const ROWS = "atscript-offline";
const OWNER = "atscript-offline-owner";

beforeAll(async () => {
  getMoostInfact()._cleanup();
  await prepareFixtures();
  models = await import("./fixtures/offline.as");
  const space = () => {
    const db = createAdapter();
    return [
      db.getTable(models.OffProduct),
      db.getTable(models.OffCustomer),
      db.getTable(models.OffOrder),
      db.getTable(models.OffTag),
      db.getTable(models.OffOrderTag),
    ] as any[];
  };
  const fill = async ([products, customers, orders]: any[]) => {
    await products.insertOne({ id: 1, name: "Tea", price: 3 });
    await customers.insertOne({ id: 1, name: "Ada" });
    await orders.insertOne({ id: 1, status: "new", productId: 1, customerId: 1 });
  };

  const boot = async (Base: typeof AsDbController) => {
    clearGlobalWooks();
    const tables = space();
    await fill(tables);
    const [products, customers, orders] = tables;
    @TableController(products, "products")
    class Products extends Base {}
    @TableController(customers, "customers")
    class Customers extends Base {}
    @TableController(orders, "orders")
    class Orders extends Base {}
    @Controller("countries")
    @Inherit()
    class Countries extends AsJsonValueHelpController {
      constructor(app: Moost) {
        super(models.OffCountry as any, [{ code: "nl", name: "Netherlands" }] as any, app);
      }
    }
    return bootHttp(Products, Customers, Orders, Countries);
  };
  http = await boot(AsDbController);
  @Inherit()
  class Named extends AsDbController {
    protected override async offlineOwner() {
      return useHeaders()["x-user"] as string | undefined;
    }
  }
  named = await boot(Named as typeof AsDbController);
});

const headersOf = async (path: string, send = http, headers?: Record<string, string>) =>
  (await send("GET", path, undefined, headers)).headers;

describe("the mark on an answer", () => {
  it.each([
    "/products/query",
    "/products/query?$select=id",
    "/products/query?$select=sum(price):total",
    "/products/pages?$size=1",
    "/products/one/1",
    "/products/one?id=1",
  ])("%s may be kept", async (path) => {
    expect((await headersOf(path))[ROWS]).toBe("all");
  });

  it("the same for a query sent by POST", async () => {
    const res = await http("POST", "/products/query", { q: "price>1" });
    expect(res.status).toBe(200);
    expect(res.headers[ROWS]).toBe("all");
  });

  it("without an argument it is the rows seen", async () => {
    expect((await headersOf("/orders/query"))[ROWS]).toBe("seen");
  });

  // Why: rows of a table without the annotation must not come onto the device in another one's answer
  it("$with needs the annotation on every table, the one between two tables too", async () => {
    expect((await headersOf("/orders/query?$with=product"))[ROWS]).toBe("seen");
    expect((await headersOf("/orders/query?$with=customer"))[ROWS]).toBeUndefined();
    expect((await headersOf("/orders/pages?$with=product,customer"))[ROWS]).toBeUndefined();
    expect((await headersOf("/orders/one/1?$with=customer"))[ROWS]).toBeUndefined();
    expect((await headersOf("/orders/query?$with=tags"))[ROWS]).toBeUndefined();
  });

  // Why: a client loads a whole table with it, and keeps it only if no row is missing
  it.each(["products", "countries"])("%s: rows and their count in one answer", async (path) => {
    const { body, headers } = await http("GET", `/${path}/pages?$page=1&$size=5000`);
    expect(headers[ROWS]).toBe("all");
    expect(body).toMatchObject({ count: 1, data: [expect.anything()] });
  });

  it("a value help with the annotation has it", async () => {
    for (const path of ["query", "pages", "one/nl"]) {
      expect((await headersOf(`/countries/${path}`))[ROWS]).toBe("all");
    }
  });

  it("a table without the annotation has no new header", async () => {
    for (const send of [http, named]) {
      const headers = await headersOf("/customers/query", send, { "x-user": "u1" });
      expect(Object.keys(headers).filter((name) => name.startsWith("atscript"))).toEqual([]);
    }
  });

  it("neither has a write, nor /meta/actions", async () => {
    const res = await http("PATCH", "/products", { id: 1, price: 4 });
    expect(res.status).toBe(200);
    expect(res.headers[ROWS]).toBeUndefined();
    expect((await headersOf("/products/meta/actions/1"))[ROWS]).toBeUndefined();
  });
});

describe("whom the answer is for", () => {
  it("nobody by default", async () => {
    expect((await headersOf("/products/query"))[OWNER]).toBeUndefined();
    expect((await headersOf("/products/meta"))[OWNER]).toBeUndefined();
  });

  it("a hash of offlineOwner(), on /meta of every table and on rows that may be kept", async () => {
    const as = (user: string, path: string) => headersOf(path, named, { "x-user": user });
    const owner = (await as("u1", "/products/query"))[OWNER]!;
    expect(owner).toMatch(/^[\w-]{22}$/);
    expect(owner).not.toContain("u1");
    expect((await as("u1", "/customers/meta"))[OWNER]).toBe(owner);
    expect((await as("u1", "/orders/one/1"))[OWNER]).toBe(owner);
    expect((await as("u2", "/orders/one/1"))[OWNER]).not.toBe(owner);
    expect((await headersOf("/products/query", named))[OWNER]).toBeUndefined();
  });

  it("also with a 304 of /meta", async () => {
    const first = await headersOf("/products/meta", named, { "x-user": "u1" });
    const again = await named("GET", "/products/meta", undefined, {
      "x-user": "u2",
      "if-none-match": first.etag!,
    });
    expect(again.status).toBe(304);
    expect(again.headers[OWNER]).toMatch(/^[\w-]{22}$/);
    expect(again.headers[OWNER]).not.toBe(first[OWNER]);
  });
});

describe("/meta", () => {
  const metaOf = async (path: string) => (await http("GET", `${path}/meta`)).body;

  it("names what may be kept, and nothing for a table without the annotation", async () => {
    expect((await metaOf("/products")).offline).toBe("all");
    expect((await metaOf("/orders")).offline).toBe("seen");
    expect((await metaOf("/countries")).offline).toBe("all");
    const customers = await metaOf("/customers");
    expect(customers).not.toHaveProperty("offline");
    expect(JSON.stringify(customers)).not.toContain("offline");
  });

  it("marks the fields that a search reads, only for whole tables", async () => {
    const { fields } = await metaOf("/products");
    expect(Object.keys(fields).filter((path) => fields[path].searchable)).toEqual(["name"]);
    expect((await metaOf("/countries")).fields.name.searchable).toBe(true);
    expect(JSON.stringify((await metaOf("/orders")).fields)).not.toContain("searchable");
  });

  it("a relation names the table it leads to, and what may be kept of it", async () => {
    const { type } = await metaOf("/orders");
    const found = JSON.stringify(type.type.props.product);
    expect(found).toContain('"db.http.offline":"all"');
    expect(found).toContain('"db.http.path":"/products"');
  });
});

describe("a model put together at run time", () => {
  // Why: the compiler refuses these, a type that never met it does not
  it("an encrypted field turns it off, a missing primary key 'all'", () => {
    const readable = (fields: object[], primaryKeys: string[]) =>
      ({
        type: { metadata: new Map([["db.http.offline", "all"]]) },
        fieldDescriptors: fields,
        primaryKeys,
      }) as any;
    expect(offlineOf(readable([{ encrypted: false }], ["id"]))).toBe("all");
    expect(offlineOf(readable([{ encrypted: true }], ["id"]))).toBeUndefined();
    expect(offlineOf(readable([], []))).toBe("seen");
  });
});

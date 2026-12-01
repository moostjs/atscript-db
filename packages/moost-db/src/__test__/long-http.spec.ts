/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { createAdapter } from "@atscript/db-memory";
import { getMoostInfact } from "moost";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

// `long` and exact `decimal` over HTTP (since 0.1.209): values are strings in
// JSON, a URL literal a double cannot hold stays exact (uniqu 0.3), ids and
// filters compare by value, and a long body value is its canonical text only.

let http: THttpSend;
const PREFIX = "longs";
const MAX = "9223372036854775807";

beforeAll(async () => {
  await prepareFixtures();
  const { LhItem } = await import("./fixtures/long-http.as");
  getMoostInfact()._cleanup();
  const items = createAdapter().getTable(LhItem);

  @TableController(items, PREFIX)
  class Items extends AsDbController {}

  http = await bootHttp(Items);
  for (const big of ["9007199254740992", "9007199254740993", MAX, "9", "10"]) {
    const res = await http("POST", `/${PREFIX}`, { big, price: "12345678901234567.89", score: 5 });
    expect(res.status, big).toBe(201);
  }
});

const bigsOf = async (qs: string) => {
  const res = await http("GET", `/${PREFIX}/query?${qs}`);
  expect(res.status, qs).toBe(200);
  return (res.body as Array<{ big: string }>).map((r) => r.big);
};

describe("long over HTTP", () => {
  // Why: Q3 + E1 — a generated long key is text in the insert result and in the row.
  it("a generated long id is text, and GET /one/<id> finds the row", async () => {
    const res = await http("POST", `/${PREFIX}`, { big: "1" });
    expect(res.body.insertedId).toBe("6");
    const one = await http("GET", `/${PREFIX}/one/6`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: "6", big: "1" });
    expect((await http("GET", `/${PREFIX}/one/${MAX}`)).status).toBe(404);
    expect((await http("GET", `/${PREFIX}/one/1.5`)).status).toBe(404);
  });

  // Why: L2 — an unquoted literal past 2^53 arrives as text, so it matches exactly (a double
  // would match its neighbour); ranges and sort compare by value.
  it("an unquoted big literal filters exactly; ranges and sort by value", async () => {
    expect(await bigsOf("big=9007199254740993")).toEqual(["9007199254740993"]);
    expect(await bigsOf("big>9&big<9007199254740993&$sort=big")).toEqual([
      "10",
      "9007199254740992",
    ]);
    expect(await bigsOf(`big{9,${MAX}}&$sort=-big`)).toEqual([MAX, "9"]);
  });

  // Why: decimals over 15 significant digits pass through untouched, and compare exactly.
  it("a decimal past 15 digits reads and filters exactly", async () => {
    const res = await http("GET", `/${PREFIX}/query?price='12345678901234567.89'&$limit=1`);
    expect(res.body[0].price).toBe("12345678901234567.89");
    expect(await bigsOf("price>'12345678901234567.88'&big=9")).toEqual(["9"]);
    expect(await bigsOf("price>'12345678901234567.89'")).toEqual([]);
  });

  // Why: E3 — a quoted or too-long numeric literal on a number field is still a number filter.
  it("a numeric string on a number field filters as a number", async () => {
    expect(await bigsOf("score='5'&big=9")).toEqual(["9"]);
    expect(await bigsOf("score=12345678901234567&big=9")).toEqual([]);
  });

  // Why: the guard refuses what is no int64 with one 400 naming the field.
  it("a filter value that is no int64 is a 400", async () => {
    const res = await http("GET", `/${PREFIX}/query?big=1.5`);
    expect(res.status).toBe(400);
    expect(res.body.errors[0].path).toBe("big");
    expect(res.body.errors[0].message).toContain("a 64-bit integer");
  });

  // Why: Q2 — a long in a body is canonical integer text only (a JSON number is refused).
  it("a write takes canonical long text only", async () => {
    for (const big of [5, "+5", "007", "1.5", "9223372036854775808"]) {
      const res = await http("POST", `/${PREFIX}`, { big });
      expect(res.status, String(big)).toBe(400);
    }
  });

  // Why: /meta serves the long field as an ordinary writable field (no readOnly).
  it("/meta lists a long field like any other", async () => {
    const meta = (await http("GET", `/${PREFIX}/meta`)).body;
    expect(meta.fields.big).toMatchObject({ sortable: true, filterable: true });
    expect(meta.fields.big.readOnly).toBeUndefined();
    expect(meta.type.type.props.big.type.designType).toBe("long");
  });
});

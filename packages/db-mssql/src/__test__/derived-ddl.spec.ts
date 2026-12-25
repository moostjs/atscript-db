import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TDbFieldMeta } from "@atscript/db";

import { createIndexSql, indexFilterDefinition } from "../ddl";
import { mssqlJsonExtract } from "../dialect";
import { derivedColumnSql } from "../sync/derived";
import { bindTable, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/derived.as");
});

/** A derived field over `doc` at `path`. */
const derived = (type: "string" | "number" | "boolean", path: string[]): TDbFieldMeta =>
  ({
    path: "d",
    physicalName: "d",
    designType: type,
    optional: true,
    isPrimaryKey: false,
    ignored: false,
    storage: "column",
    derived: { sourcePath: `doc.${path.join(".")}`, sourceColumn: "doc", jsonPath: path, type },
    type: { type: { tags: new Set() }, metadata: new Map() },
  }) as unknown as TDbFieldMeta;

describe("derived columns", () => {
  it("reads a JSON leaf laxly, typed by the leaf", () => {
    expect(mssqlJsonExtract(`"doc"`, ["a", "b"], "string")).toBe(`JSON_VALUE("doc", N'$."a"."b"')`);
    expect(mssqlJsonExtract(`"doc"`, ["n"], "number")).toBe(
      `TRY_CAST(JSON_VALUE("doc", N'$."n"') AS FLOAT)`,
    );
    expect(mssqlJsonExtract(`"doc"`, ["v"], "boolean")).toBe(
      `CASE JSON_VALUE("doc", N'$."v"') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END`,
    );
  });

  it("is a persisted computed column of exactly the mapped type", () => {
    expect(derivedColumnSql(derived("string", ["c", "id"]), "NVARCHAR(255)")).toBe(
      `"d" AS (TRY_CAST(JSON_VALUE("doc", N'$."c"."id"') AS NVARCHAR(255))) PERSISTED`,
    );
    expect(derivedColumnSql(derived("number", ["n"]), "INT")).toBe(
      `"d" AS (TRY_CAST(TRY_CAST(JSON_VALUE("doc", N'$."n"') AS FLOAT) AS INT)) PERSISTED`,
    );
    expect(derivedColumnSql(derived("boolean", ["v"]), "BIT")).toBe(
      `"d" AS (TRY_CAST(CASE JSON_VALUE("doc", N'$."v"') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END AS BIT)) PERSISTED`,
    );
  });

  it("quotes path keys in the literal", () => {
    expect(derivedColumnSql(derived("string", ["it's", "a b"]), "NVARCHAR(255)")).toContain(
      `JSON_VALUE("doc", N'$."it''s"."a b"')`,
    );
  });

  it("renders the computed columns in CREATE TABLE, with no NULL / NOT NULL or default", async () => {
    const { driver, table } = bindTable(fx.DvOrder);
    await table.ensureTable();
    const create = driver.calls.map((c) => c.sql).find((s) => s.includes("CREATE TABLE"))!;
    expect(create).toContain(
      `"customerId" AS (TRY_CAST(JSON_VALUE("payload", N'$."customer"."id"') AS NVARCHAR(255))) PERSISTED`,
    );
    expect(create).toContain(
      `"vip" AS (TRY_CAST(CASE JSON_VALUE("payload", N'$."customer"."vip"') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END AS BIT)) PERSISTED`,
    );
    expect(create).toContain(
      `"amount" AS (TRY_CAST(TRY_CAST(JSON_VALUE("payload", N'$."total"') AS FLOAT) AS FLOAT)) PERSISTED`,
    );
    expect(create).toContain(
      `"region_code" AS (TRY_CAST(JSON_VALUE("meta_json", N'$."region"') AS NVARCHAR(255))) PERSISTED`,
    );
    expect(create).toContain(
      `"tier" AS (TRY_CAST(JSON_VALUE("payload", N'$."customer"."tier"') AS NVARCHAR(255)) COLLATE Latin1_General_100_CI_AS_SC) PERSISTED`,
    );
    expect(create).not.toMatch(/PERSISTED (NULL|NOT NULL|CONSTRAINT)/);
  });

  it("never filters a unique index on an optional derived member (rule 20)", () => {
    const { table } = bindTable(fx.DvOrder);
    const index = [...table.indexes.values()].find((i: any) => i.type === "unique")!;
    const derivedSet = new Set(["customerId", "vip", "amount", "region_code", "tier"]);
    expect(indexFilterDefinition(index, derivedSet)).toBe("");
    expect(createIndexSql(`"dv_orders"`, index, index.key, derivedSet)).toBe(
      `CREATE UNIQUE INDEX "${index.key}" ON "dv_orders" ("region_code")`,
    );
  });

  it("never names a computed column in an insert", async () => {
    const { driver, table } = bindTable(fx.DvOrder);
    await table.insertOne({
      id: 1,
      status: "new",
      payload: { customer: { id: "c", vip: true }, total: 1 },
    });
    const insert = driver.calls.find((c) => c.sql.startsWith("INSERT"))!.sql;
    expect(insert).toContain(`"payload"`);
    for (const col of ["customerId", "vip", "amount", "region_code", "tier"]) {
      expect(insert).not.toContain(`"${col}"`);
    }
  });
});

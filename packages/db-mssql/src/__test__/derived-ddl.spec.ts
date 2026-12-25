import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TDbFieldMeta } from "@atscript/db";

import { createIndexSql, indexFilterDefinition } from "../ddl";
import { ddlDialect, mssqlDialect, mssqlJsonExtract } from "../dialect";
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

/** `derivedColumnSql` of `field` in a table that maps it to `sqlType`, read lax. */
const columnSql = (field: TDbFieldMeta, sqlType: string): string =>
  derivedColumnSql(field, { typeMapper: () => sqlType, dialect: mssqlDialect });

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

  // WHY: rule 23 — on 2025 / Azure SQL a leaf of another JSON type reads NULL, as on the other
  // databases ("5" is no number); JSON_QUERY's array wrapper tells the type, `[-0-9]` a number.
  it("reads a JSON leaf by its JSON type when typed", () => {
    const at = `N'$."a"'`;
    const json = `JSON_QUERY("doc", ${at} WITH ARRAY WRAPPER)`;
    expect(mssqlJsonExtract(`"doc"`, ["a"], "string", true)).toBe(
      `CASE WHEN LEFT(${json}, 2) = N'["' THEN JSON_VALUE("doc", ${at}) END`,
    );
    expect(mssqlJsonExtract(`"doc"`, ["a"], "number", true)).toBe(
      `CASE WHEN SUBSTRING(${json}, 2, 1) LIKE N'[-0-9]' THEN TRY_CAST(JSON_VALUE("doc", ${at}) AS FLOAT) END`,
    );
    expect(mssqlJsonExtract(`"doc"`, ["a"], "boolean", true)).toBe(
      `CASE ${json} WHEN N'[true]' THEN CAST(1 AS BIT) WHEN N'[false]' THEN CAST(0 AS BIT) END`,
    );
    // a primitive JSON root: the value as the one item of an array
    expect(mssqlJsonExtract(`"lvl"`, [], "number", true)).toBe(
      `CASE WHEN SUBSTRING(JSON_QUERY(N'[' + "lvl" + N']', N'$[0]' WITH ARRAY WRAPPER), 2, 1) LIKE N'[-0-9]' THEN TRY_CAST(JSON_VALUE(N'[' + "lvl" + N']', N'$[0]') AS FLOAT) END`,
    );
  });

  it("is typed from compatibility level 170 on, lax below and while unknown", () => {
    const typed = ddlDialect({ compatibilityLevel: 170 });
    expect(typed.jsonExtract!(`"doc"`, ["a"], "boolean")).toBe(
      mssqlJsonExtract(`"doc"`, ["a"], "boolean", true),
    );
    expect(ddlDialect({ compatibilityLevel: 180 })).toBe(typed);
    expect(ddlDialect({ compatibilityLevel: 160 })).toBe(mssqlDialect);
    expect(ddlDialect(undefined)).toBe(mssqlDialect);
  });

  it("is a persisted computed column of exactly the mapped type", () => {
    expect(columnSql(derived("string", ["c", "id"]), "NVARCHAR(4000)")).toBe(
      `"d" AS (TRY_CAST(JSON_VALUE("doc", N'$."c"."id"') AS NVARCHAR(4000))) PERSISTED`,
    );
    expect(columnSql(derived("number", ["n"]), "INT")).toBe(
      `"d" AS (TRY_CAST(TRY_CAST(JSON_VALUE("doc", N'$."n"') AS FLOAT) AS INT)) PERSISTED`,
    );
    expect(columnSql(derived("boolean", ["v"]), "BIT")).toBe(
      `"d" AS (TRY_CAST(CASE JSON_VALUE("doc", N'$."v"') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END AS BIT)) PERSISTED`,
    );
  });

  it("quotes path keys in the literal", () => {
    expect(columnSql(derived("string", ["it's", "a b"]), "NVARCHAR(4000)")).toContain(
      `JSON_VALUE("doc", N'$."it''s"."a b"')`,
    );
  });

  it("renders the computed columns in CREATE TABLE, with no NULL / NOT NULL or default", async () => {
    const { driver, table } = bindTable(fx.DvOrder, { info: { compatibilityLevel: 160 } });
    await table.ensureTable();
    const create = driver.calls.map((c) => c.sql).find((s) => s.includes("CREATE TABLE"))!;
    expect(create).toContain(
      `"customerId" AS (TRY_CAST(JSON_VALUE("payload", N'$."customer"."id"') AS NVARCHAR(4000))) PERSISTED`,
    );
    expect(create).toContain(
      `"vip" AS (TRY_CAST(CASE JSON_VALUE("payload", N'$."customer"."vip"') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END AS BIT)) PERSISTED`,
    );
    expect(create).toContain(
      `"amount" AS (TRY_CAST(TRY_CAST(JSON_VALUE("payload", N'$."total"') AS FLOAT) AS FLOAT)) PERSISTED`,
    );
    expect(create).toContain(
      `"region_code" AS (TRY_CAST(JSON_VALUE("meta_json", N'$."region"') AS NVARCHAR(4000))) PERSISTED`,
    );
    expect(create).toContain(
      `"tier" AS (TRY_CAST(JSON_VALUE("payload", N'$."customer"."tier"') AS NVARCHAR(4000)) COLLATE Latin1_General_100_CI_AS_SC) PERSISTED`,
    );
    expect(create).not.toMatch(/PERSISTED (NULL|NOT NULL|CONSTRAINT)/);
  });

  it("reads the JSON leaves typed in CREATE TABLE at compatibility level 170", async () => {
    const { driver, table } = bindTable(fx.DvOrder);
    await table.ensureTable();
    const create = driver.calls.map((c) => c.sql).find((s) => s.includes("CREATE TABLE"))!;
    const vip = mssqlJsonExtract(`"payload"`, ["customer", "vip"], "boolean", true);
    expect(create).toContain(`"vip" AS (TRY_CAST(${vip} AS BIT)) PERSISTED`);
    expect(create).toContain("WITH ARRAY WRAPPER");
  });

  // WHY: rule 24 — a derived text column was NVARCHAR(255), and SQL Server's TRY_CAST cut a
  // longer leaf silently; 4,000 is what JSON_VALUE reads at most.
  it("maps a derived text field without a length to NVARCHAR(4000)", () => {
    const { adapter, table } = bindTable(fx.DvOrder);
    const field = (path: string) => table.fieldDescriptors.find((f: any) => f.path === path)!;
    expect(adapter.typeMapper(field("customerId"))).toBe("NVARCHAR(4000)");
    expect(adapter.typeMapper(field("region"))).toBe("NVARCHAR(4000)");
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

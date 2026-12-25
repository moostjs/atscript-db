import { describe, it, expect } from "vite-plus/test";
import type { TDbFieldMeta } from "@atscript/db";

import {
  collationToMssql,
  isTextType,
  mssqlCollateClause,
  mssqlCollation,
  mssqlTypeFromField,
} from "../type-mapper";

/** A field descriptor with the parts the type mapper reads. */
function field(
  designType: string,
  opts: {
    tags?: string[];
    meta?: Record<string, unknown>;
    pk?: boolean;
    optional?: boolean;
    default?: TDbFieldMeta["defaultValue"];
    collate?: TDbFieldMeta["collate"];
    fk?: TDbFieldMeta;
    derived?: boolean;
    geo?: boolean;
    encrypted?: boolean;
  } = {},
): TDbFieldMeta {
  return {
    path: "f",
    physicalName: "f",
    designType,
    optional: opts.optional ?? false,
    isPrimaryKey: opts.pk ?? false,
    ignored: false,
    storage: "column",
    defaultValue: opts.default,
    collate: opts.collate,
    fkTargetField: opts.fk,
    derived: opts.derived ? ({} as TDbFieldMeta["derived"]) : undefined,
    isGeoPoint: opts.geo,
    encrypted: opts.encrypted,
    type: {
      type: { tags: new Set(opts.tags ?? [designType]) },
      metadata: new Map(Object.entries(opts.meta ?? {})),
    } as unknown as TDbFieldMeta["type"],
  };
}

const fn = (name: "increment" | "now" | "uuid") =>
  ({ kind: "fn", fn: name }) as TDbFieldMeta["defaultValue"];
const value = (v: string) => ({ kind: "value", value: v }) as TDbFieldMeta["defaultValue"];

describe("mssqlTypeFromField", () => {
  it.each([
    ["number", field("number"), "FLOAT"],
    [
      "number + precision",
      field("number", { meta: { "db.column.precision": { precision: 12, scale: 3 } } }),
      "DECIMAL(12,3)",
    ],
    ["number + increment", field("number", { default: fn("increment") }), "BIGINT"],
    ["number.timestamp", field("number", { tags: ["number", "timestamp"] }), "BIGINT"],
    ["number + now", field("number", { default: fn("now") }), "BIGINT"],
    ["number.int", field("number", { tags: ["number", "int"] }), "INT"],
    ["int8", field("number", { tags: ["number", "int", "int8"] }), "SMALLINT"],
    ["uint8", field("number", { tags: ["number", "int", "uint8"] }), "TINYINT"],
    ["byte", field("number", { tags: ["number", "int", "uint8", "byte"] }), "TINYINT"],
    ["int16", field("number", { tags: ["number", "int", "int16"] }), "SMALLINT"],
    ["uint16", field("number", { tags: ["number", "int", "uint16"] }), "INT"],
    ["port", field("number", { tags: ["number", "int", "uint16", "port"] }), "INT"],
    ["int32", field("number", { tags: ["number", "int", "int32"] }), "INT"],
    ["uint32", field("number", { tags: ["number", "int", "uint32"] }), "BIGINT"],
    ["int64", field("number", { tags: ["number", "int", "int64"] }), "BIGINT"],
    ["uint64", field("number", { tags: ["number", "int", "uint64"] }), "BIGINT"],
    ["integer", field("integer", { tags: ["int"] }), "INT"],
    ["decimal", field("decimal"), "DECIMAL(10,2)"],
    [
      "decimal + precision",
      field("decimal", { meta: { "db.column.precision": { precision: 38, scale: 18 } } }),
      "DECIMAL(38,18)",
    ],
    ["long", field("long"), "BIGINT"],
    ["boolean", field("boolean"), "BIT"],
    ["char", field("string", { tags: ["string", "char"] }), "NCHAR(1)"],
    [
      "string + maxLength",
      field("string", { meta: { "expect.maxLength": { length: 40 } } }),
      "NVARCHAR(40)",
    ],
    [
      "string + maxLength 4000",
      field("string", { meta: { "expect.maxLength": { length: 4000 } } }),
      "NVARCHAR(4000)",
    ],
    [
      "string + maxLength 4001",
      field("string", { meta: { "expect.maxLength": { length: 4001 } } }),
      "NVARCHAR(MAX)",
    ],
    ["string + uuid", field("string", { default: fn("uuid") }), "NCHAR(36)"],
    ["string primary key", field("string", { pk: true }), "NVARCHAR(255)"],
    ["string with a default", field("string", { default: value("x") }), "NVARCHAR(255)"],
    ["derived string (rule 24)", field("string", { derived: true }), "NVARCHAR(4000)"],
    ["string", field("string"), "NVARCHAR(MAX)"],
    ["json", field("json"), "NVARCHAR(MAX)"],
    ["object", field("object"), "NVARCHAR(MAX)"],
    ["array", field("array"), "NVARCHAR(MAX)"],
    ["union", field("union"), "NVARCHAR(MAX)"],
    ["union primary key", field("union", { pk: true }), "NVARCHAR(255)"],
    ["union with a default", field("union", { default: value("1") }), "NVARCHAR(255)"],
    ["geoPoint", field("array", { geo: true }), "GEOGRAPHY"],
    ["encrypted geoPoint", field("string", { geo: true, encrypted: true }), "NVARCHAR(MAX)"],
    [
      "@db.mssql.type",
      field("string", { meta: { "db.mssql.type": "VARCHAR(20)" } }),
      "VARCHAR(20)",
    ],
  ])("%s → %s", (_name, fd, type) => {
    expect(mssqlTypeFromField(fd)).toBe(type);
  });

  it("keyed (an index member or a foreign-key target) text is NVARCHAR(255), a union too", () => {
    expect(mssqlTypeFromField(field("string"), true)).toBe("NVARCHAR(255)");
    expect(mssqlTypeFromField(field("union"), true)).toBe("NVARCHAR(255)");
    expect(
      mssqlTypeFromField(field("string", { meta: { "expect.maxLength": { length: 20 } } }), true),
    ).toBe("NVARCHAR(20)");
  });

  it("a foreign key's column has its target's type, keyed", () => {
    expect(
      mssqlTypeFromField(
        field("number", { fk: field("number", { pk: true, default: fn("increment") }) }),
      ),
    ).toBe("BIGINT");
    expect(mssqlTypeFromField(field("string", { fk: field("string", { pk: true }) }))).toBe(
      "NVARCHAR(255)",
    );
    // a unique (keyed) target field that is no primary key
    expect(mssqlTypeFromField(field("string", { fk: field("string") }))).toBe("NVARCHAR(255)");
    expect(
      mssqlTypeFromField(
        field("string", { fk: field("string", { pk: true, default: fn("uuid") }) }),
      ),
    ).toBe("NCHAR(36)");
    expect(
      mssqlTypeFromField(
        field("number", { fk: field("number", { pk: true, tags: ["number", "int"] }) }),
      ),
    ).toBe("INT");
  });
});

describe("collations", () => {
  it("maps the portable values", () => {
    expect(collationToMssql("binary")).toBe("Latin1_General_100_BIN2");
    expect(collationToMssql("nocase")).toBe("Latin1_General_100_CI_AS_SC");
    expect(collationToMssql("unicode")).toBe("Latin1_General_100_CI_AS_SC");
  });

  it("@db.mssql.collate wins over @db.column.collate; none means the database default", () => {
    expect(mssqlCollation(field("string", { collate: "binary" }))).toBe("Latin1_General_100_BIN2");
    expect(
      mssqlCollation(
        field("string", {
          collate: "binary",
          meta: { "db.mssql.collate": "Latin1_General_100_CS_AS" },
        }),
      ),
    ).toBe("Latin1_General_100_CS_AS");
    expect(mssqlCollation(field("string"))).toBeUndefined();
  });

  it("refuses a native collation that is no name", () => {
    expect(() =>
      mssqlCollation(field("string", { meta: { "db.mssql.collate": "x; DROP TABLE t" } })),
    ).toThrow("is not a collation name");
  });

  it("the COLLATE clause applies to text columns only", () => {
    const fd = field("string", { collate: "binary" });
    expect(mssqlCollateClause(fd, "NVARCHAR(255)")).toBe(" COLLATE Latin1_General_100_BIN2");
    expect(mssqlCollateClause(fd, "BIGINT")).toBe("");
    expect(mssqlCollateClause(field("string"), "NVARCHAR(MAX)")).toBe("");
  });

  it("a foreign key's column takes its target's collation, not its own", () => {
    const target = field("string", { pk: true, collate: "binary" });
    expect(mssqlCollateClause(field("string", { fk: target }), "NVARCHAR(255)")).toBe(
      " COLLATE Latin1_General_100_BIN2",
    );
    expect(
      mssqlCollateClause(
        field("string", { fk: field("string", { pk: true }), collate: "binary" }),
        "NVARCHAR(255)",
      ),
    ).toBe("");
  });

  it("isTextType", () => {
    for (const t of ["NVARCHAR(MAX)", "nvarchar(20)", "VARCHAR(5)", "NCHAR(36)", "CHAR(1)"]) {
      expect(isTextType(t)).toBe(true);
    }
    for (const t of ["BIGINT", "DECIMAL(10,2)", "BIT", "GEOGRAPHY", "NTEXT", "VARBINARY(MAX)"]) {
      expect(isTextType(t)).toBe(false);
    }
  });
});

import { describe, it, expect } from "vite-plus/test";
import { DbError } from "@atscript/db";
import { buildJsonColumnCopy, buildSelect, nullsOrderSql } from "@atscript/db-sql-tools";

import { mssqlDialect, mssqlRegex, mssqlStringLiteral, qi, quoteTableName } from "../dialect";
import { MssqlDriverError } from "../driver/driver-error";

const d = mssqlDialect;

describe("quoting", () => {
  it("double-quotes identifiers and schema-qualified tables", () => {
    expect(qi('we"ird')).toBe('"we""ird"');
    expect(quoteTableName("shop.items")).toBe('"shop"."items"');
    expect(quoteTableName("items")).toBe('"items"');
    expect(d.quoteTable("a.b.c")).toBe('"a"."b.c"');
  });

  it("string literals are N'…' with ' doubled, backslashes as they are", () => {
    expect(mssqlStringLiteral("it's")).toBe("N'it''s'");
    expect(d.stringLiteral!("a\\b")).toBe("N'a\\b'");
    expect(d.booleanLiteral!(true)).toBe("1");
    expect(d.booleanLiteral!(false)).toBe("0");
  });
});

describe("paging", () => {
  it("OFFSET … FETCH, the offset bound first", () => {
    expect(d.paging!(10, 20, true)).toEqual({
      sql: " OFFSET ? ROWS FETCH NEXT ? ROWS ONLY",
      params: [20, 10],
    });
    expect(d.paging!(10, undefined, true)).toEqual({
      sql: " OFFSET ? ROWS FETCH NEXT ? ROWS ONLY",
      params: [0, 10],
    });
    expect(d.paging!(undefined, 5, true)).toEqual({ sql: " OFFSET ? ROWS", params: [5] });
  });

  it("an unordered read gets ORDER BY (SELECT NULL) for its OFFSET", () => {
    expect(d.paging!(3, undefined, false)).toEqual({
      sql: " ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY",
      params: [0, 3],
    });
  });

  it("renders through buildSelect", () => {
    const sorted = buildSelect(d, "shop.items", { sql: '"a" = ?', params: ["x"] }, {
      $sort: { b: -1 },
      $limit: 5,
      $skip: 10,
    } as never);
    expect(sorted).toEqual({
      sql: 'SELECT * FROM "shop"."items" WHERE "a" = ? ORDER BY "b" DESC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
      params: ["x", 10, 5],
    });
    const unsorted = buildSelect(d, "t", { sql: "1=1", params: [] }, { $limit: 1 } as never);
    expect(unsorted.sql).toBe(
      'SELECT * FROM "t" WHERE 1=1 ORDER BY (SELECT NULL) OFFSET ? ROWS FETCH NEXT ? ROWS ONLY',
    );
  });

  it("limitOne and emptyOrderBy", () => {
    expect(d.limitOne).toBe(" OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY");
    expect(d.emptyOrderBy).toBe(" ORDER BY (SELECT NULL)");
  });
});

describe("NULL placement", () => {
  it("NULL sorts lowest; another placement is a leading CASE key", () => {
    expect(nullsOrderSql(d, '"a"', false, "first")).toBe('"a" ASC');
    expect(nullsOrderSql(d, '"a"', false, "last")).toBe(
      'CASE WHEN "a" IS NULL THEN 1 ELSE 0 END ASC, "a" ASC',
    );
    expect(nullsOrderSql(d, '"a"', true, "first")).toBe(
      'CASE WHEN "a" IS NULL THEN 1 ELSE 0 END DESC, "a" DESC',
    );
  });
});

describe("values", () => {
  it("toValue keeps booleans, dates and bytes; serialises other objects; undefined is NULL", () => {
    const date = new Date(0);
    const bytes = new Uint8Array([1]);
    expect(d.toValue(true)).toBe(true);
    expect(d.toValue(date)).toBe(date);
    expect(d.toValue(bytes)).toBe(bytes);
    expect(d.toValue({ a: [1] })).toBe('{"a":[1]}');
    expect(d.toValue(undefined)).toBeNull();
    expect(d.toValue(5n)).toBe(5n);
    expect(d.toParam(undefined)).toBeNull();
    expect(d.toParam(false)).toBe(false);
  });

  it("integerText is the canonical decimal text of an integer", () => {
    expect(d.integerText!('"n"')).toBe('CAST(CAST("n" AS BIGINT) AS NVARCHAR(20))');
  });
});

const values = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("inList", () => {
  it("up to 200 values: one parameter each", () => {
    expect(d.inList!('"a"', values(200), false)).toBeUndefined();
  });

  it("past 200: one JSON parameter through OPENJSON, $nin as NOT IN", () => {
    expect(d.inList!('"a"', values(201), false)).toEqual({
      sql: '"a" IN (SELECT value FROM OPENJSON(?))',
      params: [JSON.stringify(values(201))],
    });
    expect(d.inList!('"a"', values(201), true)!.sql).toBe(
      '"a" NOT IN (SELECT value FROM OPENJSON(?))',
    );
  });

  it("a bigint goes into the JSON as its text", () => {
    const list = [...values(200), 9_007_199_254_740_993n];
    expect(JSON.parse(d.inList!('"a"', list, false)!.params[0] as string).at(-1)).toBe(
      "9007199254740993",
    );
  });
});

describe("JSON values copied into columns", () => {
  // WHY: an object kept as JSON could not become columns (no copy), and JSON_VALUE reads at most
  // 4,000 characters of a string
  it("reads each value in full from OPENJSON: text unquoted, JSON quoted again, booleans typed", () => {
    const targets = [
      { column: "addr__city", path: ["city"], kind: "text" },
      { column: "addr__on", path: ["on"], kind: "boolean" },
      { column: "addr__tags", path: ["x", "tags"], kind: "json" },
    ] as never;
    expect(buildJsonColumnCopy(d, "t", "addr", targets)).toBe(
      `UPDATE "t" SET ` +
        `"addr__city" = (SELECT "value" FROM OPENJSON("addr", N'$') WHERE "key" = N'city' AND "type" <> 0), ` +
        `"addr__on" = CASE JSON_VALUE("addr", N'$."on"') WHEN 'true' THEN CAST(1 AS BIT) WHEN 'false' THEN CAST(0 AS BIT) END, ` +
        `"addr__tags" = (SELECT CASE "type" WHEN 1 THEN N'"' + STRING_ESCAPE("value", 'json') + N'"' ELSE "value" END FROM OPENJSON("addr", N'$."x"') WHERE "key" = N'tags' AND "type" <> 0) ` +
        `WHERE "addr" IS NOT NULL AND "addr__city" IS NULL AND "addr__on" IS NULL AND "addr__tags" IS NULL`,
    );
  });
});

describe("mssqlRegex", () => {
  it("a LIKE-able pattern is a LIKE: the column's collation decides the case", () => {
    expect(mssqlRegex('"name"', "/^Ali/")).toEqual({
      sql: `"name" LIKE ? ESCAPE '\\'`,
      params: ["Ali%"],
    });
  });

  it("with i: LOWER on both sides, case-insensitive under any collation", () => {
    expect(mssqlRegex('"name"', /a.c$/i)).toEqual({
      sql: `LOWER("name") LIKE LOWER(?) ESCAPE '\\'`,
      params: ["%a_c"],
    });
  });

  it("escapes LIKE wildcards and [", () => {
    expect(mssqlRegex('"c"', "50%_\\[x")).toEqual({
      sql: `"c" LIKE ? ESCAPE '\\'`,
      params: ["%50\\%\\_\\[x%"],
    });
  });

  it("any other pattern is REGEXP_LIKE with the column's collation as its case flag", () => {
    expect(mssqlRegex('"t"."name"', "^(ab|cd)+$")).toEqual({
      sql: `REGEXP_LIKE("t"."name", ?, IIF(LEFT("t"."name", 0) + N'A' = LEFT("t"."name", 0) + N'a', 'i', 'c'))`,
      params: ["^(ab|cd)+$"],
    });
  });

  it("REGEXP_LIKE with i is case-insensitive", () => {
    expect(mssqlRegex('"name"', /\d+/i)).toEqual({
      sql: `REGEXP_LIKE("name", ?, 'i')`,
      params: ["\\d+"],
    });
  });
});

describe("readLockHint", () => {
  it("renders the table hint of each lock", () => {
    expect(d.readLockHint!({ mode: "update", wait: "block" })).toBe(" WITH (XLOCK, ROWLOCK)");
    expect(d.readLockHint!({ mode: "update", wait: "nowait" })).toBe(
      " WITH (XLOCK, ROWLOCK, NOWAIT)",
    );
    expect(d.readLockHint!({ mode: "share", wait: "skipLocked" })).toBe(
      " WITH (REPEATABLEREAD, ROWLOCK, READPAST)",
    );
  });
});

const err = (number: number, message: string) =>
  new MssqlDriverError(message, { number, code: "EREQUEST" });

const mapped = (number: number, message: string, arithmetic = false) =>
  d.mapQueryError!(err(number, message), arithmetic) as DbError | undefined;

describe("mapQueryError", () => {
  it.each([8115, 220, 232])("%i: out of range, or an arithmetic overflow", (n) => {
    expect(mapped(n, "Arithmetic overflow error converting numeric to data type numeric.")).toEqual(
      new DbError("INVALID_QUERY", [{ path: "", message: "Numeric value out of range" }]),
    );
    expect(mapped(n, "…", true)!.errors[0]).toEqual({
      path: "$select",
      message: "Arithmetic overflow",
    });
  });

  it.each([245, 8114, 241])("%i: a value that does not convert", (n) => {
    const e = mapped(
      n,
      "Conversion failed when converting the nvarchar value 'abc' to data type int.",
    );
    expect(e).toBeInstanceOf(DbError);
    expect(e!.code).toBe("INVALID_QUERY");
    expect(e!.message).toBe(
      "Invalid value: Conversion failed when converting the nvarchar value 'abc' to data type int.",
    );
  });

  it.each([2628, 8152])("%i: text longer than its column", (n) => {
    expect(mapped(n, "String or binary data would be truncated …")!.message).toBe(
      "Value too long: String or binary data would be truncated …",
    );
  });

  it("195 naming REGEXP_LIKE: a pattern that needs SQL Server 2025", () => {
    expect(mapped(195, "'REGEXP_LIKE' is not a recognized built-in function name.")!.message).toBe(
      "This $regex pattern needs SQL Server 2025 or Azure SQL (REGEXP_LIKE); a LIKE cannot express it",
    );
    expect(mapped(195, "'FOO' is not a recognized built-in function name.")).toBeUndefined();
  });

  it("19300–19399: a pattern REGEXP_LIKE cannot compile", () => {
    expect(mapped(19308, "Missing ')' in the Pattern")!.message).toBe(
      "Invalid pattern ($regex): Missing ')' in the Pattern",
    );
  });

  it("anything else passes", () => {
    expect(mapped(2627, "Violation of PRIMARY KEY constraint")).toBeUndefined();
    expect(d.mapQueryError!(new Error("no number"), false)).toBeUndefined();
  });
});

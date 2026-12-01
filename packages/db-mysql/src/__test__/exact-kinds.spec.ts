import { createRequire } from "node:module";

import { describe, it, expect, beforeAll } from "vite-plus/test";
import { AtscriptDbTable, DbSpace, isColumnTypeChanged } from "@atscript/db";
import type { TDbFieldMeta } from "@atscript/db";

import { MysqlAdapter } from "../mysql-adapter";
import { MysqlExactNumber, mysqlDecimalParam, mysqlDialect } from "../sql-builder";
import { createMockDriver, prepareFixtures } from "./test-utils";

// `long` (BIGINT, bound as a bigint) and exact `decimal` (DECIMAL read as
// mysql2's text, bound as an exact numeric literal) on MySQL — literal
// safety, statement shapes, formatters and exact generated ids, no server
// needed (since 0.1.209). The live behaviour is `exact-kinds.live.spec.ts`.

const P53_1 = "9007199254740993";
const MAX = "9223372036854775807";

/** mysql2's own client-side formatting — what `pool.query(sql, params)` sends. */
const format: (sql: string, values: unknown[]) => string = createRequire(import.meta.url)(
  "mysql2",
).format;

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/exact-kinds.as");
});

function pick(table: { fieldDescriptors: readonly TDbFieldMeta[] }, path: string): TDbFieldMeta {
  const f = table.fieldDescriptors.find((d) => d.path === path);
  if (!f) throw new Error(`no field ${path}`);
  return f;
}

describe("[mysql] exact decimal literal — safety", () => {
  // Why: the literal is inlined unquoted — only a plain number may ever reach the SQL text.
  it("emits a plain number unquoted, anything else as a quoted string (or not at all)", () => {
    const sql = (value: unknown) => format("x = ?", [mysqlDecimalParam(value)]);
    expect(sql("12345678901234567.89")).toBe("x = 12345678901234567.89");
    expect(sql("-0.10")).toBe("x = -0.1");
    expect(sql(" 5 ")).toBe("x = 5");
    expect(sql("1e3")).toBe("x = 1000");
    expect(sql(".5")).toBe("x = 0.5");
    for (const hostile of [
      "1; DROP TABLE t",
      "1 OR 1=1",
      "0x41",
      "1--",
      "1)",
      "",
      "NaN",
      "Infinity",
      "'1'",
      "1".repeat(66),
    ]) {
      expect(MysqlExactNumber.of(hostile), hostile).toBeUndefined();
      expect(sql(hostile), hostile).toBe(`x = ${format("?", [hostile])}`);
      expect(sql(hostile).slice(4).startsWith("'"), hostile).toBe(true);
    }
    // not a string: as it is (an operator payload, a JS number written by the core already)
    expect(mysqlDecimalParam(true)).toBe(true);
    expect(mysqlDecimalParam(null)).toBe(null);
    const obj = { toString: () => "1; DROP TABLE t" };
    expect(mysqlDecimalParam(obj)).toBe(obj);
  });

  // Why: the dialect would JSON-stringify any object it writes — never this one.
  it("the dialect writes the literal as it is", () => {
    const literal = MysqlExactNumber.of("12.50")!;
    expect(mysqlDialect.toValue(literal)).toBe(literal);
    expect(String(literal)).toBe("12.5");
    expect(mysqlDialect.toValue({ a: 1 })).toBe('{"a":1}');
  });
});

describe("[mysql] long / decimal — DDL and schema sync", () => {
  // Why: a long is a signed 64-bit BIGINT; an increment long key AUTO_INCREMENT.
  it("a long column is BIGINT, an increment long key BIGINT AUTO_INCREMENT", async () => {
    const driver = createMockDriver();
    const table = new AtscriptDbTable(fx.XkAccount, new MysqlAdapter(driver));
    await table.ensureTable();
    const ddl = driver.calls.find((c) => c.sql.startsWith("CREATE TABLE"))!.sql;
    expect(ddl).toContain("`id` BIGINT AUTO_INCREMENT");
    expect(ddl).toContain("`big` BIGINT NOT NULL");
    expect(ddl).toContain("`amount` DECIMAL(30,2)");
  });

  // Why: schema sync diffs column types by the mapped type — int64 and long share BIGINT.
  it("type-change detection: int64 → long is none, a decimal precision change is one", () => {
    const typeOf = (type: unknown) => {
      const adapter = new MysqlAdapter(createMockDriver());
      const table = new AtscriptDbTable(type as never, adapter);
      return (path: string) => adapter.typeMapper(pick(table, path));
    };
    const v1 = typeOf(fx.XkRetypeV1);
    const v2 = typeOf(fx.XkRetypeV2);
    expect([v1("id"), v1("v"), v1("d"), v2("v"), v2("d")]).toEqual([
      "DOUBLE",
      "BIGINT",
      "DECIMAL(10,2)",
      "BIGINT",
      "DECIMAL(30,4)",
    ]);
    expect(isColumnTypeChanged(v1("v"), v2("v"))).toBe(false);
    expect(isColumnTypeChanged("DOUBLE", v2("v"))).toBe(true);
    expect(isColumnTypeChanged(v1("d"), v2("d"))).toBe(true);
  });
});

describe("[mysql] long / decimal — formatters and comparands", () => {
  // Why: DECIMAL is read as text now — a number stored as DECIMAL (and a view's aggregate or
  // computed number column) converts back; plain number columns, a view's too, get no
  // per-cell work.
  it("a read formatter only on number columns that read as text", () => {
    const space = new DbSpace(() => new MysqlAdapter(createMockDriver()));
    const plain = space.getTable(fx.XkPlain).getMetadata().fromStorageFormatters!;
    expect([...plain.keys()]).toEqual(["fixed"]);
    expect(plain.get("fixed")!("12.50")).toBe(12.5);

    const accounts = space.getTable(fx.XkAccount).getMetadata().fromStorageFormatters!;
    for (const column of ["score", "hits"]) expect(accounts.has(column)).toBe(false);
    expect(accounts.get("amount")!("12.50")).toBe("12.50");
    expect(accounts.get("big")!(5)).toBe("5");
    expect(accounts.get("big")!(MAX)).toBe(MAX);

    const totals = space.getView(fx.XkGroupTotals).getMetadata().fromStorageFormatters!;
    expect(totals.get("scoreSum")!("5.5")).toBe(5.5);
    expect(totals.get("total")!("18014398509481986")).toBe("18014398509481986");

    // a plain view column over a DOUBLE / INTEGER column: none; over DECIMAL: the step
    const view = space.getView(fx.XkPlainView).getMetadata().fromStorageFormatters!;
    expect([...view.keys()]).toEqual(["fixed"]);
    expect(view.get("fixed")!("12.50")).toBe(12.5);
    const list = space.getView(fx.XkEntryList).getMetadata().fromStorageFormatters!;
    expect(list.has("score")).toBe(false);
  });

  // Why: MySQL compares a quoted string with a DECIMAL / BIGINT as a DOUBLE — comparands
  // are an exact literal and a bigint, written unquoted.
  it("filters bind a long as a bigint and a decimal as an exact literal", async () => {
    const driver = createMockDriver();
    const table = new AtscriptDbTable(fx.XkAccount, new MysqlAdapter(driver));
    await table.findMany({
      filter: { big: { $in: [P53_1, 5] }, amount: { $gt: "12345678901234567.88" } },
    } as never);
    const select = driver.calls.find((c) => c.sql.startsWith("SELECT"))!;
    expect(select.params!.slice(0, 2)).toEqual([9007199254740993n, 5n]);
    expect(format(select.sql, select.params!)).toContain(
      "IN (9007199254740993, 5) AND `amount` > 12345678901234567.88",
    );
  });

  // Why: a $having comparand of an exact alias compares with the aggregate by value.
  it("exactComparand: a long a bigint, a decimal an exact literal", () => {
    const adapter = new MysqlAdapter(createMockDriver());
    expect(adapter.exactComparand("long", MAX)).toBe(2n ** 63n - 1n);
    expect(String(adapter.exactComparand("decimal", "18014398509481985.50"))).toBe(
      "18014398509481985.5",
    );
    expect(format("?", [adapter.exactComparand("decimal", "x'")])).toBe("'x\\''");
  });

  // Why: writes take the same encoding — the INSERT carries the exact values unquoted.
  it("an INSERT writes a long and a decimal unquoted", async () => {
    const driver = createMockDriver();
    const table = new AtscriptDbTable(fx.XkAccount, new MysqlAdapter(driver));
    await table.insertOne({
      id: P53_1,
      big: MAX,
      amount: "12345678901234567.89",
      score: 1,
      hits: 1,
      active: true,
      grp: "g",
    } as never);
    const insert = driver.calls.find((c) => c.sql.startsWith("INSERT"))!;
    const sent = format(insert.sql, insert.params!);
    expect(sent).toContain(`${P53_1}, ${MAX}`);
    expect(sent).toContain("12345678901234567.89");
    expect(sent).not.toContain("'12345678901234567.89'");
  });
});

describe("[mysql] long — inserted ids", () => {
  // Why: Number(insertId) + i * stride rounds past 2^53 — a long key's ids are bigint
  // arithmetic, read as text; a number key's stay numbers.
  it("generated long ids are exact text past 2^53, number ids stay numbers", async () => {
    const driver = createMockDriver({
      runResult: { insertId: "9007199254740994" as never },
      get: [["auto_increment_increment", { step: 2 }]],
    });
    const entries = new AtscriptDbTable(fx.XkEntry, new MysqlAdapter(driver));
    const rows = [
      { accountId: "1", qty: "1" },
      { accountId: "1", qty: "2" },
      { accountId: "1", qty: "3" },
    ];
    expect((await entries.insertMany(rows as never)).insertedIds).toEqual([
      "9007199254740994",
      "9007199254740996",
      "9007199254740998",
    ]);
    expect((await entries.insertOne(rows[0] as never)).insertedId).toBe("9007199254740994");

    const numbers = createMockDriver({
      runResult: { insertId: 100 },
      get: [["auto_increment_increment", { step: 2 }]],
    });
    const ig = await import("./fixtures/insert-ignore.as");
    const auto = new AtscriptDbTable(ig.IgAuto as never, new MysqlAdapter(numbers)) as any;
    expect(
      (
        await auto.insertMany([
          { sku: "a", label: "x" },
          { sku: "b", label: "x" },
        ])
      ).insertedIds,
    ).toEqual([100, 102]);
  });
});

import { describe, it, expect, beforeAll } from "vite-plus/test";

import { bindTable, prepareFixtures } from "./test-utils";
import { catalogAnswer } from "./sync-catalog";

let ss: Record<string, any>;
let dv: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  ss = await import("./fixtures/sync-stages.as");
  dv = await import("./fixtures/derived.as");
});

describe("getExistingColumns", () => {
  it("maps the live columns: type, NOT NULL, key, default in the model's form", async () => {
    const { adapter, driver } = bindTable(ss.SsParentV2, {
      answer: catalogAnswer({
        columns: {
          '"ss_parents"': [
            { name: "id", type: "bigint", identity: true, pk: true },
            { name: "code", type: "nvarchar", len: 100 },
            {
              name: "label",
              type: "nvarchar",
              len: 255,
              df: ["DF_ss_parents_label", "(N'it''s')"],
            },
            { name: "score", type: "float", nullable: true },
            { name: "flag", type: "bit", df: ["DF_flag", "((1))"] },
            { name: "added", type: "decimal", precision: 10, scale: 2, df: ["DF_a", "((12.50))"] },
            {
              name: "note",
              type: "bigint",
              nullable: true,
              df: ["DF_n", "(datediff_big(millisecond,'19700101',sysutcdatetime()))"],
            },
          ],
        },
      }),
    });
    expect(await adapter.getExistingColumns()).toEqual([
      { name: "id", type: "BIGINT", notnull: true, pk: true, dflt_value: "fn:increment" },
      { name: "code", type: "NVARCHAR(100)", notnull: true, pk: false, dflt_value: undefined },
      { name: "label", type: "NVARCHAR(255)", notnull: true, pk: false, dflt_value: "it's" },
      { name: "score", type: "FLOAT", notnull: false, pk: false, dflt_value: undefined },
      { name: "flag", type: "BIT", notnull: true, pk: false, dflt_value: "1" },
      { name: "added", type: "DECIMAL(10,2)", notnull: true, pk: false, dflt_value: "12.50" },
      { name: "note", type: "BIGINT", notnull: false, pk: false, dflt_value: "fn:now" },
    ]);
    expect(driver.calls[0]!.params).toEqual([`"ss_parents"`]);
  });

  it("reports a rule-3 text column at the model's length, and a computed column as generated", async () => {
    const { adapter } = bindTable(dv.DvSyncV1, {
      answer: catalogAnswer({
        columns: {
          '"dv_sync"': [
            { name: "id", type: "float", pk: true },
            { name: "payload", type: "nvarchar", len: -1 },
            { name: "customerId", type: "nvarchar", len: 255, nullable: true, computed: true },
          ],
        },
      }),
    });
    expect(await adapter.getExistingColumns()).toEqual([
      { name: "id", type: "FLOAT", notnull: true, pk: true, dflt_value: undefined },
      { name: "payload", type: "NVARCHAR(MAX)", notnull: true, pk: false, dflt_value: undefined },
      {
        name: "customerId",
        type: "NVARCHAR(255)",
        notnull: false,
        pk: false,
        dflt_value: undefined,
        generated: true,
      },
    ]);
  });

  it("reads a table under another name in the bound table's schema", async () => {
    const { adapter, driver } = bindTable(ss.SsParentV3, { answer: catalogAnswer({}) });
    expect(await adapter.getExistingColumnsForTable("ss_parents")).toEqual([]);
    expect(driver.calls[0]!.params).toEqual([`"ss_parents"`]);
  });
});

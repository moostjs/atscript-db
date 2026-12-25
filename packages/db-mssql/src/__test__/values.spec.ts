import { describe, it, expect } from "vite-plus/test";

import { normalizeRows } from "../driver/values";
import type { TMssqlRecordset } from "../driver/values";

function recordset(
  rows: Record<string, unknown>[],
  types: Record<string, string>,
): TMssqlRecordset {
  // as node-mssql attaches it: not enumerable
  return Object.defineProperty(rows, "columns", {
    value: Object.fromEntries(
      Object.entries(types).map(([name, declaration]) => [name, { type: { declaration } }]),
    ),
  }) as TMssqlRecordset;
}

describe("normalizeRows", () => {
  it("BIGINT text becomes a number while it is a safe integer, and stays text beyond", () => {
    const rows = normalizeRows(
      recordset(
        [
          { id: "42", n: "-9007199254740991", big: "9007199254740993", none: null },
          { id: "0", n: "9007199254740992", big: "-9223372036854775808", none: "7" },
        ],
        { id: "bigint", n: "bigint", big: "bigint", none: "bigint" },
      ),
    );
    expect(rows).toEqual([
      { id: 42, n: -9_007_199_254_740_991, big: "9007199254740993", none: null },
      { id: 0, n: "9007199254740992", big: "-9223372036854775808", none: 7 },
    ]);
  });

  it("leaves every other column as node-mssql read it", () => {
    const point = { srid: 4326, points: [{ lat: 52.37, lng: 4.89 }] };
    const rows = normalizeRows(
      recordset([{ code: "42", flag: true, f: 0.1, n: 5, d: 12.5, g: point }], {
        code: "nvarchar",
        flag: "bit",
        f: "float",
        n: "int",
        d: "decimal",
        g: "geography",
      }),
    );
    expect(rows).toEqual([{ code: "42", flag: true, f: 0.1, n: 5, d: 12.5, g: point }]);
  });

  it("rows without column metadata pass through", () => {
    const rows = [{ a: "1" }];
    expect(normalizeRows(rows)).toBe(rows);
  });
});

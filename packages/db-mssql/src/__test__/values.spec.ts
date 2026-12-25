import { describe, it, expect } from "vite-plus/test";

import { rowObjects } from "../driver/values";
import type { TMssqlRecordset } from "../driver/values";

/** A result set as node-mssql reads it in array row mode: value arrays, `columns` not enumerable. */
function recordset(rows: unknown[][], columns: Array<[name: string, declaration: string]>) {
  return Object.defineProperty(rows, "columns", {
    value: columns.map(([name, declaration]) => ({ name, type: { declaration } })),
  }) as TMssqlRecordset;
}

describe("rowObjects", () => {
  it("BIGINT text becomes a number while it is a safe integer, and stays text beyond", () => {
    const rows = rowObjects(
      recordset(
        [
          ["42", "-9007199254740991", "9007199254740993", null],
          ["0", "9007199254740992", "-9223372036854775808", "7"],
        ],
        [
          ["id", "bigint"],
          ["n", "bigint"],
          ["big", "bigint"],
          ["none", "bigint"],
        ],
      ),
    );
    expect(rows).toEqual([
      { id: 42, n: -9_007_199_254_740_991, big: "9007199254740993", none: null },
      { id: 0, n: "9007199254740992", big: "-9223372036854775808", none: 7 },
    ]);
  });

  it("leaves every other column as node-mssql read it", () => {
    const point = { srid: 4326, points: [{ lat: 52.37, lng: 4.89 }] };
    const at = new Date(Date.UTC(2026, 11, 25));
    const bin = Buffer.from([0, 255]);
    const rows = rowObjects(
      recordset(
        [["42", true, 0.1, 5, 12.5, point, at, bin]],
        [
          ["code", "nvarchar"],
          ["flag", "bit"],
          ["f", "float"],
          ["n", "int"],
          ["d", "decimal"],
          ["g", "geography"],
          ["at", "datetime2"],
          ["bin", "varbinary"],
        ],
      ),
    );
    expect(rows).toEqual([{ code: "42", flag: true, f: 0.1, n: 5, d: 12.5, g: point, at, bin }]);
    expect(rows[0]!.at).toBe(at);
    expect(rows[0]!.bin).toBe(bin);
  });

  it("a repeated column name has one value, the last one's (as pg and mysql2)", () => {
    const rows = rowObjects(
      recordset(
        [
          ["1", 1, "a"],
          ["9007199254740993", 2, "b"],
        ],
        [
          ["id", "bigint"],
          ["id", "int"],
          ["name", "nvarchar"],
        ],
      ),
    );
    expect(rows).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
  });

  it("a result set without columns gives empty rows", () => {
    expect(rowObjects([[]] as TMssqlRecordset)).toEqual([{}]);
    expect(rowObjects([] as unknown as TMssqlRecordset)).toEqual([]);
  });
});

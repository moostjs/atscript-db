import { describe, it, expect } from "vite-plus/test";

import { DERIVED_INCOMPATIBLE } from "../shared/derived-rules";
import {
  DEFAULTED_ON_INSERT_KEYS,
  SERVER_STAMPED_ON_UPDATE_KEYS,
  isDefaultedOnInsert,
  isServerStampedOnUpdate,
} from "../validator";

describe("isServerStampedOnUpdate", () => {
  it("lists exactly the two onUpdate annotations", () => {
    expect([...SERVER_STAMPED_ON_UPDATE_KEYS]).toEqual(["db.onUpdate.now", "db.onUpdate.inc"]);
  });

  it.each([
    [["db.onUpdate.now"], true],
    [["db.onUpdate.inc"], true],
    [["db.onUpdate.now", "db.onUpdate.inc"], true],
    [["db.default.now"], false],
    [["db.column.version"], false],
    [[], false],
  ])("%j → %j", (keys, expected) => {
    const metadata = new Map(keys.map((k) => [k, true]));
    expect(isServerStampedOnUpdate(metadata)).toBe(expected);
  });

  it("keeps the derived-column rules for both keys", () => {
    const rows = DERIVED_INCOMPATIBLE.filter(([name]) => name.startsWith("db.onUpdate."));
    expect(rows).toEqual([
      ["db.onUpdate.now", "a derived column is never written"],
      ["db.onUpdate.inc", "a derived column is never written"],
    ]);
  });
});

describe("isDefaultedOnInsert", () => {
  it("lists @db.default and its four variants", () => {
    expect([...DEFAULTED_ON_INSERT_KEYS]).toEqual([
      "db.default",
      "db.default.increment",
      "db.default.uuid",
      "db.default.now",
      "db.default.store",
    ]);
  });

  it.each([
    [["db.default"], true],
    [["db.default.increment"], true],
    [["db.default.uuid"], true],
    [["db.default.now"], true],
    [["db.default.store"], true],
    [["db.onUpdate.now"], false],
    [["db.column.version"], false],
    [["meta.default"], false],
    [[], false],
  ])("%j → %j", (keys, expected) => {
    const metadata = new Map(keys.map((k) => [k, true]));
    expect(isDefaultedOnInsert(metadata)).toBe(expected);
  });
});

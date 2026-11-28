import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll } from "vite-plus/test";

import { DbSpace } from "../index";
import { computeTableHash, computeTableSnapshot } from "../schema/schema-hash";

import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// Table hashes of tables WITHOUT a derived column, pinned against the
// values the published @atscript/db@0.1.140 computed for the same fixtures
// (view-source.as, mock typeMapper = designType upper-cased, fixed encryption
// key id). A change here means an existing deployment would re-sync after the
// upgrade — the derived-column snapshot key must stay opt-in.
//
// Baseline computed with the 0.1.140 dist (scratch install), 2026-09-28.
// Since 0.1.155 a required leaf of an optional object is a nullable column:
// `sql:VsParity` (`meta?: { kind: string, … }`) moved from "-4a747fdf".
// Since 0.1.198 a table's flatten stops at its navigation properties: a
// document adapter's snapshot no longer lists the nav subfields, so
// `nested:VsParity` (nav `region`) moved from "41daca85" — relational hashes
// are unchanged.
const PINS: Record<string, string> = {
  "sql:VsUser": "3fe6aee8",
  "sql:VsRegion": "73e1f897",
  "sql:VsCountry": "7e8501dc",
  "sql:VsParity": "2cb699f9",
  "nested:VsUser": "05b90501",
  "nested:VsRegion": "73e1f897",
  "nested:VsCountry": "7e8501dc",
  "nested:VsParity": "6f43547e",
};

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-source.as");
});

describe("table hashes are unchanged for tables without derived columns (0.1.140 pins)", () => {
  const encryption = { defaultKeyId: "k1", keys: { k1: randomBytes(32) } };

  it.each(Object.entries(PINS))("%s → %s", (key, expected) => {
    const [family, name] = key.split(":") as [string, string];
    const space = new DbSpace(
      () => (family === "sql" ? new MockAdapter() : new NestedMockAdapter()),
      { encryption },
    );
    const readable = space.getTable(fx[name]);
    const hash = computeTableHash(
      computeTableSnapshot(readable, (f) => f.designType.toUpperCase()),
    );
    expect(hash).toBe(expected);
  });
});

// FK columns are snapshotted by PHYSICAL name since 0.1.147 (logical before).
// `before` = the 0.1.146 hash (computed with the 0.1.146 code, 2026-10-03),
// `now` = the 0.1.147 one: only a table with a `@db.column`-renamed FK column
// (local or referenced) changes and re-syncs once after the upgrade.
// `since198` = the current hash of a document-storage table with navigation
// properties, whose snapshot lists no nav subfields since 0.1.198.
const RENAMED_FK_PINS: Record<string, { before: string; now: string; since198?: string }> = {
  "sql:RkTeam": { before: "23312fbc", now: "23312fbc" },
  "sql:RkTag": { before: "41230dab", now: "41230dab" },
  "sql:RkBoard": { before: "-4aa533d7", now: "-4aa533d7" },
  "sql:RkPlain": { before: "-bfefa4b", now: "-bfefa4b" },
  "sql:RkItem": { before: "58a3e195", now: "-55ffee29" },
  "nested:RkPlain": { before: "4c1dbcf3", now: "4c1dbcf3", since198: "-bfefa4b" },
  "nested:RkItem": { before: "5eb81cf6", now: "-64c5a726", since198: "-55ffee29" },
};

describe("table hashes change only for tables with renamed FK columns (0.1.146 → 0.1.147)", () => {
  let rk: Record<string, any>;
  beforeAll(async () => {
    rk = await import("./fixtures/renamed-fk.as");
  });

  it.each(Object.entries(RENAMED_FK_PINS))("%s", (key, pin) => {
    const [family, name] = key.split(":") as [string, string];
    const space = new DbSpace(() =>
      family === "sql" ? new MockAdapter() : new NestedMockAdapter(),
    );
    const hash = computeTableHash(
      computeTableSnapshot(space.getTable(rk[name]), (f) => f.designType.toUpperCase()),
    );
    expect(hash).toBe(pin.since198 ?? pin.now);
    expect(pin.before === pin.now).toBe(name !== "RkItem");
    // the nav stop moves no relational hash
    expect(pin.since198 === undefined).toBe(family === "sql");
  });
});

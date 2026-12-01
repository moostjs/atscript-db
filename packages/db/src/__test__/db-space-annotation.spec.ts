import { describe, it, expect, beforeAll } from "vite-plus/test";

import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/space-table.as");
});

/**
 * `@db.space` compiles through the real parser (an unknown annotation would
 * fail fixture compilation) and lands in runtime metadata, where the manifest
 * generator and `@TableController` token binding read it.
 */
describe("@db.space annotation", () => {
  it("lands in runtime metadata", () => {
    expect(fx.AnalyticsEvent.metadata.get("db.space")).toBe("analytics");
  });

  it("is absent when not annotated (default space)", () => {
    expect(fx.DefaultSpaceUser.metadata.has("db.space")).toBe(false);
  });
});

describe("@db.space on a view over a spaced table", () => {
  it("is not inherited through extends: interface-level annotations are the view's own", () => {
    expect(fx.AnalyticsEventRow.metadata.has("db.space")).toBe(false);
    expect(fx.AnalyticsEventRow.metadata.has("db.table")).toBe(false);
    expect(fx.SpacedEventRow.metadata.get("db.space")).toBe("analytics");
  });

  it("while the fields come with their annotations", () => {
    expect(fx.AnalyticsEventRow.type.props.get("id").metadata.get("meta.id")).toBe(true);
  });
});

import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../index";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-source-field.as");
});

/** `path → viewSourceField.path` of every column of `type` (`undefined`: none). */
const sources = (space: DbSpace, type: unknown) =>
  Object.fromEntries(
    space
      .getView(type as never)
      .fieldDescriptors.filter((fd) => !fd.ignored)
      .map((fd) => [fd.path, fd.viewSourceField?.path]),
  );

describe("TDbFieldMeta.viewSourceField — the table field whose values a view column holds", () => {
  const spaces = [
    ["relational", () => new DbSpace(() => new MockAdapter())],
    ["document", () => new DbSpace(() => new NestedMockAdapter())],
  ] as const;

  it.each(spaces)(
    "%s: a chain ref, an untyped same-named field, an object's leaves and an inherited field read their table field",
    (kind, makeSpace) => {
      const space = makeSpace();
      expect(sources(space, fx.VsfRow)).toEqual({
        id: "id",
        openedAt: "openedAt",
        kind: "kind",
        ...(kind === "relational"
          ? { "address.city": "address.city" }
          : { address: "address", "address.city": "address.city" }),
        doubled: undefined,
        amount: "amount",
      });
      expect(sources(space, fx.VsfThin)).toMatchObject({ id: "id", openedAt: "openedAt" });
    },
  );

  it("is the table field's own node: its default and storage annotations", () => {
    const row = new DbSpace(() => new MockAdapter()).getView(fx.VsfRow);
    const fd = (path: string) => row.fieldDescriptors.find((d) => d.path === path)!;
    expect(fd("openedAt").viewSourceField).toMatchObject({
      designType: "number",
      defaultValue: { kind: "fn", fn: "now" },
    });
    expect(fd("amount").viewSourceField!.type.metadata.get("db.column.precision")).toEqual({
      precision: 12,
      scale: 4,
    });
    expect(fd("openedAt").viewSourceField!.type).toBe(fx.VsfEvent.type.props.get("openedAt"));
  });

  it("follows a view over a view to the table; a computed column there has none", () => {
    expect(sources(new DbSpace(() => new MockAdapter()), fx.VsfRowOfRows)).toEqual({
      id: "id",
      openedAt: "openedAt",
      doubled: undefined,
    });
  });

  it("min / max hold the field's values; count, countDistinct, sum and avg hold their own", () => {
    expect(sources(new DbSpace(() => new MockAdapter()), fx.VsfStats)).toEqual({
      kind: "kind",
      firstAt: "openedAt",
      lastAt: "openedAt",
      total: undefined,
      moments: undefined,
      amountSum: undefined,
      amountAvg: undefined,
    });
  });

  it("a table's fields have none", () => {
    const table = new DbSpace(() => new MockAdapter()).getTable(fx.VsfEvent);
    expect(table.fieldDescriptors.some((fd) => fd.viewSourceField)).toBe(false);
  });
});

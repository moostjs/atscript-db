import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../index";
import { computeTableHash, computeViewSnapshot } from "../schema/schema-hash";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// A view field that declares part of a nested object: on a nested-object
// adapter its mapping carries `pick`, so no renderer returns the object whole.
// Rows: db-memory's `narrowed-view.spec`.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-narrowed.as");
});

const mappingOf = (view: string, path: string) =>
  new DbSpace(() => new NestedMockAdapter())
    .getView(fx[view])
    .getViewColumnMappings()
    .find((m) => m.viewPath === path)!;

describe("getViewColumnMappings — part of a stored object", () => {
  it("lists the declared keys at every level, for plain and grouped views", () => {
    expect(mappingOf("VnSlimView", "profile")).toEqual({
      viewColumn: "profile",
      viewPath: "profile",
      sourceTable: "vn_accounts",
      sourceColumn: "profile",
      pick: { city: true, pin: true },
    });
    expect(mappingOf("VnGrouped", "profile").pick).toEqual({
      city: true,
      address: { zip: true },
      labels: true,
    });
  });

  it("a view over a view narrows what that view declares", () => {
    expect(mappingOf("VnOverSlim", "profile").pick).toEqual({ city: true });
  });

  it("an @db.ignore field is not declared; a JSON value is read whole", () => {
    expect(mappingOf("VnIgnored", "profile").pick).toEqual({ city: true });
    expect(mappingOf("VnIgnored", "settings").pick).toBeUndefined();
  });

  it("the whole object (a chain ref, also through a join) has no pick", () => {
    expect(mappingOf("VnJoined", "profile")).toMatchObject({ sourceTable: "vn_accounts" });
    expect(mappingOf("VnJoined", "profile").pick).toBeUndefined();
  });

  it("a relational adapter maps one column per declared leaf", () => {
    const mappings = new DbSpace(() => new MockAdapter())
      .getView(fx.VnSlimView)
      .getViewColumnMappings();
    expect(mappings.map((m) => [m.viewColumn, m.pick])).toEqual([
      ["id", undefined],
      ["profile__city", undefined],
      ["profile__pin", undefined],
    ]);
  });
});

describe("a sealed field declared again inside an object view field", () => {
  it("is write-only on the view, and nowhere else its named type is used", () => {
    for (const adapter of [() => new MockAdapter(), () => new NestedMockAdapter()]) {
      const space = new DbSpace(adapter);
      const sealed = (readable: { fieldDescriptors: readonly any[] }) =>
        readable.fieldDescriptors
          .filter((fd) => fd.type.metadata.has("db.writeOnly"))
          .map((fd) => fd.path);
      expect(sealed(space.getView(fx.VnSlimView))).toEqual(["profile.pin"]);
      expect(sealed(space.getTable(fx.VnPlain))).toEqual([]);
    }
    expect(fx.VnSlim.type.props.get("pin").metadata.has("db.writeOnly")).toBe(false);
  });
});

describe("computeViewSnapshot — part of a stored object", () => {
  const snapshotOf = (view: string, adapter: () => MockAdapter) =>
    computeViewSnapshot(new DbSpace(adapter).getView(fx[view]));

  it("records what is read of it, so a view whose narrowing changes is recreated", () => {
    const slim = snapshotOf("VnSlimView", () => new NestedMockAdapter());
    const column = slim.columns!.find((c) => c.column === "profile")!;
    expect(column.pick).toBe('["city","pin"]');
    const { pick: _, ...whole } = column;
    expect(computeTableHash({ ...slim, columns: [whole] })).not.toBe(
      computeTableHash({ ...slim, columns: [column] }),
    );
    const grouped = snapshotOf("VnGrouped", () => new NestedMockAdapter());
    expect(grouped.columns!.find((c) => c.column === "profile")!.pick).toBe(
      '[["address",["zip"]],"city","labels"]',
    );
  });

  it("is absent on a relational adapter and for a whole object", () => {
    const sql = snapshotOf("VnSlimView", () => new MockAdapter());
    const joined = snapshotOf("VnJoined", () => new NestedMockAdapter());
    expect([...sql.columns!, ...joined.columns!].filter((c) => "pick" in c)).toEqual([]);
  });
});

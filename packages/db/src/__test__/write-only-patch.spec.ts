import { beforeAll, describe, expect, it } from "vite-plus/test";

import { resolveArrayOps } from "../patch/array-ops-resolver";
import { decomposePatch } from "../patch/patch-decomposer";
import { writeOnlyPaths } from "../shared/write-only-paths";
import { AtscriptDbTable } from "../table/db-table";
import { DbSpace } from "../table/db-space";
import { buildDbValidator, buildValidationContext } from "../validator";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

/**
 * A client never reads a `@db.writeOnly` field back, so a patch that replaces
 * the object around one cannot carry it: what it leaves out keeps its stored
 * value. An explicit `null` clears it.
 */

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/write-only-patch.as");
});

const mailers = (adapter: MockAdapter): AtscriptDbTable<any> => {
  const space = new DbSpace(() => adapter);
  return space.getTable(fx.WoMailer) as AtscriptDbTable<any>;
};

it("writeOnlyPaths: the fields, everything inside a sealed object, the objects around one", () => {
  expect([...writeOnlyPaths(fx.WoMailer)].toSorted()).toEqual([
    "login",
    "login.secret",
    "merged",
    "merged.password",
    "relay",
    "relay.auth",
    "relay.auth.pass",
    "smtp",
    "smtp.auth",
    "smtp.auth.pass",
    "smtp.password",
    "vault",
    "vault.a",
    "vault.b",
  ]);
});

describe.each([
  ["columns per field", () => new MockAdapter()],
  ["nested documents", () => new NestedMockAdapter()],
])("a replaced object, %s", (_, make) => {
  const patch = (payload: Record<string, unknown>) =>
    decomposePatch({ id: 1, ...payload }, mailers(make()) as AtscriptDbTable);

  it("clears omitted fields, except the write-only ones and objects holding one", () => {
    const update = patch({ smtp: { host: "b" } });
    expect(update).toMatchObject({ "smtp.host": "b", "smtp.port": null });
    expect(Object.keys(update).filter((k) => /password|auth/.test(k))).toEqual([]);
    expect(Object.keys(update).filter((k) => k.startsWith("smtp.tls"))).not.toEqual([]);
  });

  it("does the same in an object inside the object", () => {
    const update = patch({ smtp: { host: "b", auth: { user: "u" } } });
    expect(update["smtp.auth.user"]).toBe("u");
    expect(Object.keys(update).filter((k) => /pass/.test(k))).toEqual([]);
  });

  it("writes a value and an explicit null", () => {
    expect(patch({ smtp: { host: "b", password: "new" } })["smtp.password"]).toBe("new");
    const cleared = patch({ smtp: { host: "b", password: null, auth: null } });
    expect(cleared["smtp.password"]).toBeNull();
    const auth = Object.entries(cleared).filter(([k]) => k.startsWith("smtp.auth"));
    expect(auth.length).toBeGreaterThan(0);
    expect(auth.every(([, v]) => v === null)).toBe(true);
  });

  it("clears everything when the object itself is set to null", () => {
    const cleared = Object.entries(patch({ smtp: null }));
    expect(cleared.length).toBeGreaterThan(0);
    expect(cleared.every(([, v]) => v === null)).toBe(true);
    if (cleared.length > 1) expect(cleared.map(([k]) => k)).toContain("smtp.password");
  });

  it("keeps what is omitted from an object sealed as a whole", () => {
    expect(patch({ vault: { a: "x" } })).toEqual({ "vault.a": "x" });
  });
});

describe("items of a keyed array", () => {
  const stored = {
    id: 1,
    keys: [
      { id: "k", label: "l", secret: "s", cfg: { url: "u", note: "n", token: "t" } },
      { id: "z", label: "z", secret: "zz" },
    ],
  };
  const apply = (keys: Record<string, unknown>) => {
    const table = mailers(new NestedMockAdapter()) as AtscriptDbTable;
    return resolveArrayOps(decomposePatch({ id: 1, keys }, table), stored, table).keys as any[];
  };

  it.each(["$update", "$upsert"])("%s keeps an omitted secret of the element it changes", (op) => {
    const [first, second] = apply({ [op]: [{ id: "k", cfg: { url: "u2" } }] });
    expect(first).toEqual({ id: "k", secret: "s", cfg: { url: "u2", token: "t" } });
    expect(second).toBe(stored.keys[1]);
  });

  it("writes a value and an explicit null", () => {
    const [first] = apply({ $update: [{ id: "k", secret: "new", cfg: null }] });
    expect(first).toEqual({ id: "k", secret: "new", cfg: null });
  });

  it("does not change the stored element or the sent item in place", () => {
    const item = { id: "k", cfg: { url: "u2" } };
    apply({ $update: [item] });
    expect(item).toEqual({ id: "k", cfg: { url: "u2" } });
    expect(stored.keys[0]).toMatchObject({ secret: "s", cfg: { url: "u", token: "t" } });
  });
});

describe("a required write-only field left out", () => {
  const accepts = (type: any, payload: Record<string, unknown>) => {
    const { flatMap, navFields } = buildValidationContext(type);
    return buildDbValidator(type, "patch").validate(payload, true, {
      mode: "patch",
      flatMap,
      navFields,
    });
  };

  it("passes the shared validator — the client cannot know the value", () => {
    expect(accepts(fx.WoMailer, { id: 1, login: { name: "n" } })).toBe(true);
    expect(accepts(fx.WoMailer, { id: 1, smtp: { host: "h", auth: { user: "u" } } })).toBe(true);
    expect(accepts(fx.WoOwner, { id: 1, mailer: { login: { name: "n" } } })).toBe(true);
    const item = { id: "k", cfg: { url: "u" } };
    expect(accepts(fx.WoMailer, { id: 1, keys: { $update: [item] } })).toBe(true);
  });

  it("still refuses a readable one, and a whole array or a new item without it", () => {
    expect(accepts(fx.WoMailer, { id: 1, login: { secret: "s" } })).toBe(false);
    expect(accepts(fx.WoMailer, { id: 1, keys: { $upsert: [{ id: "k" }] } })).toBe(false);
    expect(accepts(fx.WoMailer, { id: 1, keys: [{ id: "k" }] })).toBe(false);
    expect(accepts(fx.WoMailer, { id: 1, keys: { $update: [{ id: "k", cfg: {} }] } })).toBe(false);
  });

  it("is refused by an insert and a replace", async () => {
    const table = mailers(new NestedMockAdapter());
    const row = { id: 1, login: { name: "n" }, keys: [] };
    await expect(table.insertOne(row)).rejects.toMatchObject({
      errors: [{ path: "login.secret" }],
    });
    await expect(table.replaceOne(row)).rejects.toMatchObject({
      errors: [{ path: "login.secret" }],
    });
  });

  it("is refused by the table when the row has none, before any write", async () => {
    const adapter = new MockAdapter();
    const table = mailers(adapter);
    adapter.store.set("wo_mailers", [
      { id: 1, smtp__host: "h", smtp__auth__user: "u", smtp__auth__pass: "p" },
      { id: 2, smtp__host: "h", smtp__auth__user: null, smtp__auth__pass: null },
    ]);
    const patch = (id: number) => ({ id, smtp: { host: "h2", auth: { user: "v" } } });

    await table.updateOne(patch(1));
    expect(adapter.calls.filter((c) => c.method === "updateOne")).toHaveLength(1);

    await expect(table.updateOne(patch(2))).rejects.toMatchObject({
      name: "Validation Error",
      errors: [{ path: "smtp.auth.pass" }],
    });
    await expect(table.bulkUpdate([patch(1), patch(2)])).rejects.toMatchObject({
      errors: [{ path: "[1].smtp.auth.pass" }],
    });
    await expect(table.updateMany({}, { smtp: patch(2).smtp })).rejects.toMatchObject({
      errors: [{ path: "smtp.auth.pass" }],
    });
    expect(adapter.calls.filter((c) => c.method.startsWith("update"))).toHaveLength(1);
  });

  it("a required object holding the secret may be omitted too, when it is stored", async () => {
    const adapter = new MockAdapter();
    const table = mailers(adapter);
    adapter.store.set("wo_mailers", [
      { id: 1, relay__host: "h", relay__auth__user: "u", relay__auth__pass: "p" },
      { id: 2, relay__host: null, relay__auth__user: null, relay__auth__pass: null },
    ]);
    await table.updateOne({ id: 1, relay: { host: "h2" } });
    const update = adapter.calls.find((c) => c.method === "updateOne");
    expect(JSON.stringify(update)).toContain("relay__host");
    expect(JSON.stringify(update)).not.toContain("relay__auth");
    await expect(table.updateOne({ id: 2, relay: { host: "h2" } })).rejects.toMatchObject({
      errors: [{ path: "relay.auth" }],
    });
  });

  it("a patch that keeps everything it leaves out writes nothing", async () => {
    const adapter = new MockAdapter();
    const table = mailers(adapter);
    adapter.store.set("wo_mailers", [{ id: 1, vault__a: "a", merged__password: "p" }]);
    const none = { matchedCount: 1, modifiedCount: 0 };
    expect(await table.updateOne({ id: 1, vault: {} })).toEqual(none);
    expect(await table.bulkUpdate([{ id: 1, vault: {} }])).toEqual(none);
    expect(await table.updateMany({ id: 1 }, { vault: {} })).toEqual(none);
    expect(adapter.calls.filter((c) => /update/i.test(c.method))).toEqual([]);
    await table.updateOne({ id: 1, vault: { a: "b" } });
    expect(adapter.calls.at(-1)!.args[1]).toEqual({ vault__a: "b" });
  });

  it("asks the database nothing when every row holds the secret", async () => {
    const adapter = new MockAdapter();
    await mailers(adapter).updateOne({ id: 1, login: { name: "n" } });
    expect(adapter.calls.map((c) => c.method)).toEqual(["updateOne"]);
  });
});

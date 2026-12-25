/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { createAdapter as createMemory } from "@atscript/db-memory";
import { Post } from "@moostjs/event-http";
import { getMoostInfact, Inherit } from "moost";

import { AsDbController } from "../as-db.controller";
import { AsDbReadableController } from "../as-db-readable.controller";
import { ReadableController, TableController } from "../decorators";
import { DbAction } from "../actions/db-action.decorator";
import { DbActionIDs } from "../actions/db-action-ids.decorator";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

/**
 * A sealed leaf inside an array or a JSON value never leaves the server with
 * the value around it — through a view, a grouped query or a relation — and
 * `$actions=true` changes nothing in a row but the action lists.
 */

const SECRET = /PIN|KEY|TOKEN/;

const ROWS = [
  {
    id: 1,
    title: "t1",
    profile: { city: "C", note: "N", pin: "PIN" },
    items: [{ name: "i", key: "KEY" }],
    settings: {},
    cfg: { theme: "dark", token: "TOKEN" },
    pref: { lang: "en", zone: "utc" },
    ownerId: 1,
  },
  { id: 2, title: "t2", items: [], settings: {} },
  // a value only in the leaves a narrower `$select` leaves out
  {
    id: 3,
    title: "t3",
    profile: { city: "D", pin: "PIN" },
    items: [],
    pref: { lang: "de" },
    settings: {},
  },
];

// a sealed value only, no value, both
const VAULTS = [
  {
    id: 11,
    title: "v1",
    items: [],
    settings: { token: "TOKEN" },
    vault: { pin: "PIN" },
    ownerId: 2,
  },
  { id: 12, title: "v2", items: [], settings: {}, ownerId: 2 },
  {
    id: 13,
    title: "v3",
    items: [],
    settings: { color: "red", token: "TOKEN" },
    vault: { note: "n", pin: "PIN" },
    ownerId: 2,
  },
  { id: 14, title: "v4", items: [], settings: {}, vault: null, ownerId: 2 },
];

const REQUIRED = {
  whole: ["profile"],
  leaf: ["profile.city"],
  sealed: ["cfg"],
  json: ["pref"],
  both: ["profile.city", "profile", "title"],
};

describe.each([
  { name: "sqlite", create: () => createSqlite(":memory:"), sql: true },
  { name: "memory", create: () => createMemory(), sql: false },
])("sealed leaves inside a value — $name", ({ name, create, sql }) => {
  let send: THttpSend;
  let space: ReturnType<typeof createSqlite>;
  let judged: any[] = [];
  const get = (path: string) => send("GET", `/${name}-${path}`);

  beforeAll(async () => {
    await prepareFixtures();
    const { SiOwner, SiAcct, SiBadge, SiDeclared } = await import("./fixtures/sealed-inside.as");
    getMoostInfact()._cleanup();
    space = create() as ReturnType<typeof createSqlite>;
    if (sql)
      for (const t of [SiOwner, SiAcct, SiBadge, SiDeclared])
        await space.getAdapter(t).ensureTable();
    const accts = space.getTable(SiAcct);
    await space.getTable(SiOwner).insertMany([{ id: 1, name: "o" }] as never);
    await accts.insertMany(ROWS as never);

    @TableController(accts, `${name}-accts`)
    @Inherit()
    class Accts extends AsDbController {}

    // `title` and leaves of the JSON values are hidden from this caller
    @TableController(accts, `${name}-hiding`)
    @Inherit()
    class Hiding extends AsDbController {
      protected override hasField(path: string) {
        return super.hasField(path) && !["pref.zone", "cfg.token", "title"].includes(path);
      }
    }

    // a role that may not see `badge.code` of the related rows
    @TableController(space.getTable(SiOwner), `${name}-veiled`)
    @Inherit()
    class Veiled extends AsDbController {
      protected override hasField(path: string) {
        return super.hasField(path) && path !== "badges.badge.code";
      }
      protected override validateControls(controls: any, type: any) {
        for (const entry of controls.$with ?? []) {
          entry.controls = { ...entry.controls, $select: { "badge.code": 0 } };
        }
        return super.validateControls(controls, type);
      }
    }

    @TableController(space.getTable(SiBadge), `${name}-badges`)
    @Inherit()
    class Badges extends AsDbController {}

    @TableController(space.getTable(SiOwner), `${name}-owners`)
    @Inherit()
    class Owners extends AsDbController {}

    @ReadableController(space.getView(SiDeclared) as never, `${name}-declared`)
    @Inherit()
    class Declared extends AsDbReadableController {}

    const acting = Object.entries(REQUIRED).map(([key, requiredFields]) => {
      @TableController(accts, `${name}-act-${key}`)
      @Inherit()
      class Acting extends AsDbController {
        @Post("actions/ship")
        @DbAction("ship", {
          label: "Ship",
          requiredFields,
          disabled: (rows: any[]) => {
            judged = rows.map((row) => structuredClone(row));
            return rows.map((row) => row.id === 2);
          },
        } as never)
        ship(@DbActionIDs() ids: unknown[]) {
          return { ids };
        }
      }
      return Acting;
    });
    send = await bootHttp(Accts, Hiding, Veiled, Badges, Owners, Declared, ...acting);
  });

  afterAll(() => space.close());

  /** The rows' array and JSON value with a sealed leaf: left out where they are read whole. */
  const expectSealed = (row: any) => {
    expect(row).not.toHaveProperty("items");
    if (sql) expect(row).not.toHaveProperty("cfg");
    else expect(row.cfg).toEqual({ theme: "dark" });
  };

  describe("a view", () => {
    it("is refused when it takes an array whole without declaring its sealed leaf", async () => {
      const { SiAcct, SiPart } = await import("./fixtures/sealed-inside.as");
      const other = create();
      other.getTable(SiAcct);
      expect(() => other.getView(SiPart).fieldDescriptors).toThrow(/items\.key/);
      await other.close();
    });

    it.each(["", "$select=id,items,cfg", "$select=-title"])("query?%s", async (q) => {
      const res = await get(`declared/query?$sort=id&${q}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(SECRET);
      expectSealed(res.body[0]);
    });

    it.each([
      "$groupBy=items&$select=items",
      "$groupBy=id&$select=id,max(cfg):m",
      "items.key=KEY",
      "cfg.token=TOKEN",
    ])("refuses query?%s", async (q) => {
      const res = await get(`declared/query?${q}`);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toMatch(/TOKEN|dark/);
    });
  });

  it.each(["", "$select=id,items,cfg", "$select=-title", "$select=cfg,items"])(
    "the bound table, query?%s",
    async (q) => {
      for (const path of ["query?$sort=id&", "one/1?"]) {
        const res = await get(`accts/${path}${q}`);
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toMatch(SECRET);
        expectSealed(Array.isArray(res.body) ? res.body[0] : res.body);
      }
    },
  );

  describe("a relation", () => {
    it.each([
      "$with=accts",
      "$with=accts($select=id,items,cfg)",
      "$with=accts($select=cfg,items)",
      "$with=accts($select=-title)",
    ])("query?%s", async (q) => {
      const res = await get(`owners/query?${q}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(SECRET);
      expectSealed(res.body[0].accts[0]);
    });

    it("keeps the unsealed fields of a selected object", async () => {
      const res = await get("owners/query?$with=accts($select=profile)");
      expect(res.body[0].accts[0].profile).toEqual({ city: "C", note: "N" });
    });
  });

  describe("an object with a sealed value only", () => {
    let tables: any[];
    beforeAll(async () => {
      const { SiOwner, SiAcct } = await import("./fixtures/sealed-inside.as");
      tables = [space.getTable(SiOwner), space.getTable(SiAcct)];
      await tables[0].insertMany([{ id: 2, name: "p" }]);
      await tables[1].insertMany(VAULTS);
    });
    afterAll(async () => {
      await tables[1].deleteMany({ ownerId: 2 });
      await tables[0].deleteMany({ id: 2 });
    });

    // `{}` where another row has no key would tell that the sealed leaf has a value
    it.each(["$sort=id", "$sort=id&$select=-title", "$sort=id&$select=-ownerId", "$select=vault"])(
      "reads as one without a value: $with=accts(%s)",
      async (q) => {
        const rows = (await get(`owners/query?id=2&$with=accts(${q})`)).body[0].accts;
        expect(rows).toHaveLength(4);
        const [sealedOnly, none, both, stored] = rows;
        for (const row of [none, stored]) {
          expect("vault" in sealedOnly).toBe("vault" in row);
          expect(sealedOnly.vault).toEqual(row.vault);
        }
        expect(both.vault).toEqual({ note: "n" });
        // (a required object is in every row, and stays there)
        if (!q.includes("=vault")) {
          expect(rows.map((row: any) => row.settings)).toEqual([{}, {}, { color: "red" }, {}]);
        }
        expect("title" in both).toBe(!/-title|=vault/.test(q));
        expect("ownerId" in both).toBe(!q.includes("-ownerId"));
        const root = (await get(`accts/query?ownerId=2&$sort=id&${q}`)).body;
        expect(rows.map((row: any) => row.vault)).toEqual(root.map((row: any) => row.vault));
      },
    );
  });

  it("an object with a hidden value only reads as one without a value", async () => {
    const { SiBadge } = await import("./fixtures/sealed-inside.as");
    const badges = [{ code: "HID" }, undefined, null, { code: "HID", color: "red" }];
    const rows = badges.map((badge, i) => ({ id: i + 1, badge, ownerId: 1 }));
    await space.getTable(SiBadge).insertMany(rows as never);
    const body = (await get("veiled/query?id=1&$with=badges($sort=id)")).body[0].badges;
    expect(body).toHaveLength(4);
    expect(JSON.stringify(body)).not.toContain("HID");
    const [hiddenOnly, none, stored, both] = body;
    for (const row of [none, stored]) {
      expect("badge" in hiddenOnly).toBe("badge" in row);
      expect(hiddenOnly.badge).toEqual(row.badge);
    }
    expect(both.badge).toEqual({ color: "red" });
    // a caller who sees everything in it gets the object as it is stored
    expect((await get("badges/query?$sort=id")).body[2].badge).toBeNull();
  });

  describe("a grouped query", () => {
    const refused = async (path: string, q: string, field: string, code: string) => {
      const res = await get(`${path}/query?${q}`);
      expect(res.status).toBe(400);
      expect(res.body.errors[0]).toMatchObject({ path: field, code });
      expect(JSON.stringify(res.body)).not.toMatch(SECRET);
    };

    it.each([
      ["$groupBy=items&$select=items", "items"],
      ["$groupBy=cfg&$select=cfg,count(*)", "cfg"],
      ["$groupBy=cfg.token&$select=cfg.token", "cfg.token"],
      ["$groupBy=profile&$select=profile", "profile"],
      ["$groupBy=title&$select=title,max(cfg):m", "cfg"],
      ["$groupBy=title&$select=title,countDistinct(items):m", "items"],
      ["$groupBy=title&$select=title,first(cfg):m&$rowOrder=id", "cfg"],
      ["$groupBy=title&$select=title,first(id):m&$rowOrder=cfg", "cfg"],
      ["$select=max(cfg):m", "cfg"],
      ["$select=count(*):n&$from=($groupBy=cfg&$select=cfg)", "cfg"],
      ["$select=max(m):n&$from=($groupBy=title&$select=title,max(items):m)", "items"],
    ])("refuses %s", (q, field) => {
      const code =
        field === "cfg.token"
          ? "FIELD_WRITE_ONLY"
          : field === "profile"
            ? "FIELD_NESTED_OBJECT"
            : "FIELD_NOT_PERMITTED";
      return refused("accts", q, field, code);
    });

    it("refuses a value holding a leaf hasField hides, and names no hidden field", async () => {
      await refused("hiding", "$groupBy=pref&$select=pref", "pref", "FIELD_NOT_PERMITTED");
      await refused("hiding", "$groupBy=id&$select=id,max(pref):m", "pref", "FIELD_NOT_PERMITTED");
      await refused(
        "hiding",
        "$select=count(*):n&$from=($groupBy=pref&$select=pref)",
        "pref",
        "FIELD_NOT_PERMITTED",
      );
      for (const q of ["$groupBy=cfg&$select=cfg", "$select=max(cfg):m"]) {
        await refused("hiding", q, "cfg", "FIELD_NOT_PERMITTED");
        expect(JSON.stringify((await get(`hiding/query?${q}`)).body)).not.toContain("token");
      }
      await refused("hiding", "$groupBy=title&$select=title", "title", "UNKNOWN_FIELD");
    });

    it("groups by what holds nothing sealed", async () => {
      const res = await get("accts/query?$groupBy=title&$select=title,count(*):n&$sort=title");
      expect(res.body).toEqual(ROWS.map((row) => ({ title: row.title, n: 1 })));
    });
  });

  describe("$actions=true returns the rows of the plain read", () => {
    const SELECTS = [
      "",
      "$select=id",
      "$select=title",
      "$select=profile",
      "$select=profile.city",
      "$select=profile.note",
      "$select=profile.note,profile.city",
      "$select=-profile.city",
      "$select=-profile.note",
      "$select=-profile",
      "$select=-title",
      "$select=cfg",
      "$select=items",
      "$select=pref",
      "$select=-pref",
      ...(sql ? [] : ["$select=pref.zone", "$select=-pref.lang"]),
    ];
    const cases = Object.keys(REQUIRED).flatMap((key) => SELECTS.map((q) => [key, q] as const));

    it.each(cases)("requiredFields: %s, query?%s", async (key, q) => {
      const plain = await get(`act-${key}/query?$sort=id&${q}`);
      const res = await get(`act-${key}/query?$sort=id&$actions=true&${q}`);
      expect(plain.status).toBe(200);
      const rows = (res.body as any[]).map(({ $actions, ...row }) => {
        expect($actions).toEqual(row.id === 2 ? [] : ["ship"]);
        return row;
      });
      expect(rows).toEqual(plain.body);
      expect(JSON.stringify(res.body)).not.toMatch(SECRET);
    });

    it("judges the action on the whole object, whatever part the caller selected", async () => {
      await get("act-whole/query?id=1&$actions=true&$select=profile.note");
      expect(judged[0].profile).toEqual({ city: "C", note: "N", pin: "PIN" });
      await get("act-sealed/query?id=1&$actions=true&$select=cfg");
      expect(judged[0].cfg).toEqual({ theme: "dark", token: "TOKEN" });
    });
  });

  it.each([
    "accts/query?$sort=id&$limit=",
    "accts/query?$limit=&$sort=id",
    "accts/query?$sort=id&$skip=",
    "accts/query?$sort=id&%24limit=&$skip=",
  ])("an empty row count is not given: %s", async (path) => {
    expect((await get(path)).body.map((row: any) => row.id)).toEqual([1, 2, 3]);
  });

  it("an empty row count inside $with is not given", async () => {
    for (const nested of ["$limit=", "$select=id&$limit=", "$skip=&$select=id"]) {
      const res = await get(`owners/query?$with=accts(${nested})`);
      expect([nested, res.status, res.body.message]).toEqual([nested, 200, undefined]);
      expect(res.body[0].accts).toHaveLength(1);
    }
  });
});

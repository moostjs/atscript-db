/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import type { UniqueryControls } from "@atscript/db";
import { getMoostInfact, Inherit } from "moost";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { AsDbReadableController } from "../as-db-readable.controller";
import { ReadableController } from "../decorators";
import { bootHttp, createMockApp, prepareFixtures, type THttpSend } from "./test-utils";

// WHY: `$select=-id` on a view without a preferred id excluded every column the
// caller may read; with the write-only ones excluded as well nothing was left,
// and a SQL adapter read `*`: a client got the write-only values.

let fx: Record<string, any>;
const PIN = 987_654;
const SECRETS = [
  String(PIN),
  String(PIN * 2),
  "SECRETZIP",
  "SECRETTOKEN",
  "SECRETNOTE",
  "MASKEDNAME",
];
type Model = "SnView" | "SnLog" | "SnSecret" | "SnNote";
const spaces = {
  sqlite: () => createSqlite(":memory:"),
  memory: () => createMemory(),
};
let seq = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/select-nothing.as");
  fx.SnCarrier.type.props.get("id").metadata.set("db.writeOnly", true);
});

async function boot(space: keyof typeof spaces, model: Model, mask: string[] = []) {
  getMoostInfact()._cleanup();
  const db = spaces[space]();
  const secrets = db.getTable(fx.SnSecret);
  const log = db.getTable(fx.SnLog);
  const notes = db.getTable(fx.SnNote);
  const carriers = db.getTable(fx.SnCarrier);
  for (const table of [secrets, log, carriers, notes]) await table.ensureTable();
  await secrets.insertOne({
    id: 1,
    name: "MASKEDNAME",
    pin: PIN,
    address: { city: "Rome", zip: "SECRETZIP" },
    extra: { open: "yes" },
  } as never);
  await carriers.insertOne({ id: "SECRETKEY", label: "post" } as never);
  const note = { id: 1, text: "hello", token: "SECRETNOTE", secretId: 1, carrierId: "SECRETKEY" };
  await notes.insertOne(note as never);
  await log.insertOne({ line: "started", token: "SECRETTOKEN" } as never);
  const readable =
    { SnLog: log, SnSecret: secrets, SnNote: notes, SnView: undefined }[model] ??
    db.getView(fx.SnView);
  if (model === "SnView") await (readable as any).dbAdapter.ensureTable?.();
  const prefix = `sn${++seq}`;

  @ReadableController(readable as never, prefix)
  @Inherit()
  class Rows extends AsDbReadableController<any> {
    // A permission mask: the masked fields are left out of whatever is asked.
    protected override transformProjection(
      select?: UniqueryControls["$select"],
    ): UniqueryControls["$select"] | undefined {
      if (mask.length === 0) return select;
      if (Array.isArray(select)) {
        const kept = select.filter((item) => !mask.includes(item as string));
        if (kept.length > 0) return kept;
      }
      const excluded = Array.isArray(select) ? {} : { ...(select as Record<string, 0>) };
      for (const path of mask) excluded[path] = 0;
      return excluded as UniqueryControls["$select"];
    }
  }
  const http = await bootHttp(Rows);
  const send = (select: string) => query(http, `/${prefix}/query?$select=${select}`);
  send.get = (path: string) => query(http, `/${prefix}${path}`);
  return send;
}

async function query(http: THttpSend, path: string) {
  const { status, body } = await http("GET", path);
  return { status, body };
}

const MIXED = {
  status: 400,
  body: { errors: [{ message: "Mixed inclusion/exclusion $select maps are not supported" }] },
};

const PATHS = {
  SnSecret: ["id", "name", "pin", "address", "address.city", "address.zip", "extra"],
  SnView: ["id", "name", "pin", "address", "address.city", "address.zip", "extra", "doubled"],
  SnLog: ["line", "token"],
};
function subsets(paths: string[]): string[][] {
  return paths.reduce<string[][]>((all, p) => [...all, ...all.map((s) => [...s, p])], [[]]);
}

for (const space of ["sqlite", "memory"] as const) {
  describe(space, () => {
    // (the memory adapter reads no view with a computed column)
    const models =
      space === "sqlite"
        ? (["SnView", "SnLog", "SnSecret"] as const)
        : (["SnLog", "SnSecret"] as const);
    for (const model of models) {
      it(`${model}: no $select, plain, excluding or mixed, reads a write-only or masked column`, async () => {
        const send = await boot(space, model, ["name"]);
        const leaks: string[] = [];
        for (const set of subsets(PATHS[model]).filter((s) => s.length > 0)) {
          const [first, ...rest] = set;
          const minus = (paths: string[]) => paths.map((p) => `-${p}`);
          for (const select of [
            set.join(","),
            minus(set).join(","),
            // mixed: a sealed field first, last, and among exclusions
            [first, ...minus(rest)].join(","),
            [`-${first}`, ...rest].join(","),
          ]) {
            const res = await send(select);
            const text = JSON.stringify(res.body);
            if (![200, 400].includes(res.status)) leaks.push(`${select}: ${res.status} ${text}`);
            if (SECRETS.some((secret) => text.includes(secret))) leaks.push(`${select}: ${text}`);
          }
        }
        expect(leaks).toEqual([]);
      });
    }

    it("an exclusion of every readable field is refused", async () => {
      const send = await boot(space, "SnLog");
      expect(await send("line")).toEqual({ status: 200, body: [{ line: "started" }] });
      expect(await send("-token")).toMatchObject({ status: 200, body: [{ line: "started" }] });
      expect(await send("-line")).toMatchObject({
        status: 400,
        body: { errors: [{ path: "$select", message: "it excludes every field" }] },
      });
    });

    it("only sealed fields asked for: the row's id, or a refusal, never the other columns", async () => {
      const table = await boot(space, "SnSecret", ["name"]);
      expect(await table("pin")).toEqual({ status: 200, body: [{ id: 1 }] });
      expect(await table("pin,address.zip")).toEqual({ status: 200, body: [{ id: 1 }] });
      // the id always comes along, so excluding every field leaves it
      expect(await table("-id,-address,-extra")).toEqual({ status: 200, body: [{ id: 1 }] });
      const noId = await boot(space, "SnLog", ["line"]);
      expect(await noId("token")).toMatchObject({
        status: 400,
        body: { errors: [{ path: "$select", message: "it names no readable field" }] },
      });
    });

    it("only the write-only key of a `$with` target asked for: a refusal, never the key", async () => {
      const { get } = await boot(space, "SnNote");
      expect(await get("/query?$select=text&$with=carrier($select=id)")).toMatchObject({
        status: 400,
        body: { errors: [{ message: "it names no readable field" }] },
      });
      const res = await get("/query?$select=text&$with=carrier($select=id,label)");
      expect(res.status).toBe(200);
      expect(res.body[0].carrier).toEqual({ label: "post" });
    });

    it("a mix of plain and excluded fields is refused without a preferred id too", async () => {
      const send = await boot(space, "SnLog");
      expect(await send("-token,line")).toMatchObject(MIXED);
    });

    it("a mixed $select is refused on every read, at every $with level", async () => {
      const { get } = await boot(space, "SnSecret");
      for (const path of [
        "/query?$select=pin,-name",
        "/query?$select=-pin,name",
        "/pages?$select=pin,-name",
        "/one/1?$select=pin,-name",
        "/query?$with=notes($select=token,-text)",
        "/pages?$with=notes($select=-text,token)",
        "/one/1?$with=notes($select=token,-text)",
        "/query?$with=notes($with=secret($select=pin,-name))",
      ]) {
        expect(await get(path), path).toMatchObject(MIXED);
      }
      const joined = await get("/query?$with=notes($select=token)");
      expect(joined.status).toBe(200);
      expect(JSON.stringify(joined.body)).not.toContain("SECRETNOTE");
    });

    it("the table's own read: an excluded object takes its leaves along", async () => {
      const table = spaces[space]().getTable(fx.SnSecret) as any;
      await table.ensureTable();
      const address = { city: "Rome", zip: "1" };
      await table.insertOne({ id: 1, name: "a", pin: PIN, address, extra: { open: "yes" } });
      const read = ($select: object) => table.findMany({ filter: {}, controls: { $select } });
      expect(await read({ name: 0, pin: 0, address: 0, extra: 0 })).toEqual([{ id: 1 }]);
      await expect(read({ id: 0, name: 0, pin: 0, address: 0, extra: 0 })).rejects.toThrow(
        "it excludes every field",
      );
    });

    it("the table's own aggregate: an empty list is the keys, a map is refused", async () => {
      const table = spaces[space]().getTable(fx.SnSecret) as any;
      await table.ensureTable();
      const row = { address: { city: "Rome", zip: "1" }, extra: { open: "yes" } };
      await table.insertMany([
        { id: 1, name: "a", pin: PIN, ...row },
        { id: 2, name: "a", pin: PIN, ...row },
      ]);
      const read = ($groupBy: string[], $select: unknown) =>
        table.aggregate({ filter: {}, controls: { $groupBy, $select } });
      expect(await read(["name"], [])).toEqual([{ name: "a" }]);
      await expect(read(["name"], { name: 0 })).rejects.toThrow(
        "An aggregate lists what it selects",
      );
      // without a key there is nothing to list
      const nothing = "selects at least one field or function";
      await expect(read([], [])).rejects.toThrow(nothing);
      const $from = { $groupBy: ["name"], $select: ["name"] };
      await expect(table.aggregate({ filter: {}, controls: { $from } })).rejects.toThrow(nothing);
    });

    it("a grouped query with nothing selected lists its keys, never the whole row", async () => {
      const { get } = await boot(space, "SnSecret");
      const keys = { status: 200, body: [{ name: "MASKEDNAME" }] };
      expect(await get("/query?$groupBy=name")).toEqual(keys);
      expect(await get("/query?$groupBy=name&$select=")).toEqual(keys);
      expect(await get("/query?$groupBy=name&$select=-name")).toMatchObject({
        status: 400,
        body: { errors: [{ path: "$select" }] },
      });
    });
  });
}

it("a field that identifies the row cannot be write-only", async () => {
  getMoostInfact()._cleanup();
  const table = createSqlite(":memory:").getTable(fx.SnSealedId);
  expect(() => new AsDbReadableController(createMockApp(), table as never)).toThrow(
    '"code" identifies the rows of "sn_sealed_id", so it cannot be @db.writeOnly',
  );
});

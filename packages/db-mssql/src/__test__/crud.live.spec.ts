import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// The adapter against a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): identities and explicit ids, multi-row inserts
// past the parameter cap, reads and paging, bounded and keyed writes,
// conflicts and foreign keys, the created schema.

const DB = "atscript_1b_crud";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);
/** The skus of the items `filter` matches, by id. */
const skus = async (filter: Record<string, unknown>) =>
  ((await table(fx.MsItem).findMany({ filter, controls: { $sort: { id: 1 } } })) as any[]).map(
    (r) => r.sku,
  );

const tables = () => [
  fx.MsCategory,
  fx.MsItem,
  fx.MsSeq,
  fx.MsCode,
  fx.MsCounter,
  fx.MsOrder,
  fx.MsNode,
];

describe.skipIf(!reachable)("[mssql live] CRUD", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/crud.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run(tables(), { force: true });
    expect(result.status).toBe("synced");
    expect(result.entries.flatMap((e: any) => e.errors ?? [])).toEqual([]);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    // TRUNCATE restarts the identities
    await driver.exec(
      `TRUNCATE TABLE "ms_shop"."ms_orders"; TRUNCATE TABLE "ms_items"; DELETE FROM "ms_categories"; ` +
        `TRUNCATE TABLE "ms_seq"; TRUNCATE TABLE "ms_codes"; TRUNCATE TABLE "ms_counters"; ` +
        `UPDATE "ms_nodes" SET "parentId" = NULL; DELETE FROM "ms_nodes"`,
    );
  });

  describe("schema", () => {
    it("syncs again as up to date; ensureTable is idempotent", async () => {
      const again = await new SchemaSync(space).run(tables());
      expect(again.status).toBe("up-to-date");
      await table(fx.MsItem).ensureTable();
      await table(fx.MsOrder).ensureTable();
    });

    it("names its constraints and filters the unique index of a field that may be empty", async () => {
      const objects = await driver.all<{ name: string }>(
        `SELECT name AS "name" FROM sys.objects WHERE parent_object_id = OBJECT_ID(N'ms_items') ORDER BY name`,
      );
      expect(objects.map((o) => o.name)).toEqual([
        "DF_ms_items_active",
        "DF_ms_items_createdAt",
        "FK_ms_items_categoryId",
        "PK_ms_items",
      ]);
      const indexes = await driver.all<{ name: string; filter: string | null; uq: boolean }>(
        `SELECT name AS "name", filter_definition AS "filter", is_unique AS "uq" FROM sys.indexes ` +
          `WHERE object_id = OBJECT_ID(N'ms_items') AND name LIKE N'atscript%' ORDER BY name`,
      );
      expect(indexes).toEqual([
        { name: "atscript__plain__ms_items_rank", filter: null, uq: false },
        { name: "atscript__unique__ms_items_code", filter: "([code] IS NOT NULL)", uq: true },
        { name: "atscript__unique__ms_items_sku", filter: null, uq: true },
      ]);
      expect(await table(fx.MsOrder).getAdapter().tableExists()).toBe(true);
    });

    // WHY: rule 22 replaced rule 8's refusal (the as-test nested-deep model, ND.1–ND.7).
    it("builds a foreign key to a unique field that may be empty: that field's index is plain", async () => {
      // (the whole inventory: a table left out of a run is dropped)
      const result = await new SchemaSync(space).run(
        [...tables(), fx.MsRefTarget, fx.MsRefSource],
        {
          force: true,
        },
      );
      expect(result.entries.flatMap((e: any) => e.errors ?? [])).toEqual([]);
      const index = await driver.get<{ filter: string | null }>(
        `SELECT filter_definition AS "filter" FROM sys.indexes WHERE object_id = OBJECT_ID(N'ms_ref_targets') AND is_unique = 1 AND is_primary_key = 0`,
      );
      expect(index).toEqual({ filter: null });
      const fk = await driver.get<{ name: string }>(
        `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'ms_ref_sources')`,
      );
      expect(fk?.name).toBe("FK_ms_ref_sources_targetCode");
    });
  });

  describe("inserts and ids", () => {
    it("insertOne reports the generated id; insertMany keeps the rows' order over 1,000 rows", async () => {
      const items = table(fx.MsItem);
      const one = await items.insertOne({ sku: "s0" });
      expect(one.insertedId).toBe(1);
      const rows = Array.from({ length: 1200 }, (_, i) => ({ sku: `s${i + 1}`, rank: i }));
      const many = await items.insertMany(rows);
      expect(many.insertedIds).toEqual(rows.map((_, i) => i + 2));
      const read = await items.findMany({
        filter: { id: { $in: [2, 700, 1201] } },
        controls: { $sort: { id: 1 } },
      });
      expect(read.map((r: any) => [r.id, r.sku, r.rank])).toEqual([
        [2, "s1", 0],
        [700, "s699", 698],
        [1201, "s1200", 1199],
      ]);
    });

    it("explicit ids go through IDENTITY_INSERT; generated ones continue past them", async () => {
      const items = table(fx.MsItem);
      expect((await items.insertOne({ id: 602, sku: "a" })).insertedId).toBe(602);
      expect((await items.insertOne({ sku: "b" })).insertedId).toBe(603);
      const mixed = await items.insertMany([
        { id: 900, sku: "c" },
        { sku: "d" },
        { sku: "e" },
        { id: 950, sku: "f" },
        { sku: "g" },
      ]);
      expect(mixed.insertedIds).toEqual([900, 901, 902, 950, 951]);
      const all = await items.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
      expect(all.map((r: any) => `${r.id}:${r.sku}`)).toEqual([
        "602:a",
        "603:b",
        "900:c",
        "901:d",
        "902:e",
        "950:f",
        "951:g",
      ]);
    });

    it("inserts 2,500 rows past the 2,098-parameter cap, in one transaction", async () => {
      const codes = table(fx.MsCode);
      const rows = Array.from({ length: 2500 }, (_, i) => ({
        code: `c${i}`,
        label: `l${i}`,
        ...(i % 2 ? { note: `n${i}` } : {}),
      }));
      const result = await codes.insertMany(rows);
      expect(result.insertedCount).toBe(2500);
      expect(result.insertedIds[2499]).toBe("c2499");
      expect(await codes.count({ filter: {} })).toBe(2500);
      // a left-out note takes its default
      expect(await codes.findById("c0")).toMatchObject({ note: "n/a" });
      expect(await codes.findById("c1")).toMatchObject({ note: "n1" });
    });

    it("rows without columns insert one each; defaults fill in", async () => {
      const counters = table(fx.MsCounter);
      const before = Date.now();
      const result = await counters.insertMany([{}, {}, { hits: 3 }]);
      expect(result.insertedIds).toEqual([1000, 1001, 1002]);
      const rows = await counters.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
      expect(rows.map((r: any) => r.hits)).toEqual([null, null, 3]);
      for (const row of rows as any[]) {
        expect(row.at).toBeGreaterThanOrEqual(before - 5000);
        expect(row.at).toBeLessThanOrEqual(Date.now() + 5000);
      }
    });

    it("a composite key reports its identity part", async () => {
      const seq = table(fx.MsSeq);
      expect((await seq.insertOne({ tenant: "t", label: "a" })).insertedId).toEqual({
        tenant: "t",
        seq: 100,
      });
      const many = await seq.insertMany([
        { tenant: "u", label: "b" },
        { tenant: "t", label: "c" },
      ]);
      expect(many.insertedIds).toEqual([
        { tenant: "u", seq: 101 },
        { tenant: "t", seq: 102 },
      ]);
    });

    it("a long identity in another schema", async () => {
      await table(fx.MsCategory).insertOne({ id: 1, name: "c" });
      const orders = table(fx.MsOrder);
      const result = await orders.insertMany([{ categoryId: 1 }, { categoryId: 1, note: "x" }]);
      expect(result.insertedIds).toEqual(["1", "2"]);
      expect(await orders.findById("2")).toMatchObject({ id: "2", note: "x", version: 0 });
    });
  });

  describe("reads", () => {
    beforeEach(async () => {
      await table(fx.MsCode).insertMany([
        { code: "a", label: "1", note: "x" },
        { code: "b", label: "2", note: null },
        { code: "c", label: "3", note: "y" },
        { code: "d", label: "4", note: null },
      ]);
    });

    it("$limit: 0 returns no rows; paging without a sort returns a page", async () => {
      const codes = table(fx.MsCode);
      expect(await codes.findMany({ filter: {}, controls: { $limit: 0 } })).toEqual([]);
      const page = await codes.findMany({ filter: {}, controls: { $limit: 2, $skip: 1 } });
      expect(page).toHaveLength(2);
      expect(await codes.findMany({ filter: {}, controls: { $skip: 3 } })).toHaveLength(1);
      const { data, count } = await codes.findManyWithCount({
        filter: {},
        controls: { $limit: 0 },
      });
      expect([data, count]).toEqual([[], 4]);
    });

    it("sorts with NULL placement; compares text case-insensitively and ignoring trailing spaces", async () => {
      const codes = table(fx.MsCode);
      const order = async (controls: Record<string, unknown>) =>
        ((await codes.findMany({ filter: {}, controls })) as any[]).map((r) => r.code).join("");
      expect(await order({ $sort: { note: 1, code: 1 } })).toBe("bdac");
      expect(await order({ $sort: { note: 1, code: 1 }, $nulls: { note: "last" } })).toBe("acbd");
      expect(await order({ $sort: { note: -1, code: 1 }, $nulls: { note: "first" } })).toBe("bdca");
      expect(await codes.count({ filter: { note: "X " } })).toBe(1);
      expect(await codes.findOne({ filter: { code: "C" }, controls: {} })).toMatchObject({
        code: "c",
      });
    });

    it("$in lists past 200 values", async () => {
      const codes = table(fx.MsCode);
      const list = ["a", "c", ...Array.from({ length: 300 }, (_, i) => `z${i}`)];
      expect(await codes.count({ filter: { code: { $in: list } } })).toBe(2);
      expect(await codes.count({ filter: { code: { $nin: list } } })).toBe(2);
    });
  });

  describe("writes", () => {
    it("updates and replaces by id with the IDENTITY left out; deletes", async () => {
      const items = table(fx.MsItem);
      const { insertedId: id } = await items.insertOne({ sku: "a", title: "t", rank: 1 });
      await items.updateOne({ id, title: "u" });
      expect(await items.findById(id)).toMatchObject({ title: "u", rank: 1 });
      await items.replaceOne({ id, sku: "a2", active: false });
      const replaced = await items.findById(id);
      expect(replaced).toMatchObject({ id, sku: "a2", active: false, title: null, rank: null });
      expect(replaced.createdAt).toBeGreaterThan(0);
      expect(await items.deleteOne(id)).toMatchObject({ deletedCount: 1 });
      expect(await items.count({ filter: {} })).toBe(0);
    });

    it("updateMany / deleteMany by filter, bounded", async () => {
      const items = table(fx.MsItem);
      await items.insertMany([1, 2, 3, 4, 5].map((n) => ({ sku: `s${n}`, rank: n })));
      expect(
        await items.updateMany(
          { rank: { $gt: 1 } },
          { title: "x" },
          { limit: 2, sort: { rank: -1 } },
        ),
      ).toMatchObject({ matchedCount: 2 });
      const titled = await items.findMany({
        filter: { title: "x" },
        controls: { $sort: { rank: 1 } },
      });
      expect(titled.map((r: any) => r.rank)).toEqual([4, 5]);
      expect(
        await items.deleteMany({ title: { $exists: false } }, { limit: 1, sort: { rank: 1 } }),
      ).toMatchObject({
        deletedCount: 1,
      });
      expect(await items.count({ filter: {} })).toBe(4);
    });

    it("compare-and-set on the version column", async () => {
      await table(fx.MsCategory).insertOne({ id: 1, name: "c" });
      const orders = table(fx.MsOrder);
      const { insertedId: id } = await orders.insertOne({ categoryId: 1 });
      await orders.updateOne({ id, note: "a", $cas: { version: 0 } });
      expect(await orders.findById(id)).toMatchObject({ note: "a", version: 1 });
      expect(await orders.updateOne({ id, note: "b", $cas: { version: 0 } })).toMatchObject({
        matchedCount: 0,
      });
      expect(await orders.findById(id)).toMatchObject({ note: "a", version: 1 });
    });

    it("decimals keep their exact digits and compare at the comparand's scale", async () => {
      const items = table(fx.MsItem);
      await items.insertMany([
        { sku: "a", price: "12.5" },
        { sku: "b", price: "5" },
        { sku: "c", price: "1.005" },
        { sku: "d" },
      ]);
      const rows = await items.findMany({ filter: {}, controls: { $sort: { price: 1 } } });
      expect(rows.map((r: any) => r.price)).toEqual([null, "1.01", "5.00", "12.50"]);
      expect(await items.count({ filter: { price: { $gt: "1.005" } } })).toBe(3);
      expect(await items.count({ filter: { price: { $lt: "123456789012.5" } } })).toBe(3);
      const selected = await items.findMany({
        filter: { sku: "a" },
        controls: { $select: ["sku", "price"] },
      });
      expect(selected).toEqual([{ sku: "a", price: "12.50" }]);
    });
  });

  describe("filters", () => {
    beforeEach(async () => {
      await table(fx.MsCategory).insertMany([
        { id: 1, name: "Tools" },
        { id: 2, name: "Toys" },
      ]);
      await table(fx.MsItem).insertMany([
        { sku: "Apple", code: "Apple", categoryId: 1 },
        { sku: "apricot", code: "apricot", categoryId: 1 },
        { sku: "banana", code: "banana" },
        { sku: "[x]", code: "[x]", categoryId: 2 },
      ]);
    });

    it("$regex as LIKE: the column's collation decides the case, `i` ignores it on a binary column", async () => {
      expect(await skus({ sku: { $regex: "^ap" } })).toEqual(["Apple", "apricot"]);
      expect(await skus({ code: { $regex: "^ap" } })).toEqual(["apricot"]);
      expect(await skus({ code: { $regex: "/^ap/i" } })).toEqual(["Apple", "apricot"]);
      expect(await skus({ code: { $regex: "^\\[x" } })).toEqual(["[x]"]);
    });

    it("$regex beyond LIKE: REGEXP_LIKE with the column's case on 2025, a 400 on 2022", async () => {
      const info = await driver.serverInfo();
      const query = table(fx.MsItem).findMany({
        filter: { sku: { $regex: "^(ap|ba)" } },
        controls: { $sort: { id: 1 } },
      });
      if (info.compatibilityLevel >= 170) {
        expect(((await query) as any[]).map((r) => r.sku)).toEqual(["Apple", "apricot", "banana"]);
        expect(await skus({ code: { $regex: "^(ap|ba)" } })).toEqual(["apricot", "banana"]);
      } else {
        const error = await caught(query);
        expect(error.code).toBe("INVALID_QUERY");
        expect(error.errors[0]!.message).toContain("needs SQL Server 2025");
      }
    });

    it("relation filters in reads and in a bounded write", async () => {
      expect(await skus({ category: { $some: { name: "tools" } } })).toEqual(["Apple", "apricot"]);
      expect(await skus({ category: { $none: {} } })).toEqual(["banana"]);
      const categories = await table(fx.MsCategory).findMany({
        filter: { items: { $some: { sku: "[x]" } } },
        controls: {},
      });
      expect(categories.map((c: any) => c.id)).toEqual([2]);
      await table(fx.MsItem).updateMany(
        { category: { $some: { name: "Tools" } } },
        { title: "t" },
        { limit: 1, sort: { sku: -1 } },
      );
      expect(await skus({ title: "t" })).toEqual(["apricot"]);
    });
  });

  describe("conflicts and foreign keys", () => {
    it("a unique index names its field; the primary key its own; many empty values are allowed", async () => {
      const items = table(fx.MsItem);
      await items.insertMany([{ sku: "a", code: "X" }, { sku: "b" }, { sku: "c" }]);
      // binary collation: another case is another value
      await items.insertOne({ sku: "d", code: "x" });
      const sku = await caught(items.insertOne({ sku: "A" }));
      expect(sku.code).toBe("CONFLICT");
      expect(sku.errors[0]).toMatchObject({ path: "sku", code: "UNIQUE" });
      const code = await caught(items.insertOne({ sku: "e", code: "X" }));
      expect(code.errors[0]).toMatchObject({ path: "code", code: "UNIQUE" });
      const pk = await caught(items.insertOne({ id: 1, sku: "f" }));
      expect(pk.code).toBe("CONFLICT");
      expect(pk.errors[0]).toMatchObject({ path: "id" });
    });

    it("a missing parent and a referenced parent are FK violations", async () => {
      const categories = table(fx.MsCategory);
      const items = table(fx.MsItem);
      await categories.insertOne({ id: 1, name: "c" });
      await items.insertOne({ sku: "a", categoryId: 1 });
      const missing = await caught(items.insertOne({ sku: "b", categoryId: 2 }));
      expect(missing.code).toBe("FK_VIOLATION");
      expect(missing.errors[0]).toMatchObject({ path: "categoryId" });
      // the server's own check, past the core's
      const raw = await caught(
        items.getAdapter().insertOne({ sku: "c", active: true, categoryId: 3 }),
      );
      expect(raw.code).toBe("FK_VIOLATION");
      // the core refuses to delete a referenced parent (no cascade declared) …
      expect((await caught(categories.deleteOne(1))).code).toBe("CONFLICT");
      // … and so does the server
      const referenced = await caught(categories.getAdapter().deleteOne({ id: 1 }));
      expect(referenced.code).toBe("FK_VIOLATION");
    });

    it("a self-reference set to NULL by the core on delete", async () => {
      const nodes = table(fx.MsNode);
      await nodes.insertOne({ id: 1, label: "root" });
      await nodes.insertOne({ id: 2, label: "kid", parentId: 1 });
      await nodes.deleteOne(1);
      expect(await nodes.findById(2)).toMatchObject({ parentId: null });
    });

    it("a value longer than its column is refused, never cut", async () => {
      const error = await caught(
        table(fx.MsCode)
          .getAdapter()
          .insertOne({ code: "x", label: "y".repeat(41) }),
      );
      expect(error.code).toBe("INVALID_QUERY");
    });
  });
});

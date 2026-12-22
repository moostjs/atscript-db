import { DbSpace, type TIndexChange } from "@atscript/db";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { PostgresAdapter } from "../postgres-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// Index names are unique per schema on PostgreSQL and cut at 63 bytes: the
// physical name holds the table and always fits. A recording driver keeps the
// indexes its DDL creates; the `*.live.spec.ts` suites run the same SQL.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/index-names.as");
});

interface TLive {
  name: string;
  table: string;
  columns: string[] | null;
  def: string;
}

/** A driver that applies index DDL to `live` as PostgreSQL would (names cut at 63 bytes, unique). */
function indexDriver(live: TLive[] = []) {
  const driver = createMockDriver({
    allResult: (sql, params) =>
      sql.includes("pg_get_indexdef") ? live.filter((i) => i.table === params![0]) : [],
    execError: (sql) => {
      const create =
        /^CREATE (?:UNIQUE )?INDEX (IF NOT EXISTS )?"([^"]+)" ON "([^"]+)" (?:\((.*)\)|(USING .*))$/.exec(
          sql,
        );
      if (create) {
        const name = create[2]!.slice(0, 63);
        if (live.some((i) => i.name === name)) {
          return create[1] ? undefined : new Error(`relation "${name}" already exists`);
        }
        live.push({
          name,
          table: create[3]!,
          columns: create[4]?.replaceAll('"', "").replaceAll(" ASC", "").split(", ") ?? null,
          def: (create[5] ?? "")
            .replaceAll('"', "")
            .replace("to_tsvector('english',", "to_tsvector('english'::regconfig,"),
        });
      }
      const rename = /^ALTER INDEX "([^"]+)" RENAME TO "([^"]+)"$/.exec(sql);
      if (rename) live.find((i) => i.name === rename[1])!.name = rename[2]!;
      const drop = /^DROP INDEX IF EXISTS "([^"]+)"$/.exec(sql);
      if (drop) {
        const at = live.findIndex((i) => i.name === drop[1]!.slice(0, 63));
        if (at !== -1) live.splice(at, 1);
      }
      return undefined;
    },
  });
  const adapterOf = (type: any) => {
    const space = new DbSpace(() => new PostgresAdapter(driver));
    const table = space.getTable(type) as any;
    void table.fieldDescriptors; // builds the metadata, as a sync does
    return table.adapter as PostgresAdapter;
  };
  return {
    driver,
    live,
    sync: async (type: any) => (await adapterOf(type).syncIndexes()) as TIndexChange[],
  };
}

describe("[postgres] physical index names", () => {
  it("two tables with the same index name both get their index", async () => {
    const { live, sync } = indexDriver();
    await sync(fx.InUserA);
    await sync(fx.InUserB);
    expect(live.map((i) => i.name)).toEqual([
      "atscript__unique__users_a__email",
      "atscript__plain__users_a__city",
      expect.stringMatching(/^atscript__unique__users_a__customer_billing_address_pr_[0-9a-f]{8}$/),
      "atscript__unique__users_b__email",
    ]);
  });

  it("a second sync has nothing to do: a long name, a descending field, a vector index", async () => {
    const { sync } = indexDriver();
    for (const type of [fx.InUserA, fx.InDoc]) {
      expect((await sync(type)).length).toBeGreaterThan(0);
      expect(await sync(type)).toEqual([]);
    }
  });

  it("an index named without its table is renamed, a cut name too", async () => {
    const long = "atscript__unique__customer_billing_address_primary_contact_email_uq".slice(0, 63);
    const { driver, live, sync } = indexDriver([
      { name: "atscript__unique__email", table: "users_a", columns: ["email"], def: "" },
      { name: "atscript__plain__city", table: "users_a", columns: ["city DESC"], def: "" },
      { name: long, table: "users_a", columns: ["long"], def: "" },
    ]);
    expect((await sync(fx.InUserA)).map((c) => c.action)).toEqual(["rename", "rename", "rename"]);
    expect(live.map((i) => i.name)).toEqual([
      "atscript__unique__users_a__email",
      "atscript__plain__users_a__city",
      expect.stringMatching(/^atscript__unique__users_a__customer_/),
    ]);
    const ddl = driver.calls.map((c) => c.sql).filter((sql) => sql.includes(" INDEX "));
    expect(ddl.every((sql) => sql.startsWith("ALTER INDEX "))).toBe(true);
    expect(await sync(fx.InUserA)).toEqual([]);
  });

  it("the indexes of a renamed table are renamed", async () => {
    const { live, sync } = indexDriver([
      { name: "atscript__unique__users_b__email", table: "users_c", columns: ["email"], def: "" },
    ]);
    const name = "atscript__unique__users_c__email";
    expect(await sync(fx.InUserC)).toEqual([{ name, action: "rename" }]);
    expect(live.map((i) => i.name)).toEqual([name]);
  });

  it("a changed sort direction rebuilds the index", async () => {
    const name = "atscript__plain__users_a__city";
    const { sync } = indexDriver([{ name, table: "users_a", columns: ["city"], def: "" }]);
    expect(await sync(fx.InUserA)).toContainEqual({ name, action: "rebuild" });
  });
});

describe("[postgres] vector index", () => {
  const NAME = "atscript__vec__in_docs__emb";
  const vec = (def: string, name = NAME): TLive => ({
    name,
    table: "in_docs",
    columns: ["embedding"],
    def: `CREATE INDEX ${name} ON public.in_docs USING hnsw (${def})`,
  });

  it("a changed metric rebuilds it", async () => {
    const { driver, sync } = indexDriver();
    await sync(fx.InDoc);
    expect(await sync(fx.InDocMetric)).toEqual([{ name: NAME, action: "rebuild" }]);
    expect(driver.calls.at(-1)!.sql).toBe(
      `CREATE INDEX "${NAME}" ON "in_docs" USING hnsw ("embedding" vector_l2_ops)`,
    );
  });

  it.each(["embedding vector_cosine_ops", `"embedding" ext.vector_cosine_ops`])(
    "keeps the one the server prints as: %s",
    async (def) => {
      const { sync } = indexDriver([vec(def)]);
      expect((await sync(fx.InDoc)).filter((c) => c.name === NAME)).toEqual([]);
    },
  );

  it("one under its earlier name is renamed; of another metric, rebuilt after", async () => {
    const { live, sync } = indexDriver([vec("embedding vector_cosine_ops", "atscript__vec_emb")]);
    expect((await sync(fx.InDoc)).at(-1)).toEqual({ name: NAME, action: "rename" });
    expect(live.map((i) => i.name)).toEqual([NAME, "atscript__fulltext__in_docs__ft"]);

    const other = indexDriver([vec("embedding vector_cosine_ops", "atscript__vec_emb")]);
    expect((await other.sync(fx.InDocMetric)).slice(-2)).toEqual([
      { name: NAME, action: "rename" },
      { name: NAME, action: "rebuild" },
    ]);
  });
});

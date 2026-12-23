import { beforeAll, describe, expect, it } from "vite-plus/test";

import { constraintViolation, type DbError } from "../db-error";
import { tableIndexName } from "../index";
import { computeSchemaHash } from "../schema/schema-hash";
import { AtscriptDbTable } from "../table/db-table";
import { MockAdapter, prepareFixtures } from "./test-utils";

const bytes = (text: string) => Buffer.byteLength(text);

describe("tableIndexName", () => {
  it("puts the table between the type and the name", () => {
    expect(tableIndexName("users", "atscript__unique__email")).toBe(
      "atscript__unique__users__email",
    );
  });

  it("cuts a long name to 63 bytes and ends it in a stable hash", () => {
    const key = "atscript__unique__customer_billing_address_primary_contact_email_uq";
    const name = tableIndexName("customers", key);
    expect(name).toBe("atscript__unique__customers__customer_billing_address__97b6d0aa");
    expect(bytes(name)).toBeLessThanOrEqual(63);
    // the tail that is cut still counts
    expect(tableIndexName("customers", `${key}2`)).not.toBe(name);
    expect(tableIndexName("customers", `${key}2`).slice(0, 50)).toBe(name.slice(0, 50));
  });

  it("counts bytes, and never cuts inside a character", () => {
    const name = tableIndexName("заказы_покупателей_архив", "atscript__plain__created");
    expect(bytes(name)).toBeLessThanOrEqual(63);
    expect(Buffer.from(name).toString()).toBe(name);
  });

  it("differs for two tables wherever the underscores fall", () => {
    const pairs: Array<[string, string]> = [
      ["a", "atscript__plain__b_c"],
      ["a__b", "atscript__plain__c"],
      ["a_", "atscript__plain__c"],
      ["a", "atscript__plain___c"],
      ["a", "atscript__plain__b__c"],
    ];
    expect(new Set(pairs.map(([table, key]) => tableIndexName(table, key))).size).toBe(5);
  });
});

describe("an adapter whose index names hold the table", () => {
  let VersionedMember: any;

  beforeAll(async () => {
    await prepareFixtures();
    ({ VersionedMember } = await import("./fixtures/version-tables.as"));
  });

  class Probe extends MockAdapter {
    log: string[] = [];
    failCreate = false;
    constructor(public live: string[]) {
      super();
    }
    /** Set: this engine renames, and these names are tried too. */
    former?: string[];
    columns = ["email"];
    sync(dryRun = false) {
      return this.syncIndexesWithDiff({
        dryRun,
        ...(this.former && {
          formerIndexNames: (index) => [...this.former!, index.key],
          renameIndex: async (from: string, to: string) => {
            this.log.push(`rename ${from} to ${to}`);
            this.live = this.live.map((n) => (n === from ? to : n));
          },
        }),
        indexName: (index) => tableIndexName(this._table.tableName, index.key),
        listExisting: async () => this.live.map((name) => ({ name, columns: this.columns })),
        createIndex: async (index, name) => {
          this.log.push(`create ${name}`);
          if (this.failCreate) throw new Error("duplicate rows");
          this.live.push(name);
        },
        dropIndex: async (name) => {
          this.log.push(`drop ${name}`);
          this.live = this.live.filter((n) => n !== name);
        },
      });
    }
  }

  const KEY = "atscript__unique__email";
  const NAME = "atscript__unique__versioned_members__email";
  const probe = (live: string[]) => {
    const adapter = new Probe(live);
    return { adapter, table: new AtscriptDbTable(VersionedMember, adapter) };
  };
  const built = async (live: string[]) => {
    const { adapter, table } = probe(live);
    table.getMetadata();
    return adapter;
  };

  it("creates the index under that name, once", async () => {
    const adapter = await built([]);
    expect(await adapter.sync()).toEqual([{ name: NAME, action: "add" }]);
    expect(await adapter.sync()).toEqual([]);
    expect(adapter.log).toEqual([`create ${NAME}`]);
  });

  it("rebuilds an index named by its key: planned, then created before the old one drops", async () => {
    const adapter = await built([KEY]);
    expect(await adapter.sync(true)).toEqual([{ name: NAME, action: "rebuild" }]);
    expect(adapter.log).toEqual([]);
    expect(await adapter.sync()).toEqual([{ name: NAME, action: "rebuild" }]);
    expect(adapter.log).toEqual([`create ${NAME}`, `drop ${KEY}`]);
    expect(await adapter.sync()).toEqual([]);
  });

  it.each([KEY, "atscript__unique__old_table__email"])(
    "renames an index found as %s where the engine can: planned, then done, once",
    async (from) => {
      const adapter = await built([from]);
      adapter.former = ["atscript__unique__old_table__email"];
      expect(await adapter.sync(true)).toEqual([{ name: NAME, action: "rename" }]);
      expect(adapter.log).toEqual([]);
      expect(await adapter.sync()).toEqual([{ name: NAME, action: "rename" }]);
      expect(adapter.log).toEqual([`rename ${from} to ${NAME}`]);
      expect(await adapter.sync()).toEqual([]);
    },
  );

  it("a renamed index whose definition differs is rebuilt under the new name", async () => {
    const adapter = await built([KEY]);
    adapter.former = [];
    adapter.columns = ["other"];
    const changes = [
      { name: NAME, action: "rename" },
      { name: NAME, action: "rebuild" },
    ];
    expect(await adapter.sync(true)).toEqual(changes);
    expect(await adapter.sync()).toEqual(changes);
    expect(adapter.log).toEqual([`rename ${KEY} to ${NAME}`, `drop ${NAME}`, `create ${NAME}`]);
  });

  it("keeps the old index when the new one cannot be created", async () => {
    const adapter = await built([KEY]);
    adapter.failCreate = true;
    await expect(adapter.sync()).rejects.toThrow("duplicate rows");
    expect(adapter.live).toEqual([KEY]);
  });

  it("a create refused beside a name that differs only in case names that index", async () => {
    const twin = NAME.toUpperCase().replace("ATSCRIPT__", "atscript__");
    const adapter = await built([twin]);
    adapter.failCreate = true;
    await expect(adapter.sync()).rejects.toThrow(`"${twin}" differs from it only in case`);
  });

  it("still drops an index the model does not have", async () => {
    const adapter = await built([NAME, "atscript__plain__gone"]);
    expect(await adapter.sync()).toEqual([{ name: "atscript__plain__gone", action: "drop" }]);
  });

  it("resolves a constraint error that names the index by it", async () => {
    const { adapter, table } = probe([]);
    adapter.insertMany = async () => {
      throw constraintViolation("CONFLICT", { name: NAME }, "duplicate key");
    };
    const error = await table
      .insertOne({ email: "a@x" } as never)
      .then(undefined, (e: unknown) => e as DbError);
    expect((error as DbError).errors).toMatchObject([
      { path: "email", code: "UNIQUE", params: { index: "email", fields: ["email"] } },
    ]);
  });
});

// WHY: the snapshots do not show how indexes are built. A new value here means
// that every deployment runs one full sync at its next start — intended only
// when INDEX_FORMAT changes.
it("the schema hash holds the index format", () => {
  expect(computeSchemaHash([])).toBe("-63152310");
});

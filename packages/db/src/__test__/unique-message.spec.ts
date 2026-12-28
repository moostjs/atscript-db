import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, userTextFields } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { constraintViolation, type DbError, type TDbConstraintHint } from "../db-error";
import dbPlugin from "../plugin";
import { computeTableHash, computeTableSnapshot } from "../schema/schema-hash";
import { AtscriptDbTable } from "../table/db-table";
import { DbSpace } from "../table/db-space";
import { MockAdapter, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/unique-message.as");
});

const UNIQUE = "db.index.unique";
const NAME_TAKEN = "There is a place with this name already";

describe("the annotation", () => {
  const spec = () => (dbPlugin().config as any)({}).annotations.db.index.unique;

  async function errors(source: string): Promise<string[]> {
    const rootDir = mkdtempSync(join(tmpdir(), "unique-message-"));
    writeFileSync(join(rootDir, "fixture.as"), source);
    const plugins = [tsPlugin(), dbPlugin()];
    const repo = await build({ rootDir, entries: ["fixture.as"], plugins });
    const found = [...(await repo.diagnostics()).values()].flat();
    return found.filter((m) => m.severity === 1).map((m) => m.message);
  }

  const table = (body: string) => `
@db.table 't'
export interface T {
    @meta.id
    id: number

${body}
}
`;

  it("takes a name and a message, a text of the app", () => {
    const { argument, description } = spec().config;
    expect(argument.map((a: any) => [a.name, a.type, a.optional])).toEqual([
      ["name", "string", true],
      ["message", "string", true],
    ]);
    expect(userTextFields(spec())).toEqual(["message"]);
    expect(description).toContain("`message` is the error text");
    expect(description).toContain('@db.index.unique "tenant_email", "This email is already taken"');
  });

  it("compiles to the name and the message", () => {
    const of = (field: string) => fx.UmPlace.type.props.get(field).metadata.get(UNIQUE);
    expect(of("name")).toEqual([{ name: "um_name", message: NAME_TAKEN }]);
    expect(of("code")).toEqual([{ name: "um_code" }]);
  });

  it("one index has one message", async () => {
    const two = (first: string, second: string) =>
      table(
        `    @db.index.unique 'ix'${first}\n    a: string\n\n    @db.index.unique 'ix'${second}\n    b: string`,
      );
    expect(await errors(two(", 'Taken'", ", 'Used'"))).toEqual([
      '@db.index.unique "ix" has two different messages: "Taken" on "a" and "Used" on "b"',
      '@db.index.unique "ix" has two different messages: "Used" on "b" and "Taken" on "a"',
    ]);
    expect(await errors(two(", 'Taken'", ", 'Taken'"))).toEqual([]);
    expect(await errors(two("", ", 'Taken'"))).toEqual([]);
  });

  it("two indexes have their own messages", async () => {
    const source = table(
      "    @db.index.unique 'x', 'X taken'\n    @db.index.unique 'y', 'Y taken'\n    a: string\n\n" +
        "    @db.index.unique 'y'\n    b: string",
    );
    expect(await errors(source)).toEqual([]);
  });

  it("the message of an inherited field counts", async () => {
    const source = `
export interface Base {
    @db.index.unique 'ix', 'Taken'
    a: string
}

@db.table 't'
export interface T extends Base {
    @meta.id
    id: number

    @db.index.unique 'ix', 'Used'
    b: string
}
`;
    expect(await errors(source)).toEqual([
      '@db.index.unique "ix" has two different messages: "Used" on "b" and "Taken" on "a"',
    ]);
  });
});

/** The entries of an insert that the engine refuses with `hint`. */
async function refusal(type: unknown, row: Record<string, unknown>, hint: TDbConstraintHint) {
  const adapter = new MockAdapter();
  adapter.insertMany = async () => {
    throw constraintViolation("CONFLICT", hint, "duplicate key");
  };
  const table = new AtscriptDbTable(type as never, adapter);
  const error = await table.insertOne(row as never).then(undefined, (e: unknown) => e);
  return (error as DbError).errors;
}

describe("a write that breaks the index", () => {
  const place = { id: 1, name: "n", city: "c", street: "s", code: "x", slug: "y" };

  it("has the message, by the name of the index and by its columns", async () => {
    for (const hint of [{ name: "um_name" }, { columns: ["place_name"] }]) {
      expect(await refusal(fx.UmPlace, place, hint)).toEqual([
        {
          path: "name",
          message: NAME_TAKEN,
          code: "UNIQUE",
          params: { index: "um_name", fields: ["name"] },
          custom: true,
          details: "duplicate key",
        },
      ]);
    }
  });

  it("several fields: the message of one field is on every entry", async () => {
    const entries = await refusal(fx.UmPlace, place, { columns: ["city", "street"] });
    const params = { index: "um_city_street", fields: ["city", "street"] };
    const entry = { message: "This address is already used", code: "UNIQUE", params, custom: true };
    expect(entries).toEqual([
      { path: "city", ...entry, details: "duplicate key" },
      { path: "street", ...entry, details: "duplicate key" },
    ]);
  });

  it("without a message the entry is the library's", async () => {
    for (const [index, field] of [
      ["um_code", "code"],
      ["slug", "slug"],
    ] as const) {
      const [entry] = await refusal(fx.UmPlace, place, { name: index });
      expect(entry).toStrictEqual({
        path: field,
        message: "Value must be unique",
        code: "UNIQUE",
        params: { index, fields: [field] },
        details: "duplicate key",
      });
    }
  });

  it("the primary key does not take the message of an index", async () => {
    const [entry] = await refusal(fx.UmPlace, place, { primaryKey: true });
    expect(entry).not.toHaveProperty("custom");
  });

  it("the message of an inherited field", async () => {
    const row = { id: 1, tenant: "t", name: "n" };
    const entries = await refusal(fx.UmInherited, row, { name: "um_tenant_name" });
    expect(entries.map((e) => [e.path, e.message, e.custom])).toEqual([
      ["name", "This name is taken", true],
      ["tenant", "This name is taken", true],
    ]);
  });

  it("a nested insert: the path starts at the relation, the message stays", async () => {
    class PetsTaken extends MockAdapter {
      override async insertMany(rows: Array<Record<string, unknown>>) {
        if (this._table.tableName === "um_pets") {
          throw constraintViolation("CONFLICT", { name: "um_pet_tag" }, "duplicate key");
        }
        return super.insertMany(rows);
      }
    }
    const space = new DbSpace(() => new PetsTaken());
    space.getTable(fx.UmPet);
    const error = await space
      .getTable(fx.UmOwner)
      .insertOne({ id: 1, pets: [{ id: 1, tag: "a" }] } as never)
      .then(undefined, (e: unknown) => e);
    const [entry] = (error as DbError).errors;
    const message = "This tag is taken";
    expect(entry).toMatchObject({ path: "pets.tag", message, code: "UNIQUE", custom: true });
  });
});

/** Runs `fn` while the unique index of `type`'s `field` is `value`. */
function withUnique<R>(type: any, field: string, value: unknown, fn: () => R): R {
  const { metadata } = type.type.props.get(field);
  const before = metadata.get(UNIQUE);
  metadata.set(UNIQUE, value);
  try {
    return fn();
  } finally {
    metadata.set(UNIQUE, before);
  }
}

const tableOf = (type: unknown) => {
  const table = new AtscriptDbTable(type as never, new MockAdapter());
  table.getMetadata();
  return table;
};

describe("the metadata", () => {
  it("a model compiled with the name alone, or with nothing, still works", () => {
    const current = [...tableOf(fx.UmPlace).indexes.values()];
    const read = (field: string, value: unknown) =>
      withUnique(fx.UmPlace, field, value, () => [...tableOf(fx.UmPlace).indexes.values()]);
    expect(read("code", ["um_code"])).toStrictEqual(current);
    expect(read("slug", [true])).toStrictEqual(current);
    // one field of an index over two
    expect(read("city", ["um_city_street"])).toStrictEqual(current);
  });

  it("two messages at run time: the first wins", () => {
    const twice = [{ name: "um_city_street", message: "Other" }];
    const table = withUnique(fx.UmPlace, "city", twice, () => tableOf(fx.UmPlace));
    expect(table.indexes.get("atscript__unique__um_city_street")!.message).toBe("Other");
  });

  it("the message is not part of the schema: a changed one causes no sync", () => {
    const snapshot = () => computeTableSnapshot(tableOf(fx.UmPlace));
    const current = snapshot();
    for (const value of [[{ name: "um_name", message: "Changed" }], [{ name: "um_name" }]]) {
      const changed = withUnique(fx.UmPlace, "name", value, snapshot);
      expect(changed).toStrictEqual(current);
      expect(computeTableHash(changed)).toBe(computeTableHash(current));
    }
    expect(JSON.stringify(current)).not.toContain(NAME_TAKEN);
  });
});

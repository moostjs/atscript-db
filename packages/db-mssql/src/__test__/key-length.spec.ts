import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TDbFieldMeta } from "@atscript/db";

import { isRule3Text, reportedType } from "../sync/key-length";
import { bindTable, prepareFixtures, serverError } from "./test-utils";
import { catalogAnswer, ddlOf } from "./sync-catalog";
import type { TMockCatalog } from "./sync-catalog";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/key-length.as");
});

/** A field descriptor with the parts `isRule3Text` reads. */
function field(
  designType: string,
  opts: Partial<TDbFieldMeta> & { meta?: Record<string, unknown>; tags?: string[] } = {},
): TDbFieldMeta {
  const { meta, tags, ...rest } = opts;
  return {
    path: "f",
    physicalName: "f",
    designType,
    optional: false,
    isPrimaryKey: false,
    ignored: false,
    storage: "column",
    type: {
      type: { tags: new Set(tags ?? [designType]) },
      metadata: new Map(Object.entries(meta ?? {})),
    } as unknown as TDbFieldMeta["type"],
    ...rest,
  };
}

describe("isRule3Text", () => {
  it("is a text field whose length rule 3 alone decides", () => {
    expect(isRule3Text(field("string"))).toBe(true);
    expect(isRule3Text(field("string", { defaultValue: { kind: "value", value: "x" } }))).toBe(
      true,
    );
  });

  it.each<[string, TDbFieldMeta]>([
    ["a length of its own", field("string", { meta: { "expect.maxLength": { length: 40 } } })],
    ["a char", field("string", { tags: ["char"] })],
    ["a uuid default", field("string", { defaultValue: { kind: "fn", fn: "uuid" } })],
    ["a native type", field("string", { meta: { "db.mssql.type": "NVARCHAR(100)" } })],
    ["encrypted", field("string", { encrypted: true })],
    ["derived", field("string", { derived: {} as TDbFieldMeta["derived"] })],
    ["a foreign-key column", field("string", { fkTargetField: field("string") })],
    ["a primary-key part", field("string", { isPrimaryKey: true })],
    ["not text", field("number")],
    ["JSON", field("json")],
  ])("excludes %s", (_label, f) => {
    expect(isRule3Text(f)).toBe(false);
  });
});

describe("reportedType", () => {
  const text = field("string");
  it("reports the model's type for a rule-3 column live at 255 or MAX", () => {
    expect(reportedType(text, { type: "NVARCHAR(MAX)" }, "NVARCHAR(255)")).toBe("NVARCHAR(255)");
    expect(reportedType(text, { type: "NVARCHAR(255)" }, "NVARCHAR(MAX)")).toBe("NVARCHAR(MAX)");
  });

  it("reports any other length, and any other column, as it is live", () => {
    expect(reportedType(text, { type: "NVARCHAR(100)" }, "NVARCHAR(MAX)")).toBe("NVARCHAR(100)");
    expect(reportedType(text, { type: "FLOAT" }, "NVARCHAR(MAX)")).toBe("FLOAT");
    expect(reportedType(field("number"), { type: "INT" }, "FLOAT")).toBe("INT");
    expect(reportedType(undefined, { type: "NVARCHAR(MAX)" }, undefined)).toBe("NVARCHAR(MAX)");
  });
});

/** `kl_users` live: email and nick as `widths` say, the indexes as given. */
function catalog(
  widths: { email: number; nick: number },
  indexes: TMockCatalog["indexes"] = {},
): TMockCatalog {
  return {
    columns: {
      '"kl_users"': [
        { name: "id", type: "float", pk: true },
        { name: "email", type: "nvarchar", len: widths.email },
        { name: "nick", type: "nvarchar", len: widths.nick, nullable: true },
      ],
    },
    indexes: { '"kl_users"': [{ name: "PK_kl_users", columns: ["id"], pk: true }], ...indexes },
  };
}

describe("index sync and the key length", () => {
  it("narrows a member to NVARCHAR(255) right before its index is created", async () => {
    const { driver, table } = bindTable(fx.KlUserIndexed, {
      answer: catalogAnswer(catalog({ email: -1, nick: -1 })),
    });
    await table.syncIndexes();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "kl_users" ALTER COLUMN "email" NVARCHAR(255) NOT NULL`,
      `CREATE UNIQUE INDEX "atscript__unique__kl_email" ON "kl_users" ("email")`,
    ]);
  });

  it("plans the index only: no type change, no DDL", async () => {
    const { driver, table } = bindTable(fx.KlUserIndexed, {
      answer: catalogAnswer(catalog({ email: -1, nick: -1 })),
    });
    const columns = await table.dbAdapter.getExistingColumns!();
    expect(columns.find((c) => c.name === "email")?.type).toBe("NVARCHAR(255)");
    expect(await table.dbAdapter.planIndexes()).toEqual([
      { name: "atscript__unique__kl_email", action: "add" },
    ]);
    expect(ddlOf(driver.calls)).toEqual([]);
  });

  it("widens a column back to MAX once the last index over it is dropped", async () => {
    const cat = catalog(
      { email: 255, nick: -1 },
      {
        '"kl_users"': [
          { name: "PK_kl_users", columns: ["id"], pk: true },
          { name: "atscript__unique__kl_email", columns: ["email"] },
        ],
      },
    );
    const { driver, table } = bindTable(fx.KlUser, {
      answer: catalogAnswer(cat),
      execError: (sql) => {
        // the catalog follows the DROP INDEX
        if (sql.startsWith("DROP INDEX")) cat.indexes!['"kl_users"']!.pop();
        return undefined;
      },
    });
    await table.syncIndexes();
    expect(ddlOf(driver.calls)).toEqual([
      `DROP INDEX "atscript__unique__kl_email" ON "kl_users"`,
      `ALTER TABLE "kl_users" ALTER COLUMN "email" NVARCHAR(MAX) NOT NULL`,
    ]);
  });

  // WHY: the template throws when an index fails, and the widening after it never ran: a column
  // whose last index went stayed NVARCHAR(255) while another index kept failing.
  it("widens also when another index fails", async () => {
    const cat = catalog(
      { email: 255, nick: -1 },
      {
        '"kl_users"': [
          { name: "PK_kl_users", columns: ["id"], pk: true },
          { name: "atscript__unique__kl_email", columns: ["email"] },
        ],
      },
    );
    const { driver, table } = bindTable(fx.KlUser, {
      answer: catalogAnswer(cat),
      execError: (sql) => {
        if (!sql.startsWith("DROP INDEX")) return undefined;
        cat.indexes!['"kl_users"']!.pop();
        return new Error("boom");
      },
    });
    await expect(table.syncIndexes()).rejects.toThrow("boom");
    expect(ddlOf(driver.calls).at(-1)).toBe(
      `ALTER TABLE "kl_users" ALTER COLUMN "email" NVARCHAR(MAX) NOT NULL`,
    );
  });

  it("plans no widening", async () => {
    const { driver, table } = bindTable(fx.KlUser, {
      answer: catalogAnswer(catalog({ email: 255, nick: 255 })),
    });
    expect(await table.dbAdapter.planIndexes()).toEqual([]);
    expect(ddlOf(driver.calls)).toEqual([]);
  });

  it("widens when the live column is in no index and has no default", async () => {
    const { driver, table } = bindTable(fx.KlUser, {
      answer: catalogAnswer(catalog({ email: 255, nick: 255 })),
    });
    await table.syncIndexes();
    expect(ddlOf(driver.calls)).toEqual([
      `ALTER TABLE "kl_users" ALTER COLUMN "email" NVARCHAR(MAX) NOT NULL`,
      `ALTER TABLE "kl_users" ALTER COLUMN "nick" NVARCHAR(MAX) NULL`,
    ]);
  });

  it("keeps a column with a live default at 255", async () => {
    const cat = catalog({ email: 255, nick: -1 });
    cat.columns!['"kl_users"']![1]!.df = ["DF_kl_users_email", "(N'x')"];
    const { driver, table } = bindTable(fx.KlUser, { answer: catalogAnswer(cat) });
    await table.syncIndexes();
    expect(ddlOf(driver.calls)).toEqual([]);
  });

  it("issues no DDL for an in-sync table", async () => {
    const { driver, table } = bindTable(fx.KlUser, {
      answer: catalogAnswer(catalog({ email: -1, nick: -1 })),
    });
    await table.syncIndexes();
    expect(ddlOf(driver.calls)).toEqual([]);
  });

  it("refuses a longer value with the rule-3 message", async () => {
    const { table } = bindTable(fx.KlUserIndexed, {
      answer: catalogAnswer(catalog({ email: -1, nick: -1 })),
      execError: (sql) =>
        sql.startsWith("ALTER TABLE")
          ? serverError(2628, "String or binary data would be truncated")
          : undefined,
    });
    await expect(table.syncIndexes()).rejects.toThrow(
      'Column "email" must be NVARCHAR(255) to be indexed (it is keyed: rule 3), but a value is longer: String or binary data would be truncated',
    );
  });
});

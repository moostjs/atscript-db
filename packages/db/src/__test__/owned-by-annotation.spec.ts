import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  build,
  getDeclaredValue,
  getQueryScope,
  getValueCandidates,
  resolveFieldRefAt,
} from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";

async function compile(source: string) {
  const rootDir = mkdtempSync(join(tmpdir(), "owned-by-"));
  writeFileSync(join(rootDir, "m.as"), source);
  const repo = await build({ rootDir, entries: ["m.as"], plugins: [tsPlugin(), dbPlugin()] });
  const messages = [...(await repo.diagnostics()).values()].flat().map((m) => m.message);
  return { messages, doc: repo.getDoc(`file://${join(rootDir, "m.as")}`)! };
}

const TENANT = `
@db.table 'tenants'
export interface Tenant {
    @meta.id
    id: string.uuid
}
`;

const table = (owned: string[], ...fields: string[]) => `${TENANT}
@db.table 'invoices'
${owned.map((name) => `@db.table.ownedBy '${name}'`).join("\n")}
export interface Invoice {
    @meta.id
    id: number
    ${fields.join("\n    ")}
}
`;

describe("@db.table.ownedBy, compiled", () => {
  it.each([
    ["a reference", "tenantId: Tenant.id"],
    ["a foreign key", "@db.rel.FK\n    tenantId: Tenant.id"],
    ["a string", "tenantId: string"],
    ["a semantic number", "tenantId: number.int"],
    ["string literals", "tenantId: 'eu' | 'us'"],
    ["an exact collation", "@db.column.collate 'binary'\n    tenantId: string"],
    [
      "a renamed, create-only column",
      "@db.column 'tenant'\n    @db.writable.create\n    tenantId: string",
    ],
  ])("takes %s", async (_what, field) => {
    expect((await compile(table(["tenantId"], field))).messages).toEqual([]);
  });

  it("takes several fields, and a field that is inherited", async () => {
    const { messages } = await compile(`
export interface Owned {
    tenantId: string
    bookId: number
}
@db.table 'invoices'
@db.table.ownedBy 'tenantId'
@db.table.ownedBy 'bookId'
export interface Invoice extends Owned {
    @meta.id
    id: number
}
`);
    expect(messages).toEqual([]);
  });

  it.each([
    ["an unknown field", ["tenant"], ["tenantId: string"], 'has no field "tenant"'],
    ["an optional field", ["tenantId"], ["tenantId?: string"], "must be required"],
    ["a nullable field", ["tenantId"], ["tenantId: string | null"], "must be required"],
    ["a boolean", ["tenantId"], ["tenantId: boolean"], "a string or a number"],
    ["a decimal", ["tenantId"], ["tenantId: decimal"], "a string or a number"],
    ["an object", ["tenantId"], ["tenantId: { id: string }"], "a string or a number"],
    ["a list", ["tenantId"], ["tenantId: string[]"], "a string or a number"],
    ["a mixed union", ["tenantId"], ["tenantId: string | number"], "a string or a number"],
    ["a path", ["owner.id"], ["owner: { id: string }"], 'has no field "owner.id"'],
    ["JSON", ["tenantId"], ["@db.json", "tenantId: string"], "@db.json"],
    ["an encrypted field", ["tenantId"], ["@db.encrypted", "tenantId: string"], "@db.encrypted"],
    ["an ignored field", ["tenantId"], ["@db.ignore", "tenantId: string"], "@db.ignore"],
    [
      "an update-only field",
      ["tenantId"],
      ["@db.writable.update", "tenantId: string"],
      "@db.writable.update",
    ],
    [
      "a collation that ignores case",
      ["tenantId"],
      ["@db.column.collate 'nocase'", "tenantId: string"],
      "@db.column.collate 'nocase'",
    ],
    [
      "a collation of a language",
      ["tenantId"],
      ["@db.column.collate 'unicode'", "tenantId: string"],
      "@db.column.collate 'unicode'",
    ],
    ["a stamped field", ["at"], ["@db.onUpdate.now", "at: number.timestamp"], "@db.onUpdate.now"],
    [
      "a relation",
      ["tenant"],
      ["@db.rel.FK", "tenantId: Tenant.id", "@db.rel.to", "tenant: Tenant"],
      "@db.rel.to",
    ],
    ["a field named twice", ["tenantId", "tenantId"], ["tenantId: string"], "named twice"],
  ] as Array<[string, string[], string[], string]>)(
    "refuses %s",
    async (_what, owned, fields, message) => {
      const { messages } = await compile(table(owned, ...fields));
      expect(messages.join("\n")).toContain(message);
    },
  );

  it("refuses a foreign key that hands the rows to another owner", async () => {
    const source = table(
      ["tenantId"],
      "@db.rel.FK",
      "@db.rel.onDelete 'setDefault'",
      "@db.default 'x'",
      "tenantId: Tenant.id",
    );
    expect((await compile(source)).messages.join("\n")).toContain("to another owner");
  });

  it.each(["onDelete 'setDefault'", "onUpdate 'setDefault'", "onDelete 'setNull'"])(
    "refuses @db.rel.%s on any field of a key that holds the owner",
    async (action) => {
      const { messages } = await compile(`
@db.table 'parts'
export interface Part {
    @meta.id
    tenantId: string
    @meta.id
    no: number.int
}
@db.table 'uses'
@db.table.ownedBy 'tenantId'
export interface Use {
    @meta.id
    id: number
    @db.rel.FK 'part'
    @db.default 'x'
    tenantId: Part.tenantId
    @db.rel.FK 'part'
    @db.default 0
    @db.rel.${action}
    no: Part.no
}
`);
      expect(messages.join("\n")).toContain("give the rows to another owner");
    },
  );

  it("must be repeated by a table that extends an owned one", async () => {
    const base = table(["tenantId"], "tenantId: string");
    const child = (own: string) => `${base}
@db.table 'special'
${own}
export interface Special extends Invoice {
    extra?: string
}
`;
    expect((await compile(child(""))).messages.join()).toContain(
      "repeat @db.table.ownedBy 'tenantId' here",
    );
    expect((await compile(child("@db.table.ownedBy 'tenantId'"))).messages).toEqual([]);
  });

  it.each([
    ["an intersection", "type Both = Invoice & { at: number }"],
    ["an intersection of names", "interface At { at: number }\ntype Both = At & Invoice"],
    ["another name", "type Both = Invoice"],
    ["another name of an intersection", "type One = Invoice & { at: number }\ntype Both = One"],
  ])("must be repeated by a table that extends an owned one through %s", async (_what, both) => {
    const child = (own: string) => `${table(["tenantId"], "tenantId: string")}
${both}

@db.table 'special'
${own}
export interface Special extends Both {
    extra?: string
}
`;
    expect((await compile(child(""))).messages.join()).toContain(
      "repeat @db.table.ownedBy 'tenantId' here",
    );
    expect((await compile(child("@db.table.ownedBy 'tenantId'"))).messages).toEqual([]);
  });

  it("stands on a table or a view only", async () => {
    const { messages } = await compile(`
@db.table.ownedBy 'tenantId'
export interface Plain {
    tenantId: string
}
`);
    expect(messages.join()).toContain("requires @db.table or @db.view");
    const view = await compile(`${table(["tenantId"], "tenantId: string", "amount: number")}
@db.view 'totals'
@db.view.for Invoice
@db.table.ownedBy 'owner'
export interface Totals {
    owner: Invoice.tenantId
    @db.agg.sum 'amount'
    total: number
}
`);
    expect(view.messages).toEqual([]);
  });
});

describe("@db.table.ownedBy, in the editor", () => {
  it("offers the fields that can be the owner, and follows the one it names", async () => {
    const { doc } = await compile(
      table(["tenantId"], "tenantId: Tenant.id", "note?: string", "paid: boolean", "book: number"),
    );
    const annotation = doc.annotations.find((a) => a.name === "db.table.ownedBy")!;
    const [arg] = annotation.args;
    const spec = doc.resolveAnnotation("db.table.ownedBy")!;
    expect(spec.config.description).toContain("whose a row is");
    expect(getQueryScope(arg!, doc)).toEqual({ allowedTypes: [], unqualifiedTarget: "Invoice" });
    expect(resolveFieldRefAt(arg!, doc)?.prop.id).toBe("tenantId");
    const values = getValueCandidates(annotation.token, 0, doc)?.map((v) => v.value);
    expect(values).toEqual(["id", "tenantId", "book"]);
    expect(getDeclaredValue(arg!, doc)?.value).toBe("tenantId");
  });
});

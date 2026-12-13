import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";

import dbPlugin from "../plugin";

/**
 * `@db.rel.FK` on a `@db.table` is a real constraint, so its target is a
 * table: a view or a plain interface has no rows a constraint (or the
 * application-integrity `onDelete` of the base table) could see. On any other
 * host the FK only marks value help and may name either.
 */

/** The diagnostics of `files` (name → source), built together. */
async function diagnosticsOf(files: Record<string, string>): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "fk-table-target-"));
  try {
    for (const [name, source] of Object.entries(files)) writeFileSync(join(rootDir, name), source);
    const repo = await build({
      rootDir,
      entries: Object.keys(files),
      plugins: [tsPlugin(), dbPlugin()],
    });
    return [...(await repo.diagnostics()).values()].flat().map((m) => m.message);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const diagnosticsFor = (source: string) => diagnosticsOf({ "fixture.as": source });

const message = (target: string) =>
  `@db.rel.FK target '${target}' is not a field of a @db.table — a table's foreign key must reference a table; for value help from a view or dictionary use @ui.valueHelp`;

const SOURCES = `
  @db.table 'customers'
  export interface Customer {
    @meta.id
    id: string
    name: string
  }

  @db.view 'customer_dict'
  @db.view.for Customer
  export interface CustomerDict {
    @meta.id
    id: Customer.id
    name: Customer.name
  }

  export interface Country {
    @meta.id
    code: string
  }
`;

describe("@db.rel.FK on a @db.table — the target is a table", () => {
  it("a view's key is an error (it passes the key check, but no constraint can reference a view)", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      @db.table 'orders'
      export interface Order {
        @meta.id
        id: number
        @db.rel.FK
        @db.rel.onDelete 'restrict'
        customerId: CustomerDict.id
      }`);
    expect(messages).toEqual([message("CustomerDict.id")]);
  });

  it("a plain interface's key is an error", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      @db.table 'orders'
      export interface Order {
        @meta.id
        id: number
        @db.rel.FK
        countryCode: Country.code
      }`);
    expect(messages).toEqual([message("Country.code")]);
  });

  it("a table's key is accepted", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      @db.table 'orders'
      export interface Order {
        @meta.id
        id: number
        @db.rel.FK
        @db.rel.onDelete 'restrict'
        customerId: Customer.id
      }`);
    expect(messages).toEqual([]);
  });

  it("an inherited foreign key is checked on the table that inherits it", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      export interface OrderBase {
        @db.rel.FK
        customerId: CustomerDict.id
      }
      @db.table 'orders'
      export interface Order extends OrderBase {
        @meta.id
        id: number
      }`);
    expect(messages).toEqual([`Inherited field "customerId": ${message("CustomerDict.id")}`]);
  });

  it("a table the runtime reads as one is accepted: an `annotate … as` copy, a mutating block's @db.table, a plain type", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      export annotate Customer as CustomerCopy {}

      @db.table 'countries'
      export annotate Country as CountryRow {}

      export interface Region {
        @meta.id
        code: string
      }
      @db.table 'regions'
      annotate Region {}

      export type Buyer = Customer

      @db.table 'orders'
      export interface Order {
        @meta.id
        id: number
        @db.rel.FK 'copy'
        copyId: CustomerCopy.id
        @db.rel.FK 'country'
        countryCode: CountryRow.code
        @db.rel.FK 'region'
        regionCode: Region.code
        @db.rel.FK 'buyer'
        buyerId: Buyer.id
      }`);
    expect(messages).toEqual([]);
  });

  it("a table made one by an `export annotate` block of another file is accepted", async () => {
    const messages = await diagnosticsOf({
      "region.as": `export interface Region {
        @meta.id
        code: string
      }`,
      "region-table.as": `import { Region } from './region'
      @db.table 'regions'
      export annotate Region {}`,
      "order.as": `import { Region } from './region-table'
      @db.table 'orders'
      export interface Order {
        @meta.id
        id: number
        @db.rel.FK
        regionCode: Region.code
      }`,
    });
    expect(messages).toEqual([]);
  });

  it("a @db.alias, a plain interface extending a table, a self-referencing base: no table", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      @db.alias Customer
      export type Parent = Customer

      export interface Vip extends Customer {}

      export interface TreeNode {
        @meta.id
        id: number
        @db.rel.FK
        parentId?: TreeNode.id
      }
      @db.table 'categories'
      export interface Category extends TreeNode {}

      @db.table 'orders'
      export interface Order {
        @meta.id
        id: number
        @db.rel.FK 'parent'
        parentId: Parent.id
        @db.rel.FK 'vip'
        vipId: Vip.id
      }`);
    expect(messages.toSorted()).toEqual(
      [
        message("Parent.id"),
        message("Vip.id"),
        `Inherited field "parentId": ${message("TreeNode.id")}`,
      ].toSorted(),
    );
  });

  it("on a host that is no table the FK only marks value help: a view or plain interface is accepted", async () => {
    const messages = await diagnosticsFor(`${SOURCES}
      export interface OrderForm {
        @db.rel.FK 'customer'
        customerId: CustomerDict.id
        @db.rel.FK 'country'
        countryCode: Country.code
      }`);
    expect(messages).toEqual([]);
  });
});

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  build,
  isAnnotationSpec,
  getDeclaredValue,
  getFieldPathCompletionScope,
  getQueryCompletionScope,
  getQueryScope,
  getValueCandidates,
  resolveFieldRefAt,
} from "@atscript/core";
import type { AtscriptDoc, SemanticNode, TAnnotationsTree, Token } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it, beforeAll } from "vite-plus/test";

import dbPlugin from "../plugin";

// Editor scopes the db plugin declares on its annotation arguments (since
// 0.1.141): what the VSCode extension completes, hovers and jumps to inside
// `@db.view.filter` / `.joins` / `.having`, `@db.agg.*` conditions and field
// names, `@db.rel.filter`, the sibling field of `@db.amount.currency.ref` /
// `@db.unit.ref` (since 0.1.192), and which types a ref argument offers. Every
// scope is the one the validators check — except the sibling field, where the
// editor offers the string-valued fields and the validator also lets through
// a field whose type it cannot classify — see plugin/lsp-scopes.ts.

const SOURCE = `
@db.table 'ls_orders'
export interface LsOrder {
    @meta.id
    id: number

    @db.rel.FK
    customerId?: LsCustomer.id

    amount: number
    status: string
    settings: {
        level: number
    }

    @db.rel.via LsOrderTag
    @db.rel.filter \`LsOrderTag.weight > 1 and label != ''\`
    tags: LsTag[]
}

@db.table 'ls_customers'
export interface LsCustomer {
    @meta.id
    id: number
    name: string
    regionId?: number
    parentId?: number

    @db.rel.from
    @db.rel.filter \`LsOrder.status = 'paid'\`
    orders: LsOrder[]
}

@db.table 'ls_regions'
export interface LsRegion {
    @meta.id
    id: number
    name: string
}

@db.table 'ls_offices'
export interface LsOffice {
    @meta.id
    id: number

    @db.rel.store
    region?: LsRegion
}

@db.table 'ls_tickets'
export interface LsTicket {
    @meta.id
    id: number

    @db.column.version
    @db.column.version.token
    etag: string

    @db.default.store
    code: string
}

@db.table 'ls_tags'
export interface LsTag {
    @meta.id
    id: number
    label: string
}

@db.table 'ls_order_tags'
export interface LsOrderTag {
    @meta.id
    id: number

    @db.rel.FK
    orderId: LsOrder.id

    @db.rel.FK
    tagId: LsTag.id

    weight: number
}

@db.alias LsCustomer
export type LsParent = LsCustomer

export interface LsPlain {
    x: number
}

@db.view 'ls_order_details'
@db.view.for LsOrder
@db.view.joins LsCustomer, \`LsCustomer.id = LsOrder.customerId\`
@db.view.joins LsRegion, \`LsRegion.id = LsCustomer.regionId\`, 'left'
@db.view.joins LsParent, \`LsParent.id = LsCustomer.parentId\`, 'left'
@db.view.filter \`status = 'paid' and LsParent.name != ''\`
export interface LsOrderDetails {
    id: LsOrder.id
    customerName: LsCustomer.name
    regionName?: LsRegion.name
    parentName?: LsParent.name
}

@db.view 'ls_paid'
@db.view.for LsOrderDetails
@db.view.filter \`customerName != ''\`
export interface LsPaid {
    id: LsOrderDetails.id
    customerName: LsOrderDetails.customerName
}

@db.view 'ls_totals'
@db.view.for LsOrder
@db.view.joins LsCustomer, \`LsCustomer.id = LsOrder.customerId\`
@db.view.having \`total > 100\`
export interface LsTotals {
    status: LsOrder.status

    @db.agg.sum 'amount', \`LsCustomer.name != 'x' and amount > 0\`
    total: number

    @db.agg.max 'settings.level'
    maxLevel?: number

    @db.agg.max 'name'
    topCustomer?: LsCustomer.name

    @db.agg.max 'amount'
    peak?: number.int
}

@db.alias LsOrder
export type LsFirstOrder = LsOrder

@db.view 'ls_ranked'
@db.view.for LsCustomer
@db.view.joins LsFirstOrder, \`LsFirstOrder.customerId = LsCustomer.id\`, 'left', \`amount desc, LsFirstOrder.status\`
export interface LsRanked {
    id: LsCustomer.id
    firstAmount?: LsFirstOrder.amount

    @db.compute \`coalesce(firstAmount, 0) * 2\`
    score: number
}

@db.view 'ls_host_rows'
@db.view.for LsOrder
export interface LsHostRows {
    id: LsOrder.id
    state: LsOrder.status

    @db.compute.host 'state'
    stateLabel?: string
}

export interface LsPricedBase {
    @meta.id
    id: number
    currency: string
    unit: string
}

export type LsZone = 'eu' | 'us'

@db.table 'ls_prices'
export interface LsPrice extends LsPricedBase {
    @db.amount.currency.ref 'currency'
    amount: decimal

    @db.unit.ref 'unit'
    weight: number

    @db.amount.minor.ref 'currency'
    total: number.int

    label: string

    note?: string

    status: string | null

    zone: LsZone

    kind: 'retail' | 'bulk'

    iso: db.currencyCode

    active: boolean

    details: {
        code: string
    }
}
`;

let doc: AtscriptDoc;

beforeAll(async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "db-lsp-scopes-"));
  writeFileSync(join(rootDir, "lsp.as"), SOURCE);
  const repo = await build({
    rootDir,
    entries: ["lsp.as"],
    plugins: [tsPlugin(), dbPlugin()],
  });
  doc = repo.getDoc(`file://${join(rootDir, "lsp.as")}`)!;
  expect(doc).toBeDefined();
});

/** The arguments of the `nth` annotation named `name` in the document. */
function argsOf(name: string, nth = 0): Token[] {
  const annotations = doc.annotations.filter((a) => a.name === name);
  expect(annotations.length, `@${name} #${nth}`).toBeGreaterThan(nth);
  return annotations[nth].args;
}

/** Position of `needle` (plus `shift` characters) in the document text. */
function posOf(needle: string, shift = 0) {
  const index = doc.text.indexOf(needle);
  expect(index, needle).toBeGreaterThanOrEqual(0);
  const before = doc.text.slice(0, index + shift);
  const line = before.split("\n").length - 1;
  return { line, character: before.length - before.lastIndexOf("\n") - 1 };
}

function tokenAt(needle: string, shift = 0): Token {
  const { line, character } = posOf(needle, shift);
  const token = doc.tokensIndex.at(line, character);
  expect(token, `token at ${needle}+${shift}`).toBeDefined();
  return token!;
}

function decl(name: string): SemanticNode {
  const owner = doc.getDeclarationOwnerNode(name);
  expect(owner?.node, name).toBeDefined();
  return owner!.node!;
}

function refFilterOf(annotation: string, index = 0) {
  const filter = doc.resolveAnnotation(annotation)?.arguments[index]?.refFilter;
  expect(typeof filter, `${annotation} refFilter`).toBe("function");
  return (name: string) => filter!(decl(name), doc);
}

describe("db plugin editor scopes", () => {
  it("the fixture compiles without diagnostics", () => {
    expect(doc.getDiagMessages().map((m) => m.message)).toEqual([]);
  });

  it("every db query argument declares its own scope — core's legacy @db.* rules are never used", () => {
    for (const name of [
      "db.view.filter",
      "db.view.joins",
      "db.view.having",
      "db.rel.filter",
      "db.agg.sum",
      "db.agg.count",
      "db.compute",
    ]) {
      const queryArgs = doc
        .resolveAnnotation(name)!
        .arguments.filter((a) => a.type === "query" || a.type === "expr" || a.type === "order");
      expect(queryArgs.length, name).toBeGreaterThan(0);
      expect(
        queryArgs.every((a) => typeof a.fieldScope === "function"),
        name,
      ).toBe(true);
    }
  });

  describe("@db.view.filter", () => {
    it("scopes the entry table and every join, aliases included; unqualified fields belong to the entry", () => {
      const [filter] = argsOf("db.view.filter");
      expect(getQueryScope(filter, doc)).toEqual({
        allowedTypes: ["LsOrder", "LsCustomer", "LsRegion", "LsParent"],
        unqualifiedTarget: "LsOrder",
      });
      const completion = getQueryCompletionScope(filter, doc)!;
      expect(completion.typeNames).toEqual(["LsOrder", "LsCustomer", "LsRegion", "LsParent"]);
      // an alias completes the fields of the table it stands for
      expect(completion.getFields("LsParent").map((p) => p.id)).toEqual([
        "id",
        "name",
        "regionId",
        "parentId",
        "orders",
      ]);
    });

    it("resolves qualified and unqualified field refs to their props", () => {
      const viaAlias = resolveFieldRefAt(tokenAt("LsParent.name != ''", "LsParent.".length), doc);
      expect(viaAlias?.typeName).toBe("LsParent");
      expect(viaAlias?.prop.id).toBe("name");
      expect(viaAlias?.prop.ownerNode?.ownerNode?.id).toBe("LsCustomer");

      const unqualified = resolveFieldRefAt(tokenAt("status = 'paid' and"), doc);
      expect(unqualified?.typeName).toBe("LsOrder");
      expect(unqualified?.prop.id).toBe("status");
    });

    it("a view over a view scopes the upstream view and completes its fields", () => {
      const [filter] = argsOf("db.view.filter", 1);
      expect(getQueryScope(filter, doc)).toEqual({
        allowedTypes: ["LsOrderDetails"],
        unqualifiedTarget: "LsOrderDetails",
      });
      expect(
        getQueryCompletionScope(filter, doc)!
          .getFields("LsOrderDetails")
          .map((p) => p.id),
      ).toEqual(["id", "customerName", "regionName", "parentName"]);
      const ref = resolveFieldRefAt(tokenAt("customerName != ''"), doc);
      expect(ref?.prop.id).toBe("customerName");
      expect(ref?.prop.ownerNode?.ownerNode?.id).toBe("LsOrderDetails");
    });
  });

  describe("@db.view.joins", () => {
    it("scopes the target, the entry and the joins declared before it (chained joins)", () => {
      expect(getQueryScope(argsOf("db.view.joins", 0)[1], doc)).toEqual({
        allowedTypes: ["LsCustomer", "LsOrder"],
        unqualifiedTarget: "LsOrder",
      });
      expect(getQueryScope(argsOf("db.view.joins", 1)[1], doc)).toEqual({
        allowedTypes: ["LsRegion", "LsOrder", "LsCustomer"],
        unqualifiedTarget: "LsOrder",
      });
      expect(getQueryScope(argsOf("db.view.joins", 2)[1], doc)).toEqual({
        allowedTypes: ["LsParent", "LsOrder", "LsCustomer", "LsRegion"],
        unqualifiedTarget: "LsOrder",
      });
    });

    it("resolves an alias qualifier in a join condition", () => {
      const ref = resolveFieldRefAt(
        tokenAt("LsParent.id = LsCustomer.parentId", "LsParent.".length),
        doc,
      );
      expect(ref?.typeName).toBe("LsParent");
      expect(ref?.prop.id).toBe("id");
      const earlier = resolveFieldRefAt(
        tokenAt("LsParent.id = LsCustomer.parentId", "LsParent.id = LsCustomer.".length),
        doc,
      );
      expect(earlier?.typeName).toBe("LsCustomer");
      expect(earlier?.prop.id).toBe("parentId");
    });
  });

  describe("@db.view.joins ordering (first-row join)", () => {
    it("scopes the join target only; keys resolve through the alias", () => {
      const order = argsOf("db.view.joins", 4)[3];
      expect(order.orderNode).toBeDefined();
      expect(getQueryScope(order, doc)).toEqual({
        allowedTypes: ["LsFirstOrder"],
        unqualifiedTarget: "LsFirstOrder",
      });
      const key = resolveFieldRefAt(tokenAt("amount desc"), doc);
      expect(key?.typeName).toBe("LsFirstOrder");
      expect(key?.prop.id).toBe("amount");
      expect(key?.prop.ownerNode?.ownerNode?.id).toBe("LsOrder");
      const qualified = resolveFieldRefAt(
        tokenAt("LsFirstOrder.status`", "LsFirstOrder.".length),
        doc,
      );
      expect(qualified?.prop.id).toBe("status");
    });
  });

  it.each([
    ["db.amount.currency.ref", "currency"],
    ["db.unit.ref", "unit"],
  ])(
    "@%s is a reference of the field it names: find-references and rename reach it",
    (name, sibling) => {
      const [arg] = argsOf(name);
      expect(getQueryScope(arg, doc)).toEqual({ allowedTypes: [], unqualifiedTarget: "LsPrice" });
      const at = posOf(`@${name} '${sibling}'`, `@${name} '`.length);
      expect(resolveFieldRefAt(arg, doc)?.prop.id).toBe(sibling);
      const def = posOf(`${sibling}: string`);
      const usages = doc.getUsageListAt(def.line, def.character)?.map((u) => u.range.start);
      expect(usages).toContainEqual(at);
    },
  );

  describe("@db.compute", () => {
    it("scopes the view's own fields, unqualified", () => {
      const [expr] = argsOf("db.compute");
      expect(expr.exprNode).toBeDefined();
      expect(getQueryScope(expr, doc)).toEqual({ allowedTypes: [], unqualifiedTarget: "LsRanked" });
      expect(
        getQueryCompletionScope(expr, doc)!
          .getFields("LsRanked")
          .map((p) => p.id),
      ).toEqual(["id", "firstAmount", "score"]);
    });

    it("resolves an expression leaf and lists it among the field's references", () => {
      const ref = resolveFieldRefAt(tokenAt("firstAmount, 0)"), doc);
      expect(ref?.typeName).toBe("LsRanked");
      expect(ref?.prop.id).toBe("firstAmount");
      const def = posOf("firstAmount?: LsFirstOrder.amount");
      const usages = doc.getUsageListAt(def.line, def.character);
      expect(usages?.map((u) => u.range.start)).toContainEqual(posOf("firstAmount, 0)"));
    });
  });

  describe("@db.compute.host (since 0.1.205)", () => {
    it("completion: an input offers the view's own fields, unqualified (the @db.compute scope)", () => {
      const [input] = argsOf("db.compute.host");
      const scope = getFieldPathCompletionScope(input, doc, input.range.start.character + 2)!;
      expect(scope.typeName).toBe("LsHostRows");
      expect(scope.chain).toEqual([]);
      expect(scope.fields.map((p) => p.id)).toEqual(["id", "state", "stateLabel"]);
    });

    it("go-to-definition and find-references: an input resolves to the view field it names", () => {
      const [input] = argsOf("db.compute.host");
      const ref = resolveFieldRefAt(input, doc);
      expect(ref?.typeName).toBe("LsHostRows");
      expect(ref?.prop.id).toBe("state");
      const def = posOf("state: LsOrder.status");
      const usages = doc.getUsageListAt(def.line, def.character);
      expect(usages?.map((u) => u.range.start)).toContainEqual(posOf("'state'", 1));
    });

    it("hover: the docs state the contract; repeatable, not passed through a chain ref", () => {
      const token = tokenAt("@db.compute.host", 1);
      expect(token.text).toBe("@db.compute.host");
      expect(doc.resolveAnnotation(token.text.slice(1))?.renderDocs(token.text)).toContain(
        "Inputs list every field whose data the value may reveal",
      );
      const compute = (doc.config.annotations!.db as TAnnotationsTree).compute as TAnnotationsTree;
      const spec = compute.host;
      expect(isAnnotationSpec(spec)).toBe(true);
      if (!isAnnotationSpec(spec)) return;
      expect(spec.config).toMatchObject({
        nodeType: ["prop"],
        multiple: true,
        mergeStrategy: "append",
        passedWhenReferred: false,
      });
      expect(spec.arguments.map((a) => [a.name, a.type, a.optional])).toEqual([
        ["input", "string", true],
      ]);
    });
  });

  describe("@db.view.having", () => {
    it("scopes the view's own fields, unqualified", () => {
      const [having] = argsOf("db.view.having");
      expect(getQueryScope(having, doc)).toEqual({
        allowedTypes: [],
        unqualifiedTarget: "LsTotals",
      });
      expect(
        getQueryCompletionScope(having, doc)!
          .getFields("LsTotals")
          .map((p) => p.id),
      ).toEqual(["status", "total", "maxLevel", "topCustomer", "peak"]);
      const ref = resolveFieldRefAt(tokenAt("total > 100"), doc);
      expect(ref?.typeName).toBe("LsTotals");
      expect(ref?.prop.id).toBe("total");
    });
  });

  describe("@db.agg.*", () => {
    it("a condition has the scope of the owner view's filter", () => {
      const [, condition] = argsOf("db.agg.sum");
      expect(getQueryScope(condition, doc)).toEqual({
        allowedTypes: ["LsOrder", "LsCustomer"],
        unqualifiedTarget: "LsOrder",
      });
      expect(resolveFieldRefAt(tokenAt("amount > 0"), doc)?.prop.id).toBe("amount");
      expect(
        resolveFieldRefAt(tokenAt("LsCustomer.name != 'x'", "LsCustomer.".length), doc)?.prop.id,
      ).toBe("name");
    });

    it("the field string is a field path of the entry table", () => {
      const [field] = argsOf("db.agg.sum");
      const scope = getFieldPathCompletionScope(field, doc, field.range.start.character + 2)!;
      expect(scope.typeName).toBe("LsOrder");
      expect(scope.chain).toEqual([]);
      expect(scope.fields.map((p) => p.id)).toContain("amount");
      expect(resolveFieldRefAt(field, doc)?.prop.id).toBe("amount");
    });

    it("a dotted field completes level by level and resolves its last segment", () => {
      const [field] = argsOf("db.agg.max");
      const afterDot = field.range.start.character + "'settings.".length + 1;
      const scope = getFieldPathCompletionScope(field, doc, afterDot)!;
      expect(scope.typeName).toBe("LsOrder");
      expect(scope.chain).toEqual(["settings"]);
      expect(scope.fields.map((p) => p.id)).toEqual(["level"]);
      expect(resolveFieldRefAt(field, doc)?.prop.id).toBe("level");
    });

    it("on a chain-ref field the field string is a path of the referenced type", () => {
      const [field] = argsOf("db.agg.max", 1);
      expect(
        getFieldPathCompletionScope(field, doc, field.range.start.character + 2)?.typeName,
      ).toBe("LsCustomer");
      expect(resolveFieldRefAt(field, doc)?.prop.id).toBe("name");
    });

    it("a field typed with a semantic primitive (`number.int`) reads the entry table", () => {
      const [field] = argsOf("db.agg.max", 2);
      expect(
        getFieldPathCompletionScope(field, doc, field.range.start.character + 2)?.typeName,
      ).toBe("LsOrder");
      expect(resolveFieldRefAt(field, doc)?.prop.id).toBe("amount");
    });
  });

  describe("@db.rel.filter", () => {
    it("scopes the related type of a @db.rel.from", () => {
      const [filter] = argsOf("db.rel.filter", 1);
      expect(getQueryScope(filter, doc)).toEqual({
        allowedTypes: ["LsOrder"],
        unqualifiedTarget: "LsOrder",
      });
      expect(
        resolveFieldRefAt(tokenAt("LsOrder.status = 'paid'", "LsOrder.".length), doc)?.prop.id,
      ).toBe("status");
    });

    it("scopes the related type and the junction of a @db.rel.via", () => {
      const [filter] = argsOf("db.rel.filter", 0);
      expect(getQueryScope(filter, doc)).toEqual({
        allowedTypes: ["LsTag", "LsOrderTag"],
        unqualifiedTarget: "LsTag",
      });
      expect(
        resolveFieldRefAt(tokenAt("LsOrderTag.weight > 1", "LsOrderTag.".length), doc)?.prop.id,
      ).toBe("weight");
      expect(resolveFieldRefAt(tokenAt("label != ''"), doc)?.prop.id).toBe("label");
    });
  });

  describe("@db.amount.currency.ref / @db.unit.ref", () => {
    it.each([
      ["db.amount.currency.ref", "currency"],
      ["db.amount.minor.ref", "currency"],
      ["db.unit.ref", "unit"],
    ])(
      "@%s offers the string-valued fields of its table, inherited ones included, and goes to the one it names",
      (name, sibling) => {
        const annotation = doc.annotations.find((a) => a.name === name)!;
        // every string-valued field — not the annotated field, a number, a
        // boolean, an object or a nested path
        expect(getValueCandidates(annotation.token, 0, doc)?.map((c) => c.value)).toEqual([
          "currency",
          "unit",
          "label",
          "note",
          "status",
          "zone",
          "kind",
          "iso",
        ]);
        const declared = getDeclaredValue(annotation.args[0], doc);
        expect(declared?.value).toBe(sibling);
        // the field the base declares
        expect(declared?.definition?.token.range.start).toEqual(posOf(`${sibling}: string`));
      },
    );
  });

  describe("@db.rel.store (since 0.1.196)", () => {
    it("completion: offered under @db.rel on a prop, documented", () => {
      // what the editor walks: `config.annotations` by the typed segments
      const rel = (doc.config.annotations!.db as TAnnotationsTree).rel as TAnnotationsTree;
      expect(Object.keys(rel)).toContain("store");
      const spec = rel.store;
      expect(isAnnotationSpec(spec)).toBe(true);
      if (!isAnnotationSpec(spec)) return;
      expect(spec.config.nodeType).toEqual(["prop"]);
      expect(spec.arguments).toEqual([]);
      expect(spec.renderDocs("@db.rel.store")).toContain("no foreign key in the model");
    });

    it("hover: the annotation token resolves to the spec and its docs", () => {
      const token = tokenAt("@db.rel.store", 1);
      expect(token.text).toBe("@db.rel.store");
      const spec = doc.resolveAnnotation(token.text.slice(1));
      expect(spec?.renderDocs(token.text)).toContain(
        "Valid only on a table whose adapter reads relations in-read",
      );
    });

    it("diagnostics: K1 lands on the annotation", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "db-lsp-store-"));
      const source = [
        "@db.table 'k_people'",
        "export interface KPerson {",
        "    @meta.id",
        "    id: number",
        "}",
        "export interface KForm {",
        "    @db.rel.store",
        "    lead?: KPerson",
        "}",
      ].join("\n");
      writeFileSync(join(rootDir, "k.as"), source);
      const repo = await build({
        rootDir,
        entries: ["k.as"],
        plugins: [tsPlugin(), dbPlugin()],
      });
      const messages = [...(await repo.diagnostics()).values()].flat();
      const k1 = messages.find((m) => m.message.startsWith("@db.rel.store is only valid"));
      expect(k1?.severity).toBe(1);
      expect(k1?.range.start).toEqual({ line: 6, character: 4 });
    });
  });

  /** Diagnostics of a one-file document: message, severity and start of each. */
  async function diagnosticsOf(lines: string[]) {
    const rootDir = mkdtempSync(join(tmpdir(), "db-lsp-diag-"));
    writeFileSync(join(rootDir, "d.as"), lines.join("\n"));
    const repo = await build({ rootDir, entries: ["d.as"], plugins: [tsPlugin(), dbPlugin()] });
    return [...(await repo.diagnostics()).values()]
      .flat()
      .map((m) => ({ message: m.message, severity: m.severity, start: m.range.start }));
  }

  describe("@db.column.version.token (since 0.1.196)", () => {
    it("completion: offered under @db.column.version on a prop, documented", () => {
      const column = (doc.config.annotations!.db as TAnnotationsTree).column as TAnnotationsTree;
      const version = column.version as TAnnotationsTree;
      expect(Object.keys(version)).toContain("token");
      const spec = version.token;
      expect(isAnnotationSpec(spec)).toBe(true);
      if (!isAnnotationSpec(spec)) return;
      expect(spec.config.nodeType).toEqual(["prop"]);
      expect(spec.arguments).toEqual([]);
      expect(spec.renderDocs("@db.column.version.token")).toContain(
        "an opaque string the store issues",
      );
    });

    it("hover: the annotation token resolves to the spec and its docs; @db.column.version names it", () => {
      const token = tokenAt("@db.column.version.token", 1);
      expect(token.text).toBe("@db.column.version.token");
      const spec = doc.resolveAnnotation(token.text.slice(1));
      expect(spec?.renderDocs(token.text)).toContain("supportsVersionTokens()");
      expect(
        doc.resolveAnnotation("db.column.version")?.renderDocs("@db.column.version"),
      ).toContain("A string field with `@db.column.version.token`");
    });

    it("diagnostics: its errors land on the annotation; a bare string version points to it", async () => {
      const messages = await diagnosticsOf([
        "@db.table 't_docs'",
        "export interface TDoc {",
        "    @meta.id",
        "    id: number",
        "    @db.column.version.token",
        "    etag: string",
        "}",
        "@db.table 't_notes'",
        "export interface TNote {",
        "    @meta.id",
        "    id: number",
        "    @db.column.version",
        "    etag: string",
        "}",
      ]);
      expect(messages).toEqual([
        {
          message: "@db.column.version.token requires @db.column.version on the same field",
          severity: 1,
          start: { line: 4, character: 4 },
        },
        {
          message:
            "@db.column.version on a string field: a string version is issued by the store — add @db.column.version.token",
          severity: 1,
          start: { line: 11, character: 4 },
        },
      ]);
    });
  });

  describe("@db.default.store (since 0.1.196)", () => {
    it("completion: offered under @db.default on a prop, documented", () => {
      const dflt = (doc.config.annotations!.db as TAnnotationsTree).default as TAnnotationsTree;
      expect(Object.keys(dflt)).toContain("store");
      const spec = dflt.store;
      expect(isAnnotationSpec(spec)).toBe(true);
      if (!isAnnotationSpec(spec)) return;
      expect(spec.config.nodeType).toEqual(["prop"]);
      expect(spec.arguments).toEqual([]);
      expect(spec.renderDocs("@db.default.store")).toContain(
        "The store fills this value when an insert leaves it out",
      );
    });

    it("hover: the annotation token resolves to the spec and its docs", () => {
      const token = tokenAt("@db.default.store", 1);
      expect(token.text).toBe("@db.default.store");
      const spec = doc.resolveAnnotation(token.text.slice(1));
      expect(spec?.renderDocs(token.text)).toContain("lists `store` in `nativeDefaultFns()`");
    });

    it("diagnostics: its errors land on the annotation", async () => {
      const messages = await diagnosticsOf([
        "@db.table 's_docs'",
        "export interface SDoc {",
        "    @meta.id",
        "    id: number",
        "    @db.default.store",
        "    @db.default.uuid",
        "    code: string",
        "    @db.default.store",
        "    tags: string[]",
        "}",
      ]);
      expect(messages).toEqual([
        {
          message:
            "@db.default.store cannot coexist with @db.default.uuid — a field has one default",
          severity: 1,
          start: { line: 4, character: 4 },
        },
        {
          message: "@db.default.store requires a scalar field — the store fills a column",
          severity: 1,
          start: { line: 7, character: 4 },
        },
      ]);
    });
  });

  describe("ref argument completion filters", () => {
    it("@db.view.for offers tables and views — not aliases or plain interfaces", () => {
      const accepts = refFilterOf("db.view.for");
      expect(accepts("LsOrder")).toBe(true);
      expect(accepts("LsOrderDetails")).toBe(true);
      expect(accepts("LsParent")).toBe(false);
      expect(accepts("LsPlain")).toBe(false);
    });

    it("@db.view.joins offers tables, views and aliases", () => {
      const accepts = refFilterOf("db.view.joins");
      expect(accepts("LsOrder")).toBe(true);
      expect(accepts("LsOrderDetails")).toBe(true);
      expect(accepts("LsParent")).toBe(true);
      expect(accepts("LsPlain")).toBe(false);
    });

    it("@db.alias offers tables and views — never another alias", () => {
      const accepts = refFilterOf("db.alias");
      expect(accepts("LsCustomer")).toBe(true);
      expect(accepts("LsOrderDetails")).toBe(true);
      expect(accepts("LsParent")).toBe(false);
    });

    it("@db.rel.via offers tables only", () => {
      const accepts = refFilterOf("db.rel.via");
      expect(accepts("LsOrderTag")).toBe(true);
      expect(accepts("LsOrderDetails")).toBe(false);
      expect(accepts("LsParent")).toBe(false);
    });
  });
});

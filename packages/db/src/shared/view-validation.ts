import type {
  AtscriptDoc,
  SemanticNode,
  SemanticPropNode,
  SemanticRefNode,
  TAnnotationSpecConfig,
  Token,
  TMessages,
} from "@atscript/core";
import { isArray, isInterface, isProp, isRef, isStructure } from "@atscript/core";
import { NAV_PROP_ANNOTATIONS } from "@atscript/core/nav";

import {
  AGG_ANNOTATIONS,
  SUPPORTED_AGGREGATE_FNS,
  NULL_WHEN_EMPTY_AGGREGATE_FNS,
} from "../query/aggregate-fns";
import {
  annotationTarget,
  effectiveAnnotationNames,
  getAnnotationAlias,
  getTypeFields,
  isViewField,
  primitiveBaseType,
} from "./annotation-utils";
import { JSON_LEAF_TYPES } from "./derived-rules";
import { ENCRYPTED_SEARCH_FEATURES } from "./search-fields";
import { isDbSourceDecl, viewJoins, viewScopeTypes } from "./validation-utils";

/** `@db.agg.*` annotations that are never NULL (the counts: 0 over no value). */
const NULL_SAFE_AGG_ANNOTATIONS = SUPPORTED_AGGREGATE_FNS.filter(
  (fn) => !NULL_WHEN_EMPTY_AGGREGATE_FNS.has(fn),
).map((fn) => `db.agg.${fn}`);

/**
 * What a chain type-ref (`Order.payload.customer.id`) reads, as the compiler
 * sees it — the one chain walk views (VW8) and `@db.column.derived` share.
 * @since 0.1.141
 */
export interface TJsonChainInfo {
  /** The referenced type (`Order`). */
  typeName: string;
  /** The chain segments below it (`["payload", "customer", "id"]`). */
  chain: string[];
  /** `false` when a step could not be resolved — the callers stay silent (sync reports it). */
  resolved: boolean;
  /**
   * 1-based index of the first step that is a `@db.json` prop or an array
   * (the JSON root), if any — a `@db.json` prop unless {@link viaArray}.
   */
  jsonRoot?: number;
  /** Some step (the leaf included) is an array. */
  viaArray: boolean;
  /** Some step (the leaf included) is `@db.encrypted`. */
  viaEncrypted: boolean;
  /** Some step (the leaf included) is declared optional. */
  optional: boolean;
  /** Primitive base type of the leaf (`string`, `number`, …), `undefined` when it is not a primitive. */
  leafType?: string;
}

/**
 * Walks a chain ref step by step (`Order.payload`, `Order.payload.customer`, …)
 * and reports the JSON root, arrays, encryption, optionality and the leaf type.
 * A chain shorter than 2 is not a field path (`resolved: false`).
 * @since 0.1.141
 */
export function jsonChainInfo(ref: SemanticRefNode, doc: AtscriptDoc): TJsonChainInfo {
  const typeName = ref.id ?? "";
  const chain = ref.chain.map((t) => t.text);
  const info: TJsonChainInfo = {
    typeName,
    chain,
    resolved: false,
    viaArray: false,
    viaEncrypted: false,
    optional: false,
  };
  if (!typeName || chain.length < 2) return info;
  for (let i = 1; i <= chain.length; i++) {
    const step = doc.unwindType(typeName, chain.slice(0, i));
    if (!step) return info;
    const node = step.node;
    const prop = node && isProp(node) ? node : undefined;
    if (prop?.has("optional")) info.optional = true;
    if (prop && prop.countAnnotations("db.encrypted") > 0) info.viaEncrypted = true;
    const isJsonProp = prop !== undefined && prop.countAnnotations("db.json") > 0;
    const isArr = isArray(step.def);
    if (isArr) info.viaArray = true;
    if (info.jsonRoot === undefined && (isJsonProp || isArr)) {
      info.jsonRoot = i;
    }
    if (i === chain.length) info.leafType = primitiveBaseType(step.def);
  }
  info.resolved = true;
  return info;
}

/** Read seals of a view field ({@link viewFieldSeals}). @since 0.1.162 */
export interface TViewFieldSeals {
  writeOnly: boolean;
  encrypted: boolean;
}

/**
 * The read seals a view field takes from the source field it reads, as the
 * compiler sees them (compile-time mirror of the runtime `sourceFieldSeals`,
 * which stamps them onto the view column — these annotations are
 * `passedWhenReferred: false`, so they are not in the field's own metadata):
 * - `writeOnly` — the source path or an ancestor object is `@db.writeOnly`;
 * - `encrypted` — the source path or an ancestor object is `@db.encrypted`.
 *
 * (A `@db.json` source is no seal: a view reads a primitive JSON column's
 * typed value, and an object one needs its own `@db.json`.)
 *
 * The source is the chain ref (`pin?: Account.pin`), or else the entry table's
 * same-named field (or an aggregate's field) of a `@db.view.for` view. A source
 * field that is itself a view field passes on its own seals. Computed fields
 * and fields of anything but a view report no seal — a field a view inherits
 * from its entry (`extends`) included: it IS the entry's field and carries
 * its own seals.
 * @since 0.1.162
 */
export function viewFieldSeals(field: SemanticNode, doc: AtscriptDoc, depth = 0): TViewFieldSeals {
  const seals: TViewFieldSeals = { writeOnly: false, encrypted: false };
  if (depth > 8 || !isViewField(field) || field.countAnnotations("db.compute") > 0) return seals;
  let typeName: string | undefined;
  let path: string[];
  const def = field.getDefinition();
  if (def && isRef(def) && (def as SemanticRefNode).hasChain) {
    typeName = def.id;
    path = (def as SemanticRefNode).chain.map((t) => t.text);
  } else {
    const view = field.ownerNode!.ownerNode!;
    typeName = getAnnotationAlias(view, "db.view.for");
    const agg = aggAnnotationOf(field);
    const aggField = agg?.args[0]?.text;
    if (agg && (!aggField || aggField === "*")) return seals; // COUNT(*) reads no field
    path = (aggField ?? field.id ?? "").split(".");
  }
  if (!typeName || !path.length || !path[0]) return seals;
  // One segment at a time, each step from the previous one's definition
  let step: TPathStep | undefined = doc.unwindType(typeName, [path[0]]);
  for (let i = 1; step; i++) {
    const node = step.node;
    if (node && isProp(node)) {
      if (node.countAnnotations("db.writeOnly") > 0) seals.writeOnly = true;
      if (node.countAnnotations("db.encrypted") > 0) seals.encrypted = true;
      // A view over a view: the source view's field carries its own seals
      const inner = viewFieldSeals(node, step.doc, depth + 1);
      seals.writeOnly ||= inner.writeOnly;
      seals.encrypted ||= inner.encrypted;
    }
    if (i === path.length) break;
    step = propStep(step, path[i]);
  }
  return seals;
}

/** A resolved step of a field path (the shape `AtscriptDoc.unwindType` returns). */
interface TPathStep {
  doc: AtscriptDoc;
  node?: SemanticNode;
  def: SemanticNode;
}

/**
 * The step to the `name` prop of `step`'s object definition — an inherited
 * field included ({@link getTypeFields}) — its type ref resolved where it is
 * written.
 */
function propStep(step: TPathStep, name: string): TPathStep | undefined {
  const def = step.def;
  const prop =
    isInterface(def) || isStructure(def) ? getTypeFields(def, step.doc)?.get(name) : undefined;
  const propDef = prop?.getDefinition();
  if (!prop || !propDef) return undefined;
  if (!isRef(propDef)) return { doc: step.doc, node: prop, def: propDef };
  const unwound = step.doc.unwindRef(propDef as SemanticRefNode);
  return unwound && { doc: unwound.doc, node: prop, def: unwound.def };
}

/** {@link viewFieldSeals} of `field`, computed on first use. */
function lazySeals(field: SemanticNode, doc: AtscriptDoc): () => TViewFieldSeals {
  let seals: TViewFieldSeals | undefined;
  return () => (seals ??= viewFieldSeals(field, doc));
}

/**
 * A search annotation (`@db.column.searchable` / `@db.index.fulltext`) on a
 * view field whose source is `@db.writeOnly` — a search hit would reveal the
 * sealed value (the runtime refuses it at sync and on every query), or
 * `undefined`. The field's own `@db.writeOnly` is reported by that spec.
 */
function viewSourceSealProblem(
  token: Token,
  field: SemanticNode,
  annotation: string,
  seals: () => TViewFieldSeals,
): TMessages[number] | undefined {
  if (field.countAnnotations("db.writeOnly") > 0) return undefined;
  if (!seals().writeOnly) return undefined;
  return {
    message: `${annotation} on "${field.id}", which reads a @db.writeOnly source field — search results would reveal the sealed value`,
    severity: 1,
    range: token.range,
  };
}

/**
 * A search / index feature (`@db.column.searchable`, `@db.index.fulltext`,
 * `@db.index.geo`, `@db.search.vector`, `@db.search.filter`) on a field that
 * would read ciphertext: a field inside an `@db.encrypted` object, or a view
 * field over an encrypted source — or `undefined`. The field's own
 * `@db.encrypted` is reported by that spec.
 * @since 0.1.162
 */
export function encryptedSearchProblem(
  token: Token,
  doc: AtscriptDoc,
  annotation: string,
): TMessages[number] | undefined {
  const field = annotationTarget(token, doc);
  return field && encryptedProblem(token, field, annotation, lazySeals(field, doc));
}

function encryptedProblem(
  token: Token,
  field: SemanticNode,
  annotation: string,
  seals: () => TViewFieldSeals,
): TMessages[number] | undefined {
  if (field.countAnnotations("db.encrypted") > 0) return undefined;
  const where = encryptedAncestorName(field);
  const why =
    where !== undefined
      ? `it is inside the @db.encrypted field "${where}"`
      : seals().encrypted
        ? "it reads a @db.encrypted source field"
        : undefined;
  if (!why) return undefined;
  return {
    message: `${annotation} on "${field.id}" — ${why}; search over ciphertext is impossible`,
    severity: 1,
    range: token.range,
  };
}

/**
 * {@link viewSourceSealProblem}, else {@link encryptedSearchProblem} — the
 * view field's source seals computed once.
 */
export function sealedSearchProblem(
  token: Token,
  doc: AtscriptDoc,
  annotation: string,
): TMessages[number] | undefined {
  const field = annotationTarget(token, doc);
  if (!field) return undefined;
  const seals = lazySeals(field, doc);
  return (
    viewSourceSealProblem(token, field, annotation, seals) ??
    encryptedProblem(token, field, annotation, seals)
  );
}

/**
 * An annotation's `validate` refusing it on a field that reads ciphertext
 * ({@link encryptedSearchProblem}) — for the search features of sibling
 * adapter plugins too.
 * @since 0.1.162
 */
export function refuseCiphertext(annotation: string): TAnnotationSpecConfig["validate"] {
  return (token, _args, doc) => {
    const problem = encryptedSearchProblem(token, doc, annotation);
    return problem ? [problem] : [];
  };
}

/**
 * Navigation relation annotations — a navigation field holds another table's
 * rows, never part of this table's stored value. The one list of
 * `@atscript/core/nav` (`db.rel.store` included since 0.1.196).
 * @since 0.1.162
 */
export const NAV_ANNOTATIONS = NAV_PROP_ANNOTATIONS;

/** Whether a prop is a navigation field ({@link NAV_ANNOTATIONS}). */
export function isNavProp(prop: SemanticNode): boolean {
  return NAV_ANNOTATIONS.some((key) => prop.countAnnotations(key) > 0);
}

/**
 * Walks the fields stored in `root` (an interface, a structure or a type ref)
 * depth-first — nested objects, type refs and the fields an interface
 * inherits (since 0.1.192) included, navigation fields and arrays skipped —
 * and returns the first non-`undefined` result of `visit`.
 * `path` is the field's dotted path below `prefix`; `viaRef` tells whether
 * a type ref was followed to reach it.
 * @since 0.1.162
 */
export function findStoredField<T>(
  root: SemanticNode | undefined,
  doc: AtscriptDoc,
  visit: (prop: SemanticNode, path: string, viaRef: boolean) => T | undefined,
  prefix = "",
): T | undefined {
  const seen = new Set<SemanticNode>();
  const walk = (
    def: SemanticNode | undefined,
    defDoc: AtscriptDoc,
    viaRef: boolean,
    prefix: string,
  ): T | undefined => {
    if (!def || seen.has(def)) return undefined;
    seen.add(def);
    if (isRef(def)) {
      // resolved where it is written — an inherited field's ref may be another file
      const unwound = defDoc.unwindRef(def as SemanticRefNode);
      return unwound ? walk(unwound.def, unwound.doc, true, prefix) : undefined;
    }
    const props = isInterface(def) || isStructure(def) ? getTypeFields(def, defDoc) : undefined;
    if (!props) return undefined;
    for (const [name, prop] of props) {
      if (isNavProp(prop)) continue;
      const path = prefix ? `${prefix}.${name}` : name;
      const found = visit(prop, path, viaRef) ?? walk(prop.getDefinition(), defDoc, viaRef, path);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return walk(root, doc, false, prefix);
}

/**
 * A search feature ({@link ENCRYPTED_SEARCH_FEATURES}) declared inside the
 * TYPE of the `@db.encrypted` field carrying `token`, reached through a type
 * ref (`@db.encrypted profile: Address`, where `Address` has
 * `@db.index.fulltext city`) — the shared type's own annotations cannot see
 * that this use encrypts them. Fields declared inline are reported by their
 * own annotation (see {@link encryptedSearchProblem}).
 * @since 0.1.162
 */
export function encryptedTypeSearchProblem(
  token: Token,
  doc: AtscriptDoc,
): TMessages[number] | undefined {
  const field = annotationTarget(token, doc);
  if (!field) return undefined;
  const found = findStoredField(
    field.getDefinition(),
    doc,
    (prop, path, viaRef) => {
      if (!viaRef) return undefined;
      const feature = ENCRYPTED_SEARCH_FEATURES.find((key) => prop.countAnnotations(key) > 0);
      return feature ? { path, feature } : undefined;
    },
    field.id ?? "",
  );
  if (!found) return undefined;
  return {
    message: `@db.encrypted on "${field.id}" — its type declares @${found.feature} on "${found.path}"; search over ciphertext is impossible`,
    severity: 1,
    range: token.range,
  };
}

/** Name of the nearest `@db.encrypted` prop enclosing `field` (inline nested objects), if any. */
export function encryptedAncestorName(field: SemanticNode): string | undefined {
  for (let node = field.ownerNode; node; node = node.ownerNode) {
    if (isProp(node) && node.countAnnotations("db.encrypted") > 0) return node.id;
  }
  return undefined;
}

/**
 * VW8: a chain ref that passes through a `@db.json` or array node reads a
 * JSON leaf, which views can only extract as a string / number / boolean.
 * Intermediate nodes that `unwindType` can't reach are skipped (sync-time
 * resolution reports them).
 */
function validateJsonChain(
  fieldName: string,
  ref: SemanticRefNode,
  doc: AtscriptDoc,
  range: NonNullable<ReturnType<SemanticNode["token"]>>["range"],
): TMessages {
  const info = jsonChainInfo(ref, doc);
  // The JSON root is a step ABOVE the leaf (a leaf that is itself the JSON
  // column or an array reads the whole value, which is not a JSON-leaf read)
  if (!info.resolved || info.jsonRoot === undefined || info.jsonRoot >= info.chain.length) {
    return [];
  }
  if (info.leafType !== undefined && JSON_LEAF_TYPES.has(info.leafType)) return [];
  return [
    {
      message:
        `Field "${fieldName}" reads "${info.typeName}.${info.chain.join(".")}" inside a JSON-stored field — ` +
        `it must end at a string, number or boolean leaf`,
      severity: 1,
      range,
    },
  ];
}

/**
 * The fields of a view's `@db.view.for` entry by name, inherited ones
 * included ({@link getTypeFields}). A view that `extends` its entry shares
 * these prop nodes, so `viewEntryFields(view, doc)?.get(name) === prop` tells
 * a field the view inherits from its entry — which IS the entry's field: it
 * reads the entry's own column under its own name. `undefined` without an
 * entry, or when it does not resolve.
 * @since 0.1.205
 */
function viewEntryFields(
  owner: SemanticNode,
  doc: AtscriptDoc,
): ReadonlyMap<string, SemanticPropNode> | undefined {
  const entry = getAnnotationAlias(owner, "db.view.for");
  const decl = entry ? doc.getDeclarationOwnerNode(entry) : undefined;
  return decl?.node ? getTypeFields(decl.node, decl.doc) : undefined;
}

/**
 * A view inherits fields (`extends`) from its entry or from plain interfaces
 * only: a field another `@db.table` / `@db.view` declares would read a table
 * the view does not read. One error per `extends` name bringing such a field
 * (`entryFields`: {@link viewEntryFields}, `undefined` for an external view).
 * @since 0.1.205
 */
export function viewBaseProblems(
  owner: SemanticNode,
  doc: AtscriptDoc,
  entryFields: ReadonlyMap<string, SemanticPropNode> | undefined,
): TMessages {
  if (!isInterface(owner) || !owner.hasExtends) return [];
  const errors: TMessages = [];
  for (const ext of owner.extendsTokens) {
    const base = doc.unwindType(ext.text);
    const fields = base && getTypeFields(base.def, base.doc);
    for (const [name, prop] of fields ?? []) {
      if (entryFields?.get(name) === prop) continue;
      const declaring = prop.ownerNode?.ownerNode;
      if (!declaring || !isDbSourceDecl(declaring)) continue;
      errors.push({
        message: `A view extends only its @db.view.for entry or plain interfaces — "${ext.text}" brings the fields of "${declaring.id}"`,
        severity: 1,
        range: ext.range,
      });
      break;
    }
  }
  return errors;
}

/** The base type of a prop's definition when it is a primitive (`string`, `number`, …). */
function propBaseType(prop: SemanticNode, doc: AtscriptDoc): string | undefined {
  const def = prop.getDefinition();
  return primitiveBaseType(def && isRef(def) ? doc.unwindRef(def)?.def : def);
}

/** The field's own `@db.agg.*` annotation, if any. */
function aggAnnotationOf(prop: SemanticNode) {
  return prop.annotations?.find((a) => (AGG_ANNOTATIONS as string[]).includes(a.name));
}

/** Whether the field holds a conditional `@db.agg.sum` (a 2nd argument): `COALESCE(…, 0)`, never NULL. */
function isConditionalSum(prop: SemanticNode): boolean {
  return (prop.annotations ?? []).some((a) => a.name === "db.agg.sum" && a.args.length > 1);
}

/**
 * Whole-view checks, run once per `@db.view.for` interface:
 *
 * - a field the view inherits from its entry (`extends`) IS the entry's
 *   field ({@link viewEntryFields}) — no rule below applies to it; fields
 *   inherited from another `@db.table` / `@db.view` are refused
 *   ({@link viewBaseProblems});
 * - a chain ref reads the entry or a joined type — any other type is not in
 *   the view's FROM clause (since 0.1.205);
 * - a field without a chain ref (no aggregate, computed or ignored field)
 *   reads the entry's field of the same name: an error when the entry has
 *   none, a warning when their primitive types differ (since 0.1.205);
 * - VW7 — a field reading from a left-joined table must be optional (the
 *   join yields NULL for unmatched rows); `@db.agg.count` / `countDistinct`
 *   fields (they count 0, never NULL) and a conditional `@db.agg.sum`
 *   (`COALESCE(…, 0)`, since 0.1.205) are exempt.
 * - VW8 — a chain ref through a `@db.json` or array node must end at a
 *   primitive string / number / boolean leaf.
 * - H7 — a field reading an upstream view's `@db.compute.host` field (by
 *   chain ref or by name) is an error: it has no column (since 0.1.205).
 *   A host-computed field of this view reads nothing and is skipped.
 *
 * The view's fields include the ones it inherits (`extends`); those are
 * written in the base, so their problems are reported on `token` (the
 * view's `@db.view.for`).
 * @since 0.1.136
 */
export function validateViewInterface(
  owner: SemanticNode,
  doc: AtscriptDoc,
  token: Token,
): TMessages {
  const props = getTypeFields(owner, doc);
  if (!props) return [];
  const entryName = getAnnotationAlias(owner, "db.view.for");
  const entryFields = viewEntryFields(owner, doc);
  const errors: TMessages = viewBaseProblems(owner, doc, entryFields);

  const leftJoined = new Set<string>();
  for (const join of viewJoins(owner)) {
    const target = join.args[0]?.text;
    if (target && join.args[2]?.text === "left") {
      leftJoined.add(target);
    }
  }
  // The declarations a chain ref may read: the entry and every join target
  // (unchecked while one does not resolve — an import not loaded yet)
  const scopeDecls = viewScopeTypes(owner).map((name) => doc.getDeclarationOwnerNode(name)?.node);
  const scope = scopeDecls.every(Boolean) ? new Set(scopeDecls) : undefined;

  for (const [fieldName, prop] of props) {
    if (entryFields?.get(fieldName) === prop) continue;
    // A host-computed field reads no column (a chain ref only lends it a type)
    if (prop.countAnnotations("db.compute.host") > 0) continue;
    // A field another db entity brings is reported once, by viewBaseProblems
    const declaring = prop.ownerNode?.ownerNode;
    if (declaring && declaring !== owner && isDbSourceDecl(declaring)) continue;
    const def = prop.getDefinition();
    const range =
      declaring === owner
        ? (prop.token("identifier") ?? def?.token("identifier"))?.range
        : token.range;
    if (!range) continue;
    const ref = def && isRef(def) && (def as SemanticRefNode).hasChain ? def : undefined;

    if (!ref) {
      errors.push(...sameNameProblems(owner, fieldName, prop, doc, entryName, entryFields, range));
      continue;
    }

    const origin = doc.refOrigin(ref);
    const decl = ref.id && origin.getDeclarationOwnerNode(ref.id)?.node;
    if (scope && decl && !scope.has(decl)) {
      errors.push({
        message: `Field "${fieldName}" reads "${ref.id}", which the view does not join — add \`@db.view.joins ${ref.id}, …\``,
        severity: 1,
        range,
      });
      continue;
    }

    // H7: an upstream view's host field has no column to read
    const chain = (ref as SemanticRefNode).chain.map((t) => t.text);
    const read = ref.id ? origin.unwindType(ref.id, chain)?.node : undefined;
    if (read && isProp(read) && read.countAnnotations("db.compute.host") > 0) {
      errors.push(hostReadProblem(fieldName, `${ref.id}.${chain.join(".")}`, range));
      continue;
    }

    if (
      ref.id &&
      leftJoined.has(ref.id) &&
      !prop.has("optional") &&
      !NULL_SAFE_AGG_ANNOTATIONS.some((name) => prop.countAnnotations(name) > 0) &&
      !isConditionalSum(prop)
    ) {
      errors.push({
        message: `Field "${fieldName}" reads from left-joined "${ref.id}" and must be optional (${fieldName}?: …)`,
        severity: 1,
        range,
      });
    }

    errors.push(...validateJsonChain(fieldName, ref, origin, range));
  }

  return errors;
}

/**
 * The structure of a `@db.view.writable` view — a view whose rows stay 1:1
 * with its entry table's, so a controller can read through it and write to
 * the table (the boot check `AtscriptDbView.rowPreservingProblems` runs the
 * exact rule, unique keys of the joins included):
 *
 * - `@db.view.for` names a `@db.table`, and the view `extends` it — every
 *   field of the table is a field of the view (the same prop), its primary
 *   key included; a field the view declares is no `@meta.id`;
 * - not `@db.view.materialized`;
 * - no `@db.agg.*`, no `@db.view.having`;
 * - no `@db.view.filter`: writes go to the table, past the filter;
 * - every `@db.view.joins` is `'left'`;
 * - a field the view declares itself is optional — a write never carries
 *   it (join columns: VW7; `@db.compute` / `@db.compute.host` exempt).
 *
 * Each problem is reported on the annotation that causes it when the view
 * declares it, else on `token` (the `@db.view.writable`).
 * @since 0.1.205
 */
export function validateWritableView(
  owner: SemanticNode,
  doc: AtscriptDoc,
  token: Token,
): TMessages {
  const errors: TMessages = [];
  const fail = (message: string, range = token.range) =>
    errors.push({ message: `@db.view.writable: ${message}`, severity: 1, range });
  const rangeOf = (name: string) =>
    owner.annotations?.find((a) => a.name === name)?.token.range ?? token.range;

  const entryName = getAnnotationAlias(owner, "db.view.for");
  if (!entryName) {
    fail("the view needs @db.view.for naming the @db.table it writes to");
    return errors;
  }
  const entry = doc.getDeclarationOwnerNode(entryName)?.node;
  const entryFields = viewEntryFields(owner, doc);
  const props = getTypeFields(owner, doc);
  if (!entry || !entryFields || !props) return errors; // reported by @db.view.for
  const extendsEntry = [...entryFields].every(([name, prop]) => props.get(name) === prop);
  if (entry.countAnnotations("db.table") === 0) {
    fail(
      `the entry "${entryName}" must be a @db.table — the view writes to it`,
      rangeOf("db.view.for"),
    );
  } else if (!extendsEntry) {
    fail(
      `the view must extend its table — \`export interface ${owner.id} extends ${entryName} { … }\``,
    );
  }
  const refused: [annotation: string, message: string][] = [
    ["db.view.materialized", "a materialized view lags behind the writes"],
    ["db.view.having", "@db.view.having groups rows — a writable view has no aggregates"],
    [
      "db.view.filter",
      "@db.view.filter would hide rows that writes still reach (writes go to the table, past the filter) — " +
        "scope the rows with a transformFilter override or an ARBAC scope instead",
    ],
  ];
  for (const [annotation, message] of refused) {
    if (owner.countAnnotations(annotation) > 0) fail(message, rangeOf(annotation));
  }
  for (const join of viewJoins(owner)) {
    if (join.args[2]?.text !== "left") {
      fail(
        `the join on "${join.args[0]?.text ?? "?"}" must be 'left' — an inner join drops table rows from the view`,
        join.token.range,
      );
    }
  }
  for (const [name, prop] of props) {
    if (entryFields.get(name) === prop) continue;
    const own = prop.ownerNode?.ownerNode === owner;
    const agg = aggAnnotationOf(prop);
    if (agg) {
      fail(
        `"${name}" is an aggregate (@${agg.name}) — groups are not table rows`,
        own ? agg.token.range : undefined,
      );
    }
    // (without `extends` the key is not the table's anyway — reported above)
    const id = extendsEntry ? prop.annotations?.find((a) => a.name === "meta.id") : undefined;
    if (id) {
      fail(
        `"${name}" is @meta.id — the primary key of a writable view is its table's`,
        own ? id.token.range : undefined,
      );
    }
    if (extendsEntry && !agg && !id && ownFieldMustBeOptional(prop, entryName, doc)) {
      const def = prop.getDefinition();
      fail(
        `"${name}" must be optional (${name}?: …) — writes go to the table and never carry the view's own fields`,
        own ? (prop.token("identifier") ?? def?.token("identifier"))?.range : undefined,
      );
    }
  }
  return errors;
}

/**
 * Whether a field a `@db.view.writable` view declares itself is required
 * where it must be optional: a write body is the table's row (db-client
 * validates it against the served view type), so it never carries the
 * field. Exempt: a `@db.compute` field (server-managed), a
 * `@db.compute.host` field (H2 requires it optional already), a navigation
 * field (never required in a write) and a field reading a join target
 * (VW7 reports it for a left join, the join rule above an inner one).
 */
function ownFieldMustBeOptional(prop: SemanticNode, entryName: string, doc: AtscriptDoc): boolean {
  if (prop.has("optional") || isNavProp(prop)) return false;
  const def = prop.getDefinition();
  if (def && isRef(def) && (def as SemanticRefNode).hasChain && def.id !== entryName) return false;
  const names = effectiveAnnotationNames(prop, doc);
  return !names.has("db.compute") && !names.has("db.compute.host");
}

/**
 * H7 of `@db.compute.host` (since 0.1.205): a view field reading an upstream
 * view's host-computed field, which has no column.
 */
function hostReadProblem(
  fieldName: string,
  source: string,
  range: TMessages[number]["range"],
): TMessages[number] {
  return {
    message: `Field "${fieldName}" reads "${source}", which is host-computed and has no column — declare it on this view with @db.compute.host`,
    severity: 1,
    range,
  };
}

/**
 * A view field without a chain ref reads its entry's field of the same name:
 * an error when the entry has none, a warning when the primitive types
 * differ. Aggregates (their own field), computed, host-computed and ignored
 * fields read no same-named field — written on the field or given by an
 * `annotate` block: from any file for a field the view declares
 * ({@link effectiveAnnotationNames}; since 0.1.216), from the view's own file
 * for one it inherits.
 */
function sameNameProblems(
  owner: SemanticNode,
  fieldName: string,
  prop: SemanticNode,
  doc: AtscriptDoc,
  entryName: string | undefined,
  entryFields: ReadonlyMap<string, SemanticPropNode> | undefined,
  range: NonNullable<ReturnType<SemanticNode["token"]>>["range"],
): TMessages {
  if (!entryName || !entryFields || isNavProp(prop)) return [];
  const names = effectiveAnnotationNames(prop, doc);
  if (prop.ownerNode?.ownerNode !== owner) {
    // An inherited field is its parent's node, which a block on the view does
    // not write: the view's blocks in this file are matched by name
    for (const block of doc.structure().blocksOn(owner)) {
      if (!block.rank) continue; // `annotate View as Copy` writes into the copy
      for (const entry of block.entries) {
        if (entry.names.length !== 1 || entry.names[0] !== fieldName) continue;
        for (const a of entry.ref.annotations ?? []) names.add(a.name);
      }
    }
  }
  if (
    names.has("db.compute") ||
    names.has("db.compute.host") ||
    names.has("db.ignore") ||
    AGG_ANNOTATIONS.some((name) => names.has(name))
  ) {
    return [];
  }
  const source = entryFields.get(fieldName);
  if (!source) {
    return [
      {
        message: `Field "${fieldName}" reads "${entryName}.${fieldName}", which does not exist — type it with a chain ref (\`${fieldName}: Type.field\`) or mark it @db.ignore`,
        severity: 1,
        range,
      },
    ];
  }
  // H7: an entry view's host field has no column to read
  if (source.countAnnotations("db.compute.host") > 0) {
    return [hostReadProblem(fieldName, `${entryName}.${fieldName}`, range)];
  }
  const own = propBaseType(prop, doc);
  const read = propBaseType(source, doc);
  return own && read && own !== read
    ? [
        {
          message: `Field "${fieldName}" is a ${own}, but "${entryName}.${fieldName}" it reads is a ${read}`,
          severity: 2,
          range,
        },
      ]
    : [];
}

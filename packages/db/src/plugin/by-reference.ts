import { isArray, isGroup, isInterface, isProp, isRef, isStructure, isType } from "@atscript/core";
import type {
  AtscriptDoc,
  SemanticNode,
  SemanticRefNode,
  TAnnotationTokens,
  TMessages,
} from "@atscript/core";

import {
  effectiveAnnotationNames,
  effectiveAnnotations,
  isNullMember,
} from "../shared/annotation-utils";
import { DB_ENTITY_ANNOTATIONS } from "../shared/derived-rules";

/**
 * Warnings for the fields of `doc` (nested objects' too) declared by
 * reference to a field whose annotations decide how a patch of the field is
 * written, when the field does not carry them itself (on the field or from an
 * `annotate` block; any value) — a field declared by reference does not
 * inherit them ({@link patchAnnotations}). A `@db.table` / `@db.view` (its
 * `annotate` blocks count) maps its fields through references by its own
 * rule: it is not checked.
 */
export function byReferenceWarnings(doc: AtscriptDoc): TMessages {
  const out: TMessages = [];
  for (const node of doc.nodes) {
    if (isInterface(node) || isType(node)) {
      const names = effectiveAnnotationNames(node, doc);
      if (!DB_ENTITY_ANNOTATIONS.some((name) => names.has(name))) {
        checkFields(node.getDefinition(), doc, out);
      }
    }
  }
  return out;
}

/** Checks the fields of structure `def` (nested objects too) into `out`. */
function checkFields(def: SemanticNode | undefined, doc: AtscriptDoc, out: TMessages): void {
  if (!isStructure(def)) return;
  for (const [name, prop] of def.props) {
    const type = prop.getDefinition();
    const reference = fieldReference(type);
    if (!reference) {
      checkFields(type, doc, out);
      continue;
    }
    const { ref, nullable } = reference;
    const unwound = doc.unwindRef(ref);
    if (!isProp(unwound?.node)) continue;
    const carried = patchAnnotations(unwound.node, !nullable && isArrayType(unwound.def, doc), doc);
    if (carried.length === 0) continue;
    // (its own and its blocks' entries: the type reference never passes these)
    const own = effectiveAnnotations(prop, doc, { type: false });
    const missing = carried.filter((a) => !own.some((o) => o.name === a.name));
    const range = prop.token("identifier")?.range;
    if (missing.length === 0 || !range) continue;
    const target = `${ref.id}.${ref.chain.map((t) => t.text).join(".")}`;
    const list = missing.map(written).join(", ");
    const one = missing.length === 1;
    out.push({
      message: `Field '${name}' references ${target}, which carries ${list} — restate ${one ? list : "them"} on this field, or declare its type directly: a field declared by reference does not inherit ${one ? "it" : "them"}`,
      severity: 2,
      range,
    });
  }
}

/**
 * The annotations of `target` a form's patch of a field declared by
 * reference to it reads: `@db.json` / `@db.encrypted` when the field is an
 * array (`array`) — such an array is sent whole, without array operations —
 * and `@db.patch.strategy "merge"` — an emptied child of a merge object is
 * sent as `null`. Elsewhere they change nothing a form sends (an object or a
 * scalar goes out whole, `"replace"` is the default).
 */
function patchAnnotations(
  target: SemanticNode,
  array: boolean,
  doc: AtscriptDoc,
): TAnnotationTokens[] {
  return effectiveAnnotations(target, doc).filter((a) =>
    a.name === "db.patch.strategy"
      ? a.args[0]?.text === "merge"
      : (a.name === "db.json" || a.name === "db.encrypted") && array,
  );
}

/**
 * The field reference (`Table.field`) a field type is — in parentheses, or
 * with `| null` (`nullable`: a union field, which a form sends whole).
 */
function fieldReference(
  def: SemanticNode | undefined,
): { ref: SemanticRefNode; nullable: boolean } | undefined {
  const node = unparenthesized(def);
  if (isRef(node)) return node.hasChain ? { ref: node, nullable: false } : undefined;
  if (!isGroup(node) || node.entity !== "group" || node.op !== "|") return undefined;
  const values = node.unwrap().filter((member) => !isNullMember(member));
  const only = values.length === 1 ? unparenthesized(values[0]) : undefined;
  return isRef(only) && only.hasChain ? { ref: only, nullable: true } : undefined;
}

/** Whether a field type — references and parentheses unwound — is an array. */
function isArrayType(def: SemanticNode | undefined, doc: AtscriptDoc): boolean {
  const node = unparenthesized(def);
  return isRef(node) ? isArrayType(doc.unwindRef(node)?.def, doc) : isArray(node);
}

/** What parentheses hold: `(T)` is `T`. */
function unparenthesized(def: SemanticNode | undefined): SemanticNode | undefined {
  let node = def;
  while (isGroup(node) && node.entity === "group" && node.unwrap().length === 1) {
    node = node.unwrap()[0];
  }
  return node;
}

/** An annotation as written: `@db.patch.strategy "merge"`. */
function written(a: TAnnotationTokens): string {
  const args = a.args.map((t) => (t.type === "text" ? `"${t.text}"` : t.text));
  return [`@${a.name}`, ...args].join(" ");
}

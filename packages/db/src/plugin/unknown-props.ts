import { isInterface, isRef, isStructure } from "@atscript/core";
import type { AtscriptDoc, SemanticNode, TMessages } from "@atscript/core";

import { effectiveAnnotations, getTypeFields, unparenthesized } from "../shared/annotation-utils";
import { DB_ENTITY_ANNOTATIONS, unknownPropsProblem } from "../shared/derived-rules";

const KEY = "expect.unknownProps";

/** Stored as one value, or not a column of this table at all. */
const NO_COLUMNS = /^db\.(json|encrypted|ignore|compute\.host|rel\.(to|from|via))$/;

/**
 * Errors for `@expect.unknownProps 'ignore'` on a table or on an object that is
 * stored as columns. The table refuses it too when it is opened, also where this
 * does not look: in the type of a `T | null`.
 */
export function unknownPropsErrors(doc: AtscriptDoc): TMessages {
  const out: TMessages = [];
  for (const node of doc.nodes) {
    if (!isInterface(node)) continue;
    const names = new Set(effectiveAnnotations(node, doc).map((a) => a.name));
    if (DB_ENTITY_ANNOTATIONS.some((name) => names.has(name))) check(node, node, "", doc, out);
  }
  return out;
}

/** Checks `carrier`, a table or the field at `path`, whose object is `type`. */
// oxlint-disable-next-line max-params
function check(
  carrier: SemanticNode,
  type: SemanticNode | undefined,
  path: string,
  doc: AtscriptDoc,
  out: TMessages,
): void {
  const annotations = effectiveAnnotations(carrier, doc);
  if (path && annotations.some((a) => NO_COLUMNS.test(a.name))) return;
  const range = carrier.token("identifier")?.range;
  if (range && annotations.some((a) => a.name === KEY && a.args[0]?.text === "ignore")) {
    out.push({ message: unknownPropsProblem(path), severity: 1, range });
  }
  // (a type that contains itself ends here: such a table is refused anyway)
  if (path.split(".").length > 8) return;
  for (const [name, prop] of getTypeFields(type, doc) ?? []) {
    let def = unparenthesized(prop.getDefinition());
    if (isRef(def)) def = doc.unwindRef(def)?.def;
    if (isStructure(def) || isInterface(def))
      check(prop, def, path ? `${path}.${name}` : name, doc, out);
  }
}

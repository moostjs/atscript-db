import { AnnotationSpec, isPrimitive, isProp, isRef, annotationExample } from "@atscript/core";
import type {
  AtscriptDoc,
  SemanticExprItemNode,
  SemanticNode,
  TAnnotationsTree,
  TMessages,
  Token,
} from "@atscript/core";

import {
  annotationTarget,
  effectiveAnnotationNames,
  getDbTableOwner,
  getTypeFields,
  isNestedField,
  isViewField,
  isStringValued,
  primitiveBaseType,
  validateExclusiveWith,
} from "../../shared/annotation-utils";
import { NUMBER_FORMAT_DB_KEYS } from "../../shared/consts";
import { AGG_ANNOTATIONS } from "../../query/aggregate-fns";
import { numericTypeProblem } from "../../shared/numeric-operand";
import { validateQueryScope } from "../../shared/validation-utils";
import { isNavProp, viewFieldSeals } from "../../shared/view-validation";
import { fieldScopes, viewHavingScope } from "../lsp-scopes";

/** What a `@db.compute` field cannot also carry (VC1). */
const EXCLUSIVE_WITH = [...AGG_ANNOTATIONS, "db.json", "db.ignore"].map((key) => ({ key }));

/** The `@db.compute` expression token of a prop, if any. */
function computeArg(prop: SemanticNode | undefined): Token | undefined {
  return prop?.annotations?.find((a) => a.name === "db.compute")?.args[0];
}

/**
 * Whether a prop is typed exactly `number` (a plain primitive ref — no chain
 * ref, no `number.*` extension).
 */
function isPlainNumber(prop: SemanticNode, doc: AtscriptDoc): boolean {
  const def = prop.getDefinition();
  if (!def || !isRef(def) || def.hasChain || def.id !== "number") return false;
  return isPrimitive(doc.unwindType("number")?.def);
}

/**
 * Why an operand prop cannot be computed with, or `undefined` when it can:
 * its resolved type must be a `number` primitive — not `decimal`, not a
 * timestamp — and it must have storage (no `@db.ignore`).
 */
function operandProblem(prop: SemanticNode, doc: AtscriptDoc): string | undefined {
  if (prop.countAnnotations("db.ignore") > 0) return "is @db.ignore'd";
  if (prop.countAnnotations("db.compute.host") > 0) return "is host-computed (no column)";
  if (computeArg(prop)) return undefined; // typed `number` by its own @db.compute
  const def = prop.getDefinition();
  // resolved where it is written — an inherited operand may be another file
  const leaf = def && isRef(def) ? doc.unwindRef(def)?.def : def;
  const base = primitiveBaseType(leaf);
  if (base === undefined) return isStringValued(def, doc) ? "is a string" : undefined; // (a union of literals)
  return numericTypeProblem({ base, tags: isPrimitive(leaf) ? leaf.tags : undefined });
}

/** VC6 — whether an expression may be NULL (`/` by zero, an optional operand). */
function exprNullable(
  node: SemanticExprItemNode,
  props: ReadonlyMap<string, SemanticNode>,
): boolean {
  if ("value" in node) return false;
  if ("left" in node) {
    return node.op === "/" || exprNullable(node.left, props) || exprNullable(node.right, props);
  }
  if ("operand" in node) return exprNullable(node.operand, props);
  if ("args" in node) return node.args.every((a) => exprNullable(a, props));
  return props.get(node.fieldRef.text)?.has("optional") ?? false;
}

/**
 * VC4 — the first `@db.compute` cycle through `start`, as field names
 * (`rank → priority → rank`), or `undefined`.
 */
function findComputeCycle(
  start: string,
  props: ReadonlyMap<string, SemanticNode>,
): string[] | undefined {
  const path: string[] = [];
  const done = new Set<string>();
  const visit = (name: string): string[] | undefined => {
    const at = path.indexOf(name);
    if (at !== -1) return name === start ? [...path.slice(at), name] : undefined;
    if (done.has(name)) return undefined;
    const refs = computeArg(props.get(name))?.exprNode?.fieldRefs() ?? [];
    path.push(name);
    for (const ref of refs) {
      if (ref.typeRef) continue;
      const cycle = visit(ref.fieldRef.text);
      if (cycle) return cycle;
    }
    path.pop();
    done.add(name);
    return undefined;
  };
  return visit(start);
}

function validateCompute(token: Token, args: Token[], doc: AtscriptDoc): TMessages {
  const errors: TMessages = [];
  const error = (message: string, range = token.range) =>
    errors.push({ message, severity: 1, range });

  // VC1: a top-level field of a managed view (an annotate block's chained
  // entry is nested, and so is an entry of a block on a type that is no
  // interface), typed `number`, not an aggregate / JSON / ignored field
  const prop = annotationTarget(token, doc);
  const view = getDbTableOwner(token, doc);
  if (isNestedField(token, doc) || (prop && view?.countAnnotations("db.view.for") === 0)) {
    error("@db.compute is only valid on a field of a @db.view.for view");
    return errors;
  }
  if (!prop || !view) return errors;
  const field = prop.id ?? "field";
  errors.push(...validateExclusiveWith(token, "@db.compute", EXCLUSIVE_WITH, doc));
  if (!isPlainNumber(prop, doc)) {
    error(`Field "${field}" has a @db.compute and must be typed \`number\``);
  }

  const expr = args[0]?.exprNode;
  if (!expr) return errors;
  const refs = expr.fieldRefs();
  // the view's fields, inherited ones included
  const props = getTypeFields(view, doc) ?? new Map<string, SemanticNode>();

  // VC5: at least one field
  if (refs.length === 0) {
    error(
      "@db.compute needs at least one view field — a constant column is not supported",
      args[0].range,
    );
  }

  // VC2: unqualified fields of this view only — the scope the editor completes
  const scope = viewHavingScope(view);
  if (scope) {
    errors.push(
      ...validateQueryScope(
        args[0],
        scope,
        doc,
        "@db.compute references the view's own fields — declare it on the view first (`field: Type.field`)",
      ),
    );
  }

  // VC3: every operand is a number
  for (const ref of refs) {
    if (ref.typeRef) continue;
    const operand = props.get(ref.fieldRef.text);
    const why = operand && operandProblem(operand, doc);
    if (why) {
      error(
        `@db.compute operand '${ref.fieldRef.text}' ${why} — operands must be number fields`,
        ref.fieldRef.range,
      );
    }
  }

  // VC4: no cycle among computed fields
  if (prop.id) {
    const cycle = findComputeCycle(prop.id, props);
    if (cycle) {
      error(`@db.compute of "${field}" depends on itself: ${cycle.join(" → ")}`, args[0].range);
    }
  }

  // VC6: a nullable expression needs an optional field
  if (!prop.has("optional") && exprNullable(expr.expression, props)) {
    error(
      `Field "${field}" has a @db.compute that may be NULL and must be optional (${field}?: …) — ` +
        "it is NULL when an operand is NULL or a divisor is 0",
    );
  }
  return errors;
}

/**
 * The `db.*` keys a host-computed field may carry besides its own (H4): what
 * a UI formats the value with. Every other `db.*` and `@meta.id` describe a
 * column, which the field does not have.
 */
const HOST_DISPLAY_KEYS: ReadonlySet<string> = new Set([
  "db.compute.host",
  ...NUMBER_FORMAT_DB_KEYS,
]);

/**
 * The fields below input `path` of `view` (inherited and chain-ref types
 * resolved): the `@db.writeOnly` ones, and the readable leaves (those not
 * under one).
 */
function fieldsBelow(
  view: SemanticNode,
  path: string,
  doc: AtscriptDoc,
): { sealed: string[]; readable: string[] } {
  const sealed = new Set<string>();
  const readable = new Set<string>();
  const walk = (segments: string[], depth: number): void => {
    const members = depth > 8 ? [] : doc.pathMembers(view.id!, segments).filter(isProp);
    if (members.length === 0 && depth > 0) readable.add(segments.join("."));
    for (const member of members) {
      const next = [...segments, member.id!];
      if (member.countAnnotations("db.writeOnly") > 0) sealed.add(next.join("."));
      else walk(next, depth + 1);
    }
  };
  walk(path.split("."), 0);
  return { sealed: [...sealed], readable: [...readable] };
}

/**
 * Why `path` cannot be an input of a host-computed field of `view`, or
 * `undefined` when it can (H5): a field path of the view (inherited fields
 * included) with a column the host can read — not host-computed, not
 * `@db.ignore`, not a navigation field, not `@db.writeOnly` (its own or the
 * seal of the source it reads), not an object holding a `@db.writeOnly`
 * field (the seal narrows it, so the host would never get it whole: its
 * readable leaves are the inputs), not inside a value stored as one column (a
 * `@db.json` or `@db.encrypted` object): the whole field is the input. (A path
 * through an array does not resolve — "not a field".)
 */
function hostInputProblem(view: SemanticNode, path: string, doc: AtscriptDoc): string | undefined {
  const segments = path.split(".");
  const field = getTypeFields(view, doc)?.get(segments[0]);
  if (!field || (segments.length > 1 && !doc.unwindType(view.id!, segments))) {
    return `is not a field of "${view.id}"`;
  }
  for (let i = 1; i <= segments.length; i++) {
    const node = i === 1 ? field : doc.unwindType(view.id!, segments.slice(0, i))?.node;
    if (!node || !isProp(node)) continue;
    if (node.countAnnotations("db.compute.host") > 0) return "is host-computed itself";
    if (node.countAnnotations("db.ignore") > 0) return "is @db.ignore'd (no column)";
    if (isNavProp(node)) return "is a navigation field";
    const seals = i === 1 ? viewFieldSeals(node, doc.declaringDoc(node, doc)) : undefined;
    if (node.countAnnotations("db.writeOnly") > 0 || seals?.writeOnly) {
      return "is @db.writeOnly (a sealed value cannot be read)";
    }
    if (i === segments.length) break;
    // An ancestor stored as one value has no column per leaf
    const stored =
      node.countAnnotations("db.json") > 0
        ? "@db.json"
        : node.countAnnotations("db.encrypted") > 0 || seals?.encrypted
          ? "@db.encrypted"
          : undefined;
    if (stored) {
      const whole = segments.slice(0, i).join(".");
      return `is inside the ${stored} field "${whole}", stored as one value; name the whole field ('${whole}')`;
    }
  }
  const { sealed, readable } = fieldsBelow(view, path, doc);
  if (sealed.length === 0) return undefined;
  const instead =
    readable.length > 0
      ? `name its readable fields instead (${readable.map((leaf) => `'${leaf}'`).join(", ")})`
      : "it has no readable field";
  return `holds the @db.writeOnly field "${sealed[0]}" (a sealed value cannot be read); ${instead}`;
}

/**
 * H1–H6 of one `@db.compute.host` line (see the spec's description); H7, a
 * view field reading an upstream view's host field, is `validateViewInterface`'s.
 */
function validateComputeHost(token: Token, args: Token[], doc: AtscriptDoc): TMessages {
  const errors: TMessages = [];
  const error = (message: string, range = token.range) =>
    errors.push({ message, severity: 1, range });

  // H1: a top-level field of a view interface — not a table, not a nested
  // object, an annotate block's chained entry or an entry of a block on a
  // type that is no interface included
  const prop = annotationTarget(token, doc);
  if (isNestedField(token, doc) || (prop && !isViewField(prop))) {
    error("@db.compute.host is only valid on a top-level field of a @db.view");
    return errors;
  }
  if (!prop) return errors;
  const field = prop.id ?? "field";
  const view = getDbTableOwner(token, doc)!;
  const lines = (prop.annotations ?? []).filter((a) => a.name === "db.compute.host");
  const at = lines.findIndex((a) => a.token === token);
  // Reported once per field, by its first line
  if (at <= 0) {
    // H2: optional — rows from the database never carry it
    if (!prop.has("optional")) {
      error(
        `Field "${field}" is host-computed and must be optional (${field}?: …) — the database never returns it`,
      );
    }
    // H4: display annotations only (H3 — no column — is implied); none to
    // check when a block resets @db.compute.host
    const names = effectiveAnnotationNames(prop, doc);
    for (const name of names.has("db.compute.host") ? names : []) {
      if (name === "meta.id" || (name.startsWith("db.") && !HOST_DISPLAY_KEYS.has(name))) {
        error(
          `@db.compute.host cannot coexist with @${name} — a host-computed field has no column`,
        );
      }
    }
  }
  const input = args[0];
  if (!input) {
    // H6: a bare line declares no inputs — it stands alone
    if (lines.length > 1) {
      error("A bare @db.compute.host declares no inputs — it cannot be combined with inputs");
    }
    return errors;
  }
  // H6: no input repeated
  if (lines.slice(0, Math.max(at, 0)).some((a) => a.args[0]?.text === input.text)) {
    error(`@db.compute.host input '${input.text}' is listed twice`, input.range);
    return errors;
  }
  // H5: an own column-backed field of the view
  const why = hostInputProblem(view, input.text, doc);
  if (why) {
    error(
      `@db.compute.host input '${input.text}' ${why} — inputs are column-backed fields of this view`,
      input.range,
    );
  }
  return errors;
}

export const dbComputeAnnotations: TAnnotationsTree = {
  compute: {
    $self: new AnnotationSpec({
      description: annotationExample(
        "Declares a **computed view column**: closed arithmetic over the view's own " +
          "fields — dimensions, aggregates, first-row-join fields and other computed fields — " +
          "evaluated by the database, so the column sorts, filters and pages like any other.\n\n" +
          "Grammar: `+ - * /`, unary `-`, parentheses, numeric literals, `coalesce(a, b, …)`. " +
          "Every value is a double (`7 / 2 = 3.5`); a NULL operand yields NULL; division by zero " +
          "yields NULL — so an expression with `/` or an optional operand needs an optional field.",
        "@db.agg.count 'id', `Issue.status = 'open'`",
        "openCount: Issue.id",
        "",
        "@db.compute `openCount * 10 + coalesce(oldestSeverity, 0)`",
        "rank: number",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "expression",
        type: "expr",
        description:
          "Arithmetic over the view's own fields (unqualified): `+ - * /`, unary `-`, parentheses, " +
          "numbers, `coalesce(a, b, …)`.",
        fieldScope: fieldScopes.compute,
      },
      validate: validateCompute,
    }),
    host: new AnnotationSpec({
      description: annotationExample(
        "Declares a **host-computed view field**: the database has no column " +
          "for it — the host serving the view fills it after each read (a moost-db controller's " +
          "`computeHost(rows, ctx)`, a browser client, any runtime serving the model). Every " +
          "host of the view must compute it.\n\n" +
          "Each line names one **input**: a field of this view the host reads. **Inputs list " +
          "every field whose data the value may reveal** — the value is served only while every " +
          "input is visible to the caller, and selecting the field reads its inputs. A bare " +
          "`@db.compute.host` has no inputs.\n\n" +
          "Only on a top-level, optional field of a `@db.view`. It cannot be filtered, sorted, " +
          "grouped or aggregated (it exists only after the read). Display annotations " +
          "(`@meta.*`, `@ui.*`, `@db.amount.currency`, `@db.unit`, `@db.column.precision`) are " +
          "allowed; other `@db.*` describe a column and are not.",
        "@db.compute.host 'ownerId'",
        "@db.compute.host 'status'",
        "ownerLabel?: string",
      ),
      nodeType: ["prop"],
      multiple: true,
      mergeStrategy: "append",
      // A chain ref to a host field gets no column and no host-ness (H7 refuses it)
      passedWhenReferred: false,
      argument: {
        name: "input",
        type: "string",
        optional: true,
        description:
          "A field of this view the host reads to compute the value — list every field whose " +
          "data the value may reveal.",
        fieldScope: fieldScopes.compute,
      },
      validate: validateComputeHost,
    }),
  },
};

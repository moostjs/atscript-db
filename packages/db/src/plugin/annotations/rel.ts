import { AnnotationSpec, annotationExample } from "@atscript/core";
import type { AtscriptDoc, SemanticNode, TAnnotationsTree, Token } from "@atscript/core";
import {
  isArray,
  isInterface,
  isPrimitive,
  isQueryComparison,
  isQueryLogical,
  isRef,
  isStructure,
  type SemanticQueryComparisonNode,
  type SemanticQueryExprNode,
  type SemanticRefNode,
} from "@atscript/core";
import type { TMessages } from "@atscript/core";
import { NAV_PROP_ANNOTATIONS } from "@atscript/core/nav";
import {
  annotationTarget,
  checkedAsFieldOf,
  landedDeclaration,
  getAnnotationAlias,
  getDbTableOwner,
  getNavTargetRef,
  getNavTargetTypeName,
  getParentStruct,
  getParentTypeName,
  getTypeFields,
  refActionAnnotation,
  walkFieldAncestors,
} from "../../shared/annotation-utils";
import {
  findFKFieldsPointingTo,
  fkChainRef,
  forEachFieldRef,
  isAliasDecl,
  validateQueryScope,
  validateRefArgument,
} from "../../shared/validation-utils";
import { fieldScopes, isDbTable, relFilterScope } from "../lsp-scopes";

/** Whether a `@db.rel.filter` tells two relations over one key apart (`comments`, `visibleComments`). */
function areFiltered(a: SemanticNode, b: SemanticNode): boolean {
  return a.countAnnotations("db.rel.filter") + b.countAnnotations("db.rel.filter") > 0;
}

/**
 * X2b: on a `@db.table` a foreign key is a real constraint — one column of a
 * composite primary key is not unique on its own. Columns that together cover
 * the whole key (same alias, same target, each naming a top-level key column)
 * are a valid composite foreign key. Returns whether the FK (`alias` to
 * `targetProp` of `refTypeName`) is covered by the table's fields
 * `hostFields`. Cheap checks run before the sibling scan. The target's key
 * and the covering columns count inherited fields.
 */
function compositeFkCovered(
  hostFields: ReadonlyMap<string, SemanticNode>,
  alias: string | undefined,
  refTypeName: string,
  targetFields: ReadonlyMap<string, SemanticNode>,
  targetProp: SemanticNode,
): boolean {
  if (targetProp.countAnnotations("db.index.unique") > 0) return true;
  const pk = [...targetFields.entries()]
    .filter(([, p]) => p.countAnnotations("meta.id") > 0)
    .map(([name]) => name);
  if (pk.length <= 1) return true;
  const covered = new Set<string>();
  for (const [, sibling] of hostFields) {
    if (sibling.countAnnotations("db.rel.FK") === 0) continue;
    if (getAnnotationAlias(sibling, "db.rel.FK") !== alias) continue;
    const siblingDef = fkChainRef(sibling.getDefinition());
    // A chain into a nested path (`Ref.a.b`) does not cover the key column `a`.
    if (siblingDef && siblingDef.id === refTypeName) {
      if (siblingDef.chain.length === 1) covered.add(siblingDef.chain[0].text);
    }
  }
  return pk.every((name) => covered.has(name));
}

/** The message of a foreign key to one column of a composite primary key (X2b). */
function compositeFkMessage(target: string): string {
  return `@db.rel.FK target '${target}' is one column of a composite primary key — a foreign key must reference a unique column; for value help without a constraint use @ui.valueHelp`;
}

/** The message of a table's foreign key to a view's or plain interface's field (X3). */
function nonTableFkMessage(target: string): string {
  return `@db.rel.FK target '${target}' is not a field of a @db.table — a table's foreign key must reference a table; for value help from a view or dictionary use @ui.valueHelp`;
}

/** A foreign key's target: its type's document and fields, and the field named. */
interface TFkTarget {
  doc: AtscriptDoc;
  fields: ReadonlyMap<string, SemanticNode>;
  prop: SemanticNode;
}

/**
 * X3: whether foreign key `ref` (`Customer.id`) names a table's field — its
 * type carries `@db.table` as the runtime reads it: declared, written by a
 * mutating `annotate` block, or from the table an `annotate … as` copy or a
 * plain `type` stands for. A `@db.alias` names a source but is no table.
 */
function targetsTable(ref: SemanticRefNode, doc: AtscriptDoc): boolean {
  const declared = doc.resolveRefOwner(ref)?.node;
  if (declared && isAliasDecl(declared)) return false;
  const unwound = doc.refOrigin(ref).unwindType(ref.id!);
  return !!unwound?.doc.declarationAnnotations(unwound.def)?.some((a) => a.name === "db.table");
}

/**
 * The field a foreign key `ref` (`User.id`) names and the fields of its type
 * (inherited ones included), resolved where the reference is written — an
 * inherited or annotate block's field may be another file's. With `token`
 * (the `@db.rel.FK`), a key of the table its own block writes into is read
 * as the block lands it ({@link landedDeclaration}).
 */
function fkTarget(ref: SemanticRefNode, doc: AtscriptDoc, token?: Token): TFkTarget | undefined {
  const unwound = doc.refOrigin(ref).unwindType(ref.id!);
  const def = unwound && token ? landedDeclaration(token, doc, unwound.def) : unwound?.def;
  if (!unwound || !(isInterface(def) || isStructure(def)) || ref.chain.length === 0) {
    return undefined;
  }
  const fields = getTypeFields(def, unwound.doc);
  const prop = fields?.get(ref.chain[0].text);
  return fields && prop ? { doc: unwound.doc, fields, prop } : undefined;
}

/**
 * X3 and X2b for the foreign keys `@db.table` interface `owner` inherits. Each
 * one's own `@db.rel.FK` was checked on the type declaring it (a base that is
 * no table, or a table of its own), but it is a constraint of THIS table too:
 * its target must be a table, and the key it covers is checked over this
 * table's fields. Reported on the table's `@db.table`.
 */
export function inheritedForeignKeyProblems(
  owner: SemanticNode,
  doc: AtscriptDoc,
  range: Token["range"],
): TMessages {
  const fields = getTypeFields(owner, doc);
  const errors = [] as TMessages;
  for (const [name, prop] of fields ?? []) {
    if (prop.countAnnotations("db.rel.FK") === 0) continue;
    if (checkedAsFieldOf(prop, "db.rel.FK", owner)) continue;
    const ref = fkChainRef(prop.getDefinition());
    const target = ref && fkTarget(ref, doc);
    if (!ref || !target) continue;
    const alias = getAnnotationAlias(prop, "db.rel.FK");
    const toTable = targetsTable(ref, doc);
    if (toTable && compositeFkCovered(fields!, alias, ref.id!, target.fields, target.prop)) {
      continue;
    }
    const path = `${ref.id}.${ref.chain.map((c) => c.text).join(".")}`;
    const problem = toTable ? compositeFkMessage(path) : nonTableFkMessage(path);
    errors.push({ message: `Inherited field "${name}": ${problem}`, severity: 1, range });
  }
  return errors;
}

export const dbRelAnnotations: TAnnotationsTree = {
  rel: {
    FK: new AnnotationSpec({
      description: annotationExample(
        "Declares a foreign key reference on this field. The field must use a chain " +
          "reference type (e.g., `User.id`) whose target is a primary key (`@meta.id`) " +
          "or unique (`@db.index.unique`) field.\n\n" +
          "**Dual role:**\n" +
          "- On a `@db.table` interface, `@db.rel.FK` is a real constraint and drives DB-relation semantics — " +
          "  relation loading with `@db.rel.to` / `@db.rel.from`, junction pairing with `@db.rel.via`, etc. " +
          "  Its target must be a field of a `@db.table`; to pick values from a view over that table, reference " +
          "  the table's field and bind the picker with `@ui.valueHelp`.\n" +
          "- On any other interface (value-help sources, WF forms, plain interfaces), `@db.rel.FK` " +
          "  acts purely as the value-help indicator: the client-side picker resolver uses it to " +
          "  decide which fields render a value-help picker. The target's `@db.http.path` (published " +
          "  by its canonical readable controller) supplies the picker URL.\n" +
          "- In `/meta` (and `/meta/form/:name`) the marker is inherited through reference chains: " +
          "  a field declared as `code: Issue.code` where `Issue.code: Dict.code` carries `@db.rel.FK` " +
          "  is served with `ref` pointing at the terminal field (`Dict.code`) and `db.rel.FK: true`, " +
          "  so view fields get the dictionary picker. Runtime metadata is untouched.",
        "@db.rel.FK",
        "authorId: User.id",
        "",
        "// With alias (required when multiple FKs point to the same type)",
        '@db.rel.FK "author"',
        "authorId: User.id",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        optional: true,
        name: "alias",
        type: "string",
        description:
          "Alias for pairing with @db.rel.to. Required when multiple FKs point to the same target type.",
      },
      validate(token, args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;
        const alias = args[0]?.text;

        // F1 (relaxed): `@db.rel.FK` validates on any interface kind — @db.table hosts get the
        // full DB-relation semantics, other hosts use it purely as the value-help indicator.

        // F6: Cannot coexist with @db.rel.to, @db.rel.from or @db.rel.store
        if (
          field.countAnnotations("db.rel.to") > 0 ||
          field.countAnnotations("db.rel.from") > 0 ||
          field.countAnnotations("db.rel.store") > 0
        ) {
          errors.push({
            message: "A field cannot be both a foreign key and a navigational property",
            severity: 1,
            range: token.range,
          });
        }

        // F7: on a table a foreign key is a column's constraint (or, on document
        // storage, checked by path) — an array item or a JSON value has none
        const { whole, owner: table } = walkFieldAncestors(field, ["db.json"]);
        if (whole && table && isDbTable(table)) {
          errors.push({
            message:
              whole.via === "element"
                ? `@db.rel.FK cannot sit inside an array — the items of '${whole.id}' are not rows, so no key of theirs is checked; relate the rows through a table of their own, or use @ui.valueHelp for a picker without a constraint`
                : `@db.rel.FK cannot sit inside a @db.json field — '${whole.id}' is stored as one value, so no key inside it is checked; move the field out of it, or use @ui.valueHelp for a picker without a constraint`,
            severity: 1,
            range: token.range,
          });
        }

        // F2: Field type must be a chain reference (`User.id`, or `User.id | null`
        // — the same optional foreign key as `field?: User.id`)
        const ref = fkChainRef(field.getDefinition());
        if (!ref) {
          errors.push({
            message: `@db.rel.FK requires a chain reference type (e.g. User.id or User.id | null), got scalar type`,
            severity: 1,
            range: token.range,
          });
          return errors;
        }

        const refTypeName = ref.id!;
        const targetPath = `${refTypeName}.${ref.chain.map((c) => c.text).join(".")}`;

        const owner = getDbTableOwner(token, doc);
        const onTable = owner !== undefined && isDbTable(owner);

        // (the target's fields include the ones it inherits)
        const target = fkTarget(ref, doc, token);
        // X3: on a @db.table a foreign key is a constraint — its target is a table
        if (target && onTable && !targetsTable(ref, doc)) {
          errors.push({
            message: nonTableFkMessage(targetPath),
            severity: 1,
            range: token.range,
          });
        } else if (target) {
          const { prop: targetProp, fields: targetFields } = target;
          // X2: Check that target field is @meta.id or @db.index.unique
          if (
            targetProp.countAnnotations("meta.id") === 0 &&
            targetProp.countAnnotations("db.index.unique") === 0
          ) {
            errors.push({
              message: `@db.rel.FK target '${targetPath}' is not a primary key (@meta.id) or unique (@db.index.unique) field`,
              severity: 1,
              range: token.range,
            });
          }

          // X2b: on a @db.table, a column of a composite primary key is not unique on its own
          const hostFields = getTypeFields(getParentStruct(token, doc), doc);
          if (
            onTable &&
            hostFields &&
            !compositeFkCovered(hostFields, alias, refTypeName, targetFields, targetProp)
          ) {
            errors.push({
              message: compositeFkMessage(targetPath),
              severity: 1,
              range: token.range,
            });
          }

          // F3: Check that FK resolves to a scalar type
          const propDef = targetProp.getDefinition();
          if (propDef && isRef(propDef)) {
            // resolved where it is written — an inherited key may be another file
            const propUnwound = target.doc.unwindRef(propDef);
            if (propUnwound && !isPrimitive(propUnwound.def)) {
              errors.push({
                message: `Foreign key field must resolve to a scalar type (number, string, etc.), got '${propDef.id}'`,
                severity: 1,
                range: token.range,
              });
            }
          } else if (propDef && !isPrimitive(propDef)) {
            errors.push({
              message: `Foreign key field must resolve to a scalar type (number, string, etc.)`,
              severity: 1,
              range: token.range,
            });
          }
        }

        // F4: Multiple unaliased FKs to same target type (inherited FKs included)
        if (!alias) {
          const fields = getTypeFields(getParentStruct(token, doc), doc);
          if (fields) {
            let sameTargetCount = 0;
            for (const [, prop] of fields) {
              if (prop.countAnnotations("db.rel.FK") === 0) {
                continue;
              }
              const r = fkChainRef(prop.getDefinition());
              if (!r) {
                continue;
              }
              if (r.id === refTypeName) {
                if (!getAnnotationAlias(prop, "db.rel.FK")) {
                  sameTargetCount++;
                }
              }
            }
            if (sameTargetCount > 1) {
              errors.push({
                message: `Multiple @db.rel.FK fields resolve to type '${refTypeName}' — add alias to disambiguate`,
                severity: 1,
                range: token.range,
              });
            }
          }
        }

        return errors;
      },
    }),

    to: new AnnotationSpec({
      description: annotationExample(
        "Forward navigational property — the FK is on **this** interface (declared or inherited through `extends`). " +
          "The compiler resolves the matching @db.rel.FK by target type or alias.",
        "@db.rel.to",
        "author?: User",
        "",
        "// With alias",
        '@db.rel.to "author"',
        "author?: User",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        optional: true,
        name: "alias",
        type: "string",
        description: "Match a local @db.rel.FK by alias.",
      },
      validate(token, args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;
        const alias = args[0]?.text;

        // T2: Must be on a @db.table interface
        const owner = getDbTableOwner(token, doc);
        if (!owner || owner.countAnnotations("db.table") === 0) {
          errors.push({
            message: "@db.rel.to is only valid on fields of a @db.table interface",
            severity: 1,
            range: token.range,
          });
        }

        // F6: Cannot coexist with @db.rel.FK
        if (field.countAnnotations("db.rel.FK") > 0) {
          errors.push({
            message: "A field cannot be both a foreign key and a navigational property",
            severity: 1,
            range: token.range,
          });
        }

        const targetRef = getNavTargetRef(field);
        const targetTypeName = targetRef?.id;
        if (!targetRef || !targetTypeName) {
          return errors;
        }

        // T1: Target type must have @db.table (resolved where the field is written)
        const unwound = doc.refOrigin(targetRef).unwindType(targetTypeName);
        if (unwound) {
          const targetDef = landedDeclaration(token, doc, unwound.def);
          const targetNode = isInterface(targetDef) ? targetDef : undefined;
          if (!targetNode || targetNode.countAnnotations("db.table") === 0) {
            errors.push({
              message: `@db.rel.to target '${targetTypeName}' is not a @db.table entity`,
              severity: 1,
              range: token.range,
            });
          }
        }

        // T7: .to type must not be a union type
        const fieldDef = field.getDefinition();
        if (fieldDef && fieldDef.entity === "group" && (fieldDef as any).op === "|") {
          errors.push({
            message: "@db.rel.to does not support union types — use separate relations",
            severity: 1,
            range: token.range,
          });
        }

        // T3/T4/T5/T6: Find matching FK on this interface (inherited fields included)
        const struct = getParentStruct(token, doc);
        if (struct) {
          // T6: Duplicate .to with same alias/target
          const fieldName = field.id;
          for (const [name, prop] of getTypeFields(struct, doc) ?? []) {
            if (name === fieldName) {
              continue;
            }
            if (prop.countAnnotations("db.rel.to") === 0 || areFiltered(field, prop)) {
              continue;
            }
            const propAlias = getAnnotationAlias(prop, "db.rel.to");
            if ((alias || undefined) === (propAlias || undefined)) {
              const otherTarget = getNavTargetTypeName(prop);
              if (otherTarget === targetTypeName) {
                errors.push({
                  message: `Duplicate @db.rel.to '${alias || targetTypeName}' — only one forward navigational property per alias, unless a @db.rel.filter tells them apart`,
                  severity: 1,
                  range: token.range,
                });
                break;
              }
            }
          }

          if (alias) {
            // T5: Aliased — must find FK with matching alias
            const matches = findFKFieldsPointingTo(doc, struct, targetTypeName, alias);
            if (matches.length === 0) {
              errors.push({
                message: `No @db.rel.FK '${alias}' found on this interface`,
                severity: 1,
                range: token.range,
              });
            }
          } else {
            // T3/T4: Unaliased — find single FK pointing to target type
            const matches = findFKFieldsPointingTo(doc, struct, targetTypeName);
            if (matches.length === 0) {
              errors.push({
                message: `No @db.rel.FK on this interface points to '${targetTypeName}' — did you mean @db.rel.from?`,
                severity: 1,
                range: token.range,
              });
            } else if (matches.length > 1) {
              errors.push({
                message: `Multiple @db.rel.FK fields point to '${targetTypeName}' — add alias to disambiguate`,
                severity: 1,
                range: token.range,
              });
            }
          }
        }

        return errors;
      },
    }),

    from: new AnnotationSpec({
      description: annotationExample(
        "Inverse navigational property — the FK is on the **target** interface, pointing back to this one.",
        "@db.rel.from",
        "posts: Post[]",
        "",
        "// With alias",
        '@db.rel.from "original"',
        "comments: Comment[]",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        optional: true,
        name: "alias",
        type: "string",
        description: "Match a @db.rel.FK on the target interface by alias.",
      },
      validate(token, args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;
        const alias = args[0]?.text;

        // R2: Must be on a @db.table interface
        const owner = getDbTableOwner(token, doc);
        if (!owner || owner.countAnnotations("db.table") === 0) {
          errors.push({
            message: "@db.rel.from is only valid on fields of a @db.table interface",
            severity: 1,
            range: token.range,
          });
        }

        // F6: Cannot coexist with @db.rel.FK
        if (field.countAnnotations("db.rel.FK") > 0) {
          errors.push({
            message: "A field cannot be both a foreign key and a navigational property",
            severity: 1,
            range: token.range,
          });
        }

        const targetRef = getNavTargetRef(field);
        const targetTypeName = targetRef?.id;
        if (!targetRef || !targetTypeName) {
          return errors;
        }

        // R1: Target type must have @db.table (resolved where the field is written)
        const unwound = doc.refOrigin(targetRef).unwindType(targetTypeName);
        if (!unwound) {
          return errors;
        }
        // (the table this block writes into — a self-relation — as the block lands it)
        const targetDef = landedDeclaration(token, doc, unwound.def);
        const targetDoc = unwound.doc;
        if (!isInterface(targetDef) || targetDef.countAnnotations("db.table") === 0) {
          errors.push({
            message: `@db.rel.from target '${targetTypeName}' is not a @db.table entity`,
            severity: 1,
            range: token.range,
          });
          return errors;
        }

        // R6: Duplicate .from with same alias/target (inherited fields included)
        const fields = getTypeFields(getParentStruct(token, doc), doc);
        if (fields) {
          const fieldName = field.id;
          for (const [name, prop] of fields) {
            if (name === fieldName) {
              continue;
            }
            if (prop.countAnnotations("db.rel.from") === 0 || areFiltered(field, prop)) {
              continue;
            }
            const propAlias = getAnnotationAlias(prop, "db.rel.from");
            if ((alias || undefined) === (propAlias || undefined)) {
              const otherTarget = getNavTargetTypeName(prop);
              if (otherTarget === targetTypeName) {
                errors.push({
                  message: `Duplicate @db.rel.from '${alias || targetTypeName}' — only one inverse navigational property per alias, unless a @db.rel.filter tells them apart`,
                  severity: 1,
                  range: token.range,
                });
                break;
              }
            }
          }
        }

        // R3/R4/R5: Find matching FK on the target type pointing back to this type
        const thisTypeName = getParentTypeName(token, doc);
        if (!thisTypeName) {
          return errors;
        }

        const matches = findFKFieldsPointingTo(targetDoc, targetDef, thisTypeName, alias);
        if (alias) {
          // R5: Aliased — must find FK with matching alias on target
          if (matches.length === 0) {
            errors.push({
              message: `No @db.rel.FK '${alias}' found on '${targetTypeName}'`,
              severity: 1,
              range: token.range,
            });
          }
        } else {
          // R3/R4: Unaliased — find single FK on target pointing back
          if (matches.length === 0) {
            errors.push({
              message: `No @db.rel.FK on '${targetTypeName}' points to '${thisTypeName}'`,
              severity: 1,
              range: token.range,
            });
          } else if (matches.length > 1) {
            errors.push({
              message: `'${targetTypeName}' has multiple @db.rel.FK fields pointing to '${thisTypeName}' — add alias`,
              severity: 1,
              range: token.range,
            });
          }
        }

        // R7: Singular (non-array) from but FK on target not unique
        const fieldDef = field.getDefinition();
        if (!isArray(fieldDef) && matches.length === 1) {
          const fkProp = matches[0].prop;
          if (fkProp.countAnnotations("db.index.unique") === 0) {
            errors.push({
              message: `@db.rel.from '${field.id}' has singular type '${targetTypeName}' (1:1) but the FK on '${targetTypeName}' is not @db.index.unique — did you mean '${targetTypeName}[]' (1:N)?`,
              severity: 2,
              range: token.range,
            });
          }
        }

        return errors;
      },
    }),

    onDelete: refActionAnnotation("onDelete"),
    onUpdate: refActionAnnotation("onUpdate"),

    via: new AnnotationSpec({
      description: annotationExample(
        "Declares a many-to-many navigational property through an explicit junction table. " +
          "`@db.rel.via` is self-sufficient — no `@db.rel.from` pairing is needed.",
        "@db.rel.via PostTag",
        "tags: Tag[]",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "junction",
        type: "ref",
        description:
          "The junction table type (must have @db.table and @db.rel.FK fields pointing to both sides).",
        refFilter: isDbTable,
      },
      validate(token, args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;

        // V6: Cannot coexist with .to, .from or .store
        if (
          field.countAnnotations("db.rel.to") > 0 ||
          field.countAnnotations("db.rel.from") > 0 ||
          field.countAnnotations("db.rel.store") > 0
        ) {
          errors.push({
            message:
              "@db.rel.via is self-sufficient — cannot be combined with @db.rel.to, @db.rel.from or @db.rel.store",
            severity: 1,
            range: token.range,
          });
        }

        // V1: Must be on an array field
        const definition = field.getDefinition();
        if (!isArray(definition)) {
          errors.push({
            message: "@db.rel.via requires an array type (e.g. Tag[])",
            severity: 1,
            range: token.range,
          });
        }

        if (!args[0]) {
          return errors;
        }

        const junctionName = args[0].text;

        // V2: Junction type must have @db.table (via validateRefArgument)
        errors.push(
          ...validateRefArgument(args[0], doc, {
            accept: isDbTable,
            expected: "must have @db.table annotation.",
          }),
        );
        if (errors.length > 0) {
          return errors;
        }

        // Resolve junction type for FK checks
        const junctionUnwound = doc.unwindType(junctionName);
        if (!junctionUnwound) {
          return errors;
        }
        const junctionDef = landedDeclaration(token, doc, junctionUnwound.def);
        if (!isInterface(junctionDef)) {
          return errors;
        }

        // Get this type name and target type name
        const thisTypeName = getParentTypeName(token, doc);
        const targetTypeName = getNavTargetTypeName(field);
        if (!thisTypeName || !targetTypeName) {
          return errors;
        }

        // V3: Junction must have FK pointing to this type
        const fksToThis = findFKFieldsPointingTo(junctionUnwound.doc, junctionDef, thisTypeName);
        if (fksToThis.length === 0) {
          errors.push({
            message: `Junction '${junctionName}' has no @db.rel.FK pointing to '${thisTypeName}'`,
            severity: 1,
            range: args[0].range,
          });
        } else if (fksToThis.length > 1) {
          // V5: Multiple FKs to same type
          errors.push({
            message: `Junction '${junctionName}' has multiple @db.rel.FK pointing to '${thisTypeName}' — not supported`,
            severity: 1,
            range: args[0].range,
          });
        }

        // V4: Junction must have FK pointing to target type
        // (skip if this === target, e.g. self-referencing M:N — the same FKs serve both)
        if (targetTypeName !== thisTypeName) {
          const fksToTarget = findFKFieldsPointingTo(
            junctionUnwound.doc,
            junctionDef,
            targetTypeName,
          );
          if (fksToTarget.length === 0) {
            errors.push({
              message: `Junction '${junctionName}' has no @db.rel.FK pointing to '${targetTypeName}'`,
              severity: 1,
              range: args[0].range,
            });
          } else if (fksToTarget.length > 1) {
            // V5: Multiple FKs to same type
            errors.push({
              message: `Junction '${junctionName}' has multiple @db.rel.FK pointing to '${targetTypeName}' — not supported`,
              severity: 1,
              range: args[0].range,
            });
          }
        }

        return errors;
      },
    }),

    store: new AnnotationSpec({
      description: annotationExample(
        "A relation the store resolves by itself, with no foreign key in the model. `T` is at most " +
          "one related row, `T[]` many. Valid only on a table whose adapter reads relations " +
          "in-read (an adapter that reads related rows itself, e.g. a remote service that returns " +
          "them in the same response); loaded with `$with`, never written.",
        "@db.rel.store",
        "author?: User",
        "",
        "@db.rel.store",
        "comments: Comment[]",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      validate(token, _args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;

        // K1: only on a field of a @db.table interface
        const owner = getDbTableOwner(token, doc);
        if (!owner || owner.countAnnotations("db.table") === 0) {
          errors.push({
            message: "@db.rel.store is only valid on fields of a @db.table interface",
            severity: 1,
            range: token.range,
          });
        }

        // K1: no other relation kind, no foreign key on the same field
        const others = ["db.rel.to", "db.rel.from", "db.rel.via", "db.rel.FK"].filter(
          (key) => field.countAnnotations(key) > 0,
        );
        if (others.length > 0) {
          errors.push({
            message: `@db.rel.store cannot be combined with ${others.map((key) => `@${key}`).join(", ")} — it is a relation without foreign keys`,
            severity: 1,
            range: token.range,
          });
        }

        // K1: no union
        const fieldDef = field.getDefinition();
        if (fieldDef && fieldDef.entity === "group" && (fieldDef as any).op === "|") {
          errors.push({
            message: "@db.rel.store does not support union types — use separate relations",
            severity: 1,
            range: token.range,
          });
          return errors;
        }

        // K1: typed as a @db.table entity or an array of one
        const targetRef = getNavTargetRef(field);
        const targetTypeName = targetRef?.id;
        if (!targetRef || !targetTypeName) {
          errors.push({
            message:
              "@db.rel.store requires a @db.table type or an array of one (e.g. User or Comment[])",
            severity: 1,
            range: token.range,
          });
          return errors;
        }
        const unwound = doc.refOrigin(targetRef).unwindType(targetTypeName);
        if (unwound) {
          const targetDef = landedDeclaration(token, doc, unwound.def);
          if (!isInterface(targetDef) || targetDef.countAnnotations("db.table") === 0) {
            errors.push({
              message: `@db.rel.store target '${targetTypeName}' is not a @db.table entity`,
              severity: 1,
              range: token.range,
            });
          }
        }

        return errors;
      },
    }),

    filterable: new AnnotationSpec({
      description: annotationExample(
        "Lets HTTP clients filter the parent rows by this relation's related rows — " +
          "`ticket=$some(status=open)` / `ticket=$none(...)` in a moost-db query " +
          "(`{ ticket: { $some: { status: 'open' } } }`). Off by default: a client " +
          "predicate filters the PARENT set and runs a correlated subquery. Server-side " +
          "code (`transformFilter`, `actionRowScope`, direct table calls) never needs it. " +
          "The related table's own field rules (visibility, encryption, write-only) apply " +
          "inside the predicate.",
        "@db.rel.to",
        "@db.rel.filterable",
        "ticket?: Ticket",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      validate(token, _args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;
        const isNav = NAV_PROP_ANNOTATIONS.some((key) => field.countAnnotations(key) > 0);
        if (!isNav) {
          errors.push({
            message:
              "@db.rel.filterable is only valid on navigational fields (@db.rel.to, @db.rel.from, @db.rel.via or @db.rel.store)",
            severity: 1,
            range: token.range,
          });
        }
        return errors;
      },
    }),

    filter: new AnnotationSpec({
      description: annotationExample(
        "Applies a filter to a navigational property, restricting which related records are loaded " +
          "(`$with`) and which count in relational predicates (`$some` / `$none`).",
        "@db.rel.from",
        "@db.rel.filter `Post.published = true`",
        "publishedPosts: Post[]",
      ),
      nodeType: ["prop"],
      passedWhenReferred: false,
      argument: {
        name: "condition",
        type: "query",
        description:
          "Filter expression restricting which related records are loaded — references the related type (and the @db.rel.via junction); unqualified fields belong to the related type.",
        fieldScope: fieldScopes.relFilter,
      },
      validate(token, args, doc) {
        const errors = [] as TMessages;
        const field = annotationTarget(token, doc);
        if (!field) return errors;

        const hasVia = field.countAnnotations("db.rel.via") > 0;

        // FL1: Must be on a navigational field
        if (!NAV_PROP_ANNOTATIONS.some((key) => field.countAnnotations(key) > 0)) {
          errors.push({
            message:
              "@db.rel.filter is only valid on navigational fields (@db.rel.to, @db.rel.from, @db.rel.via or @db.rel.store)",
            severity: 1,
            range: token.range,
          });
          return errors;
        }

        if (!args[0]?.queryNode) {
          return errors;
        }

        // FL2/FL3: the related type (+ the junction of a @db.rel.via) is in
        // scope — the scope the editor completes (lsp-scopes)
        const scope = relFilterScope(field);
        if (scope) {
          errors.push(...validateQueryScope(args[0], scope, doc));
        }

        const expression = args[0].queryNode.expression;
        // FL5: the runtime ANDs the filter into the related rows' query as
        // field-to-VALUE conditions only (`$with` and `$some` / `$none` alike)
        forEachComparison(expression, (cmp) => {
          if (cmp.right && "fieldRef" in cmp.right) {
            errors.push({
              message:
                "@db.rel.filter compares two fields — only field-to-value conditions are supported",
              severity: 1,
              range: cmp.right.fieldRef.range,
            });
          }
        });

        // FL4: on a @db.rel.via relation each top-level `and` condition is
        // applied to ONE table — the junction or the related type
        const junction = hasVia ? getAnnotationAlias(field, "db.rel.via") : undefined;
        if (junction) {
          const conjuncts =
            isQueryLogical(expression) && expression.operator === "and"
              ? expression.operands
              : [expression];
          for (const conjunct of conjuncts) {
            let junctionRef: (typeof errors)[number]["range"] | undefined;
            let targetRef = false;
            forEachFieldRef(conjunct, (ref) => {
              if (ref.typeRef?.text === junction) junctionRef ??= ref.typeRef.range;
              else targetRef = true;
            });
            if (junctionRef && targetRef) {
              errors.push({
                message: `@db.rel.filter has a condition reading both the junction '${junction}' and the related type — split it into separate top-level "and" conditions`,
                severity: 1,
                range: junctionRef,
              });
            }
          }
        }

        return errors;
      },
    }),
  },
};

/** Every comparison of a query expression (through and / or / not). */
function forEachComparison(
  expr: SemanticQueryExprNode,
  fn: (cmp: SemanticQueryComparisonNode) => void,
): void {
  if (isQueryLogical(expr)) {
    for (const operand of expr.operands) forEachComparison(operand, fn);
  } else if (isQueryComparison(expr)) {
    fn(expr);
  }
}
